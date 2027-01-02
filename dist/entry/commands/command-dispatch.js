                                                          
import { redactSecrets } from '../../kernel/security.js';
                                                             
import { nextDriverSeq,                    } from '../driver/journal.js';
                                                          
                                                            
                                                                                        
                                                                       
                                                                
                                                             
import { CommandIntake } from './command-intake.js';
import { CommandBranch } from './command-branch.js';
import { ProtocolRepair } from './protocol-repair.js';

                        
                              
                                  
                                    
                             
                            
                            
                                  
                                       
                                    
                                     
 

                                

/** Scheduling owns in-flight promises and dispatch waves. Command identity,
 * diagnostics and branch parsing never start work themselves. */
export class CommandDispatch {
           #deps              ;
           #intake               ;
           #repairs                ;
           #branch               ;
           #inFlight = new Set               ();
  #batchSeq = 0;
  #currentBatch                       = null;

  constructor(deps              ) {
    this.#deps = deps;
    this.#intake = new CommandIntake(deps);
    this.#repairs = new ProtocolRepair(deps);
    this.#branch = new CommandBranch(deps);
  }

  handleParserEvent(event             , turn        , step        )       {
    const { env, frame } = this.#deps;
    switch (event.type) {
      case 'text':
        env.live.pushText(event.text);
        break;
      case 'command':
        frame.streamParsedNames.add(event.command.name);
        frame.lastCommand = this.#intake.register(event.command, turn, step);
        if (frame.lastCommand) this.dispatchReady(turn, step);
        break;
      case 'on':
        if (this.#branch.attach(event, frame.lastCommand) && frame.lastCommand) {
          this.#branchAfter(frame.lastCommand, turn, step);
          this.dispatchReady(turn, step);
        }
        break;
      case 'done':
        break;
      default:
        this.#repairs.handle(event);
    }
  }

  dispatchReady(turn        , step        , phase        = 'inline')       {
    const { env, journal, settings, frame, dispatch, progressMeter } = this.#deps;
    if (env.aborted) return;
    for (const rec of dispatch.queue.ready(dispatch.commands)) {
      // Persistent PTC rejects concurrent programs for the same state owner.
      if (settings.program && this.#inFlight.size) return;
      if (this.#inFlight.size >= settings.values.maxParallelToolCalls) return;
      dispatch.queue.dispatch(rec);
      if (progressMeter.isContentMutation(rec)) frame.stepWrites.push(rec);
      const batch = this.#openBatch(turn, step, phase);
      batch.cmdIds.push(rec.cmd.id);
      batch.maxParallel = Math.max(batch.maxParallel, this.#inFlight.size + 1);
      rec.batchId = batch.batchId;
      journal.record({
        seq: nextDriverSeq(),
        kind: 'command',
        id: rec.cmd.id,
        name: rec.cmd.name,
        status: 'dispatched',
      });
      if (settings.program && settings.source.streamProbes === 'native') rec.nativeInterval = { start: performance.now() };
      const task                = this.#run(rec, turn, step).finally(() => {
        if (rec.nativeInterval) rec.nativeInterval.end = performance.now();
        dispatch.queue.settle(rec);
        this.#inFlight.delete(task);
        env.notifySettled();
        if (this.#inFlight.size === 0) this.#closeBatch();
        if (env.turnNumber === turn) this.dispatchReady(turn, step, phase);
      });
      this.#inFlight.add(task);
    }
  }

  async #run(rec               , turn        , step        )                {
    const { journal, executor } = this.#deps;
    try {
      await executor.executeCommand(rec, turn, step);
    } catch (error) {
      rec.status = 'failed';
      rec.detail = error instanceof Error ? error.message : String(error);
      executor.dropStreamWrite(rec, 'exception');
      journal.command(rec);
      journal.warn(`命令 ${rec.cmd.id} 执行异常`, error);
    }
    this.#branchAfter(rec, turn, step);
  }

  #branchAfter(rec               , turn        , step        )       {
    const { env, journal } = this.#deps;
    if (env.aborted || !rec.cmd.on) return;
    try {
      // Install all child writes before any later read can pass the barrier.
      const children = this.#branch.expand(rec);
      for (const [i, child] of children.entries()) {
        const position = rec.streamSeq === undefined ? undefined : rec.streamSeq + (i + 1) / (children.length + 1);
        this.#intake.register(child, turn, step, position);
      }
    } catch (error) {
      const detail = redactSecrets(error instanceof Error ? error.message : String(error));
      journal.record({ seq: nextDriverSeq(), kind: 'fault', fault: 'branch-prewrite-error', detail });
      journal.write('plugin:tf-agent/fault', {
        fault: 'branch-prewrite-error',
        cmdId: rec.cmd.id,
        detail: detail.slice(0, 200),
      });
      journal.warn(`命令 ${rec.cmd.id} 的分支预写异常（barrier 结论不变）`, error);
    }
  }

  // A wave spans the interval from the first running command until the last
  // settles. Calls closed in separate parser events can share the same wave.
  #openBatch(turn        , step        , phase       )                {
    if (this.#currentBatch !== null) return this.#currentBatch;
    this.#currentBatch = {
      batchId: `b${turn}-${step}-${++this.#batchSeq}`,
      turn,
      step,
      cmdIds: [],
      dispatchedAtMs: Date.now(),
      maxParallel: 0,
      phase,
    };
    return this.#currentBatch;
  }

  #closeBatch()       {
    const { journal, prefetcher } = this.#deps;
    const batch = this.#currentBatch;
    if (batch === null) return;
    this.#currentBatch = null;
    if (batch.cmdIds.length === 0) return;
    const settledAtMs = Date.now();
    journal.write('plugin:tf-agent/batch', {
      batchId: batch.batchId,
      turn: batch.turn,
      step: batch.step,
      cmdIds: [...batch.cmdIds],
      dispatchedAtMs: batch.dispatchedAtMs,
      settledAtMs,
      maxParallel: batch.maxParallel,
      waitedMs: settledAtMs - batch.dispatchedAtMs,
      // S3-7：drain 兜底派发开的波补 phase 标记（inline 波不带，台账面保持现状字节）。
      ...(batch.phase === 'drain' ? { phase: 'drain' } : {}),
    });
    // 0.5.4（P7a）：批次读落定 → 按置信源预取下一步高概率读取（默认关；关闭时零代码路径）。
    prefetcher.maybePrefetchBatch(batch);
  }

  resolveBlocked()          {
    const { journal, dispatch } = this.#deps;
    return dispatch.queue.resolveBlocked(dispatch.commands, (rec, missing) => {
      rec.status = 'failed';
      rec.missingDependencies = missing;
      rec.detail = '依赖未满足：' + missing.join(', ');
      journal.command(rec);
    });
  }

  // A single wakeup for the current owner. No polling or new drain barrier.
  afterActive(callback            )       {
    if (!this.#inFlight.size) return;
    void Promise.allSettled([...this.#inFlight]).then(callback).catch(error =>
      this.#deps.journal.warn('读取队列接续失败', error));
  }

  async drain(step        )                {
    const { env } = this.#deps;
    while (this.#inFlight.size > 0) {
      await Promise.allSettled([...this.#inFlight]);
      this.dispatchReady(env.turnNumber, step, 'drain');
    }
  }
}
