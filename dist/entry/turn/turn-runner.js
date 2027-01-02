import { detectCompactionOwner } from '../../kernel/compaction-governance.js';
import { checkTaskBudgetFloor } from '../../kernel/governor.js';
import { ContextRenderer, contextRebasedLine } from '../../kernel/render.js';
                                                                       
import { archiveCompactionBlocks, sha256Text } from '../compaction-runtime.js';
                                                                        
                                                                  
import { nextDriverSeq,                    } from '../driver/journal.js';
                                                        
                                                          
                                                            
                                                                                                
                                                                    
                                                                     
                                                                 
import { markPlannedRebase } from '../rebase-registry.js';
                                                                      
import { estimatePromptTokens } from '../request-messages.js';
import { debugTrace } from '../session-events.js';
                                                   
                                                            
                                                            

// Own the turn controller and guarantee final settlement on every exit path.

                        
                              
                                  
                                    
                            
                            
                                       
                                  
                                  
                                       
                                        
                             
                                       
                                     
                                    
                               
                                         
 

export class TurnRunner {
           #deps              ;

  constructor(deps              ) {
    this.#deps = deps;
  }

  replaceHistory(history                          )       {
    const { settings, timeline, replayLog, delivery } = this.#deps;
    const { renderer } = settings;
    const { dropped } = renderer.dropAppendHead(renderer.appendBlockCount, { reason: 'DSH surface projection' });
    renderer.clearTail();
    replayLog.forgetDurableReplayIfDropped(dropped);
    delivery.invalidateDeliveries('segment-drop');
    for (const message of history) renderer.appendHistory(message);
    timeline.lastRequest = null;
    timeline.lastStepDigest = null;
    timeline.deliveredTail = null;
    timeline.resetSeq++;
    timeline.resetCause = 'host-projection';
    settings.resetCompactionPolicy();
  }

  async runTurn()                         {
    const { env, journal, steps, reporter } = this.#deps;
    const turn = env.beginTurn();
    let reason                           ;
    try {
      const blocked = this.#preflight(turn);
      debugTrace('turn.start', { turn });
      try {
        env.ports.events?.turnStart(turn);
      } catch (error) {
        journal.warn('turn/start 事件写入失败', error);
      }
      if (!blocked) env.ports.continuity?.start(turn);
      reason = blocked ?? (await steps.turnLoop(turn));
      env.diagnostics.end();
      if (!blocked) reporter.dumpEval(turn, reason);
      return reason;
    } catch (error) {
      env.diagnostics.end();
      reason = {
        kind: 'error',
        error: { message: error instanceof Error ? error.message : String(error), code: 'DRIVER_ERROR' },
      };
      reporter.dumpEval(turn, reason);
      journal.record({ seq: nextDriverSeq(), kind: 'fault', fault: 'driver-error', detail: reason.error.message });
      journal.write('plugin:tf-agent/fault', { fault: 'driver-error', detail: reason.error.message, turn });
      throw error;
    } finally {
      if (reason) {
        try {
          env.ports.events?.turnEnd(turn, reason);
        } catch (error) {
          journal.warn('turn/end 事件写入失败', error);
        }
      }
      try {
        if (env.resumeHalt === null) await this.#drainAndCommit(turn);
      } finally {
        env.ports.continuity?.finish(reason?.kind ?? 'error');
        this.#release(turn);
      }
    }
  }

  #preflight(turn        )                            {
    const { env, journal, settings, round, timeline, dispatch, compactor, peeks } = this.#deps;
    if (env.resumeHalt !== null) {
      const reason                = {
        kind: 'blocked',
        detail: `resume 停机核对（F6）：${env.resumeHalt}——存在写前意图无回执，不自动重放；请人工核对后重试（CLI: dsh-stream-agent intents）。`,
      };
      journal.record({
        seq: nextDriverSeq(),
        kind: 'fault',
        fault: 'resume-halt-pending-intents',
        detail: reason.kind === 'blocked' ? reason.detail : undefined,
      });
      journal.write('plugin:tf-agent/fault', { fault: 'resume-halt-pending-intents', turn });
      return reason;
    }
    // 0.6.1 审计 P2：上一回合若以不可重试流错误收束，正常路径的 #resolveDeferredPeeks
    // 被跳过，但 drain 期间句柄可能已注册。新回合先尝试兑现这些延迟 peek（能兑现就
    // 正常交付），再把仍无法解析的余项按失败落定——不要一律判死。
    if (dispatch.deferredPeeks.length > 0) {
      peeks.resolveDeferredPeeks();
    }
    this.#settleDeferredPeeks('deferred-peek-dropped: 上一回合未取回，本回合重新发起');
    round.begin();
    settings.peek.beginTurn();
    env.shell.beginTurn();
    timeline.deferCompactionForReasoning = false;
    timeline.compactionDeferredLogged = false;

    // Re-evaluate the floor on each attempt. A later model or limit change can unblock the same task.
    const governance = settings.values.governance;
    let segmentWillDrop =
      settings.values.segmentMaxChars > 0 &&
      timeline.segmentKeepFrom > 0 &&
      settings.renderer.appendChars > settings.values.segmentMaxChars &&
      (!governance.enabled || !detectCompactionOwner(governance.owner).refuse);
    const segmentBlocks = segmentWillDrop
      ? settings.renderer.stableMessages().slice(1, timeline.segmentKeepFrom + 1)
      : [];
    let segmentArchivePath = '';
    if (segmentWillDrop && governance.enabled && governance.wal) {
      const archive = archiveCompactionBlocks({
        projectDir: env.files.root,
        dir: governance.archiveDir,
        sessionId: env.sessionId,
        turn,
        entries: segmentBlocks,
        summaryHash: sha256Text('segment-drop'),
        label: 'segment',
        pageSize: governance.archivePageSize,
        resumable: governance.resumable,
      });
      if (archive.ok) {
        segmentArchivePath = archive.path;
        timeline.lastArchiveCheckpoint = archive.checkpointPath;
      } else {
        segmentWillDrop = false;
        journal.write('plugin:tf-agent/fault', {
          fault: 'compaction-wal-failed',
          turn,
          phase: 'segment-drop',
          error: archive.error,
        });
      }
    }
    // 本回合马上要段边界丢块时跳过本次下限判定（估算含即将被丢的历史；下一任务再判）。
    if (!segmentWillDrop) {
      const stable = settings.renderer.stableMessages();
      const prefixEstimate = estimatePromptTokens(
        governance.enabled && settings.values.surfaceCompaction && !detectCompactionOwner(governance.owner).refuse
          ? stable.filter((m, i) => i === 0 || compactor.isPinnedTaskBlock(m, i - 1))
          : stable,
      );
      const floor = checkTaskBudgetFloor(prefixEstimate, settings.effectiveLimits().maxInputTokens);
      if (!floor.ok) {
        const reason                = { kind: 'blocked', detail: floor.reason };
        journal.record({ seq: nextDriverSeq(), kind: 'fault', fault: 'task-budget-floor', detail: floor.reason });
        journal.write('plugin:tf-agent/fault', {
          fault: 'task-budget-floor',
          minimum: floor.minimumInputTokens,
          prefixEstimate,
          turn,
        });
        return reason;
      }
      return;
    }
    this.#rotateSegment(turn, segmentBlocks, segmentArchivePath);
  }

  #rotateSegment(turn        , segmentBlocks                          , segmentArchivePath        )       {
    const { env, journal, settings, timeline, compactor, archiveIndex, replayLog, delivery } = this.#deps;
    const governance = settings.values.governance;
    const before = settings.renderer.appendChars;
    const { dropped } = settings.renderer.dropAppendHead(timeline.segmentKeepFrom, {
      reason: `append chars ${before} > segmentMaxChars ${settings.values.segmentMaxChars}（turn ${turn} 开始处，完整回合边界）`,
    });
    // P8-r1（S2-2 补强）：段边界同样可能丢掉上次重放块——指纹作废（见压缩路径同名调用）。
    replayLog.forgetDurableReplayIfDropped(dropped);
    const handles                       = [];
    for (const [i, text] of dropped.entries()) {
      // 句柄化登记（obs：first observation → high，但不在命令通道上，永不自动注入；
      // tf-peek 按句柄取回原文——"原文可按 request:N 回取"的落地形态）
      const segObs = settings.obs.observe({
        tool: 'tf-read',
        ok: true,
        key: `segment:turn${turn}:${i}`,
        content: text,
        callId: `seg-t${turn}-${i}`,
      });
      // 0.6.0 正式版（conversation 缺口）：段边界丢弃的原文也登记 request:N 别名
      //（此前注释声称"可按 request:N 回取"但从未登记——审计实证 unknown-handle）。
      handles.push(segObs.handle);
      if (segObs.handle !== null) settings.obs.registerRequestHandle(turn, segObs.handle);
    }
    if (governance.enabled && governance.history) {
      archiveIndex.indexArchivedBlocks(
        segmentBlocks,
        segmentBlocks.map((_, index) => index),
        turn,
        segmentArchivePath,
        handles,
      );
    }
    journal.record({
      seq: nextDriverSeq(),
      kind: 'observation',
      handle: dropped.length > 0 ? `obs:read:seg-t${turn}-0@v1` : null,
      key: `segment:turn${turn}`,
      infoGain: 'handle',
      reason: 'segment-drop-handleized',
    });
    // v0.4.3（P0-7①）：段边界 = 显式缓存重置点，重置纪元 +1（request 记录携带 resetSeq/resetCause）；
    // wire 全文基线同步作废（dropAppendHead 是唯一合法的历史收缩通道，不走断言）。
    if (dropped.length > 0) {
      const invalidated = delivery.invalidateDeliveries('segment-drop');
      journal.write('plugin:tf-agent/fault', {
        fault: 'delivered-invalidated',
        cause: 'segment-drop',
        spans: invalidated,
      });
    }
    timeline.resetSeq += 1;
    timeline.resetCause = 'segment-drop';
    timeline.lastRequest = null;
    journal.record({
      seq: nextDriverSeq(),
      kind: 'fault',
      fault: 'segment-drop',
      detail: `dropped ${dropped.length} blocks (${before} chars) at turn ${turn} boundary; originals handleized (obs:read:seg-t${turn}-*)`,
    });
    journal.write('plugin:tf-agent/fault', {
      fault: 'segment-drop',
      turn,
      droppedBlocks: dropped.length,
      chars: before,
    });
    // 0.6.0（§0 A1）：段边界是显式缓存重置点，必须模型可见（与压缩同一条纪律：
    // 「记账 + 显式」，不能只在台账里重置）。0.5.x 只在压缩路径注入了这一行。
    // 只在**真的丢了块**时注入：dropAppendHead(0) 是"无可丢"的退化形态，此时再追加一行
    // 只会把 appendChars 推得更高（每回合 +1 行，永远压不下去）。
    if (dropped.length > 0) {
      settings.renderer.appendHistory({
        role: 'user',
        content: contextRebasedLine('段边界（追加区超限，旧段整块移出）'),
      });
      // 0.5.4-P8 批次二（H2-⑥c + H2-⑨）：段边界同样是压缩边界（合法改写点之后）——
      // durable 重放内容状态块与最近笔记块（空条目不产生块）。
      replayLog.appendDurableReplayBlocks();
      // P8-r2（S3-7）：段边界**接降冷**（与 P7b 的承诺一致：dropAppendHead 与压缩同属
      // 合法改写点）。此前段边界只重置基线、不推进 #compactionSeq、不跑 lifecycle——
      // 长期靠段边界收缩的会话里，观测结果块永远不降冷（冷行只在 maxInputTokens 触顶时出现）。
      // #applyResultLifecycleCold 内部推进 #compactionSeq（仅开关开时执行；默认关 = 零路径）。
      // P8-r3（结构件 A）：段边界同样是压缩边界 → #compactionCount 无条件推进（不受开关影响）。
      timeline.compactionCount += 1;
      // 0.5.4 调整批次（L1 auto）：首次压缩边界后启用 notes 段——段边界已 dropAppendHead
      // 重置基线，这里补一次 rebase 只带 protocol（前缀组件更新，不产生额外换基语义）。
      const noteProtocol = settings.noteSectionAutoProtocol();
      if (noteProtocol !== undefined) {
        settings.renderer.rebase({ reason: 'L1 笔记 auto：首次压缩边界后启用 notes 段', protocol: noteProtocol });
        markPlannedRebase(env.sessionId);
      }
      journal.write('plugin:tf-agent/cache', {
        cause: 'compaction',
        boundary: 'segment-drop',
        turn,
        droppedBlocks: dropped.length,
        compactionCount: timeline.compactionCount,
      });
      compactor.applyResultLifecycleCold();
    }
    timeline.segmentKeepFrom = 0;
  }

  async #drainAndCommit(turn        )                {
    const { settings, timeline, dispatcher, assembly } = this.#deps;
    try {
      await dispatcher.drain(0);
      if (timeline.deliveredTail?.turn === turn) assembly.commitDeliveredTail();
    } finally {
      timeline.deliveredTail = null;
      const renderer = settings.renderer                                                ;
      if (typeof renderer.clearTail === 'function') renderer.clearTail();
      else renderer.setTail([]);
    }
  }

  #release(turn        )       {
    const { env, settings, frame } = this.#deps;
    try {
      settings.functionHistory.clear();
      frame.functionStep = undefined;
      frame.probes = undefined;
      frame.shell = undefined;
      if (env.aborted) this.#settleAbortedTurn(turn);
    } finally {
      env.endTurn();
    }
    settings.applyPendingSelection();
  }

  /** 取消回合收尾：终结所有未落定命令并记录台账（不静默）。 */
  #settleAbortedTurn(turn        )       {
    const { journal, dispatch } = this.#deps;
    for (const rec of dispatch.commands.values()) {
      if (rec.status !== 'pending' && rec.status !== 'dispatched') continue;
      rec.status = 'failed';
      rec.detail = 'cancelled';
      rec.cancelled = true;
      // 0.6.1 审计 P2：取消不是"本任务失败"，不得在下一任务的 #collectIssues 里复活
      //（跨任务注入 aborted 错误块会白烧一轮请求）。登记为已上报，仅台账保留事实。
      dispatch.reportedIssues.add(rec.cmd.id);
      journal.command(rec);
      journal.write('plugin:tf-agent/command', {
        cmdId: rec.cmd.id,
        name: rec.cmd.name,
        status: 'failed',
        detail: 'cancelled',
      });
    }
    dispatch.queue.cancel();
    this.#settleDeferredPeeks('cancelled');
    journal.write('plugin:tf-agent/fault', { fault: 'turn-cancelled', turn });
  }

  /**
   * 终结延迟 peek 队列（回合边界/取消）。
   *
   * 0.6.1 审计 P1：旧实现直接 `#deferredPeeks = []`，对应 CommandRecord 仍是
   * `dispatched`；而 unfinished 扫描读的是全局 `#commands`，于是该会话之后每个
   * `tf-final` 都被判"仍有命令未完成"，重入耗尽后 blocked。这里按失败落定并登记
   * 已上报，保证事实不丢、也不会跨任务再注入一遍错误。
   */
  #settleDeferredPeeks(reason        )       {
    const { journal, dispatch } = this.#deps;
    const deferred = dispatch.deferredPeeks;
    dispatch.deferredPeeks = [];
    for (const rec of deferred) {
      if (rec.status !== 'dispatched') continue;
      rec.status = 'failed';
      rec.detail = reason;
      dispatch.reportedIssues.add(rec.cmd.id);
      journal.record({
        seq: nextDriverSeq(),
        kind: 'command',
        id: rec.cmd.id,
        name: rec.cmd.name,
        status: 'failed',
        detail: reason,
      });
      journal.write('plugin:tf-agent/command', {
        cmdId: rec.cmd.id,
        name: rec.cmd.name,
        status: 'failed',
        detail: reason,
      });
    }
  }
}
