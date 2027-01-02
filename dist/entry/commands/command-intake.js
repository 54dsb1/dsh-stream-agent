                                                        
import { redactSecrets } from '../../kernel/security.js';
import { nextDriverSeq,                    } from '../driver/journal.js';
                                                          
                                                            
                                                                                        
                                                        
import { repairPythonArg } from '../tool-mapping.js';
import { REPLAYABLE_COMMANDS, SAFE_RETRY_COMMANDS, commandFingerprint } from '../tool-results.js';

                        
                              
                                  
                                    
                             
                            
                            
                                  
 

const DUPLICATE = 'duplicate-id: 同 id 已被不同内容占用，请换新 id';
const endMarker = (cmd           ) => cmd.name === 'tf-final' || cmd.name === 'tf-yield';

/** One owner for command identity, replay and admission to the ready queue.
 * A replay or refusal returns no new record and must never be dispatched. */
export class CommandIntake {
           #deps              ;

  constructor(deps              ) {
    this.#deps = deps;
  }

  register(input           , turn        , step        , position         )                            {
    const { journal, settings, memory, round, frame, dispatch } = this.#deps;
    if (settings.shellMarker && !frame.shell?.issued(input)) {
      frame.invalidInvoke = true;
      return;
    }
    const cmd = this.#normalize(input, turn, step);
    if (settings.program) {
      // The selected DSH registry exclusively owns its inner tools.
      if (cmd.name !== 'tf-call' || cmd.attrs.name !== 'run_code') {
        frame.invalidInvoke = true;
        return;
      }
    } else if (settings.values.channel === 'code') {
      const allowed = settings.codeSource === 'bridge' && cmd.name === 'tf-code';
      if (!allowed) {
        journal.record({
          seq: nextDriverSeq(),
          kind: 'command',
          id: cmd.id,
          name: cmd.name,
          status: 'rejected',
          detail: 'code-channel-yield: 代码通道下本插件不执行 tf-* 命令（让位 PTC，§5.3）',
        });
        journal.write('plugin:tf-agent/command', {
          cmdId: cmd.id,
          name: cmd.name,
          status: 'code-channel-yield',
          source: settings.codeSource ?? 'preset',
        });
        return;
      }
    }
    round.turnCommandIds.add(cmd.id);
    // 0.6.2（第二轮，Change 1）：任务级命令集（失败证据 / 文件版本的事实来源）。
    memory.taskCommandIds.add(cmd.id);
    // v0.3.2：本步摘要（含重复 id 的命令——模型确实发过它们，历史要如实）
    frame.stepCommandIds.push(cmd.id);
    // 0.5.4-P8 批次二（H2-⑦）：模型声明使用某宿主工具 → 下一请求装配该工具的完整 schema
    //（工具定义按需展开；默认关 = 本段零路径）。
    if (cmd.name === 'tf-call' && settings.values.toolIndexing.enabled) {
      const callName = cmd.attrs['name'] ?? '';
      if (callName !== '' && !memory.toolIndexRevealed.has(callName)) {
        memory.toolIndexRevealed.add(callName);
        journal.write('plugin:tf-agent/surface', { event: 'tool-index-reveal', name: callName });
      }
    }
    const fingerprint = commandFingerprint(cmd);
    const previous = dispatch.commands.get(cmd.id);
    let retries = 0;
    if (previous) {
      const same = (previous.fingerprint ?? commandFingerprint(previous.cmd)) === fingerprint;
      if (previous.status === 'ok') {
        if (previous.cmd.name === cmd.name && endMarker(cmd)) {
          previous.fingerprint = fingerprint;
          previous.cmd = cmd;
          this.#acceptEndMarker(previous, turn, step, same ? 'replay' : 'update');
        } else if (same) {
          this.#replay(cmd, previous);
        } else {
          this.#reject(cmd, DUPLICATE, 'duplicate-id-different-content');
        }
        return;
      }
      if (previous.status === 'pending' || previous.status === 'dispatched') {
        this.#reject(cmd, 'duplicate-id: 命令执行中', 'duplicate-id-in-flight');
        return;
      }
      if (previous.status === 'failed') {
        if (!this.#canRetry(cmd, previous, same)) return;
        retries = (previous.failureRetries ?? 0) + 1;
      }
      // A refused command had no side effects. Allow a corrected submission.
    }
    const record                = {
      cmd,
      fingerprint,
      status: 'pending',
      streamSeq: position ?? ++frame.streamSeqCounter,
      ...(retries ? { failureRetries: retries } : {}),
    };
    dispatch.register(record);
    journal.record({ seq: nextDriverSeq(), kind: 'command', id: cmd.id, name: cmd.name, status: 'pending' });
    if (endMarker(cmd)) this.#acceptEndMarker(record, turn, step, 'new');
    else dispatch.queue.add(record);
    return record;
  }

  #normalize(cmd           , turn        , step        )            {
    const { journal, settings, env } = this.#deps;
    if (!settings.values.projection.enabled && (cmd.name === 'tf-read' || cmd.name === 'tf-peek')) {
      // Disabled selectors must not reappear in history or alter replay identity.
      // Keep peek's native line range. Read's synthesized range is projection-only.
      const attrs = { ...cmd.attrs };
      for (const key of ['select', 'head', 'count', 'lines', 'where', 'aggregate']) delete attrs[key];
      if (cmd.name === 'tf-read') {
        delete attrs['from_line'];
        delete attrs['to_line'];
      }
      cmd = { ...cmd, attrs };
    }
    if (
      cmd.name === 'tf-bash' &&
      settings.values.shellTool !== 'custom' &&
      settings.values.shellTool !== 'cmd' &&
      ['streambash', 'bash'].includes(env.shell.target(settings.values.shellTool, settings.currentSurface))
    ) {
      const fixed = repairPythonArg(cmd.attrs['cmd'] ?? '');
      if (fixed !== null) {
        cmd = { ...cmd, attrs: { ...cmd.attrs, cmd: fixed } };
        journal.write('plugin:tf-agent/note', { note: 'python-outer-quote-repaired', turn, step, cmdId: cmd.id });
      }
    }
    return cmd;
  }

  #reject(cmd           , detail        , reason        )       {
    const { frame, journal } = this.#deps;
    const target = cmd.attrs.path ?? cmd.attrs.cmd ?? cmd.attrs.handle ?? '';
    frame.stepRejected.set(cmd.id, { name: cmd.name, target: redactSecrets(target), detail });
    journal.record({ seq: nextDriverSeq(), kind: 'command', id: cmd.id, name: cmd.name, status: 'rejected', detail });
    journal.write('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'rejected', detail: reason });
  }

  #replay(cmd           , prev               )       {
    const { journal, round } = this.#deps;
    journal.record({
      seq: nextDriverSeq(),
      kind: 'command',
      id: cmd.id,
      name: cmd.name,
      status: prev.status,
      detail: `duplicate-idempotent: 返回原回执${prev.handle !== undefined ? `（handle=${prev.handle}）` : ''}`,
      handle: prev.handle,
    });
    journal.write('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'duplicate-idempotent' });
    if (prev.handle && REPLAYABLE_COMMANDS.has(cmd.name)) {
      round.pendingReplays.push({ cmdId: cmd.id, name: cmd.name, handle: prev.handle });
    }
  }

  #canRetry(cmd           , prev               , same         )          {
    const { dispatch, journal } = this.#deps;
    if (same && SAFE_RETRY_COMMANDS.has(cmd.name) && !prev.failureRetries) return true;
    const original = (prev.originalFailure ??= prev.detail ?? 'failed');
    let reason        ;
    if (!same) {
      prev.detail = `${DUPLICATE}（原状态：${original}）`;
      reason = 'duplicate-id-different-content-after-failure';
    } else if (!SAFE_RETRY_COMMANDS.has(cmd.name)) {
      prev.detail = `duplicate-id: 原命令已失败（${original}），为避免重复副作用请换新 id 重发`;
      reason = 'duplicate-id-after-failure';
    } else {
      prev.detail = `已重试 ${(prev.failureRetries ?? 0) + 1} 次仍失败；请换新 id 或先修正输入（最后一次：${original}）`;
      reason = 'retry-exhausted';
    }
    const exhausted = reason === 'retry-exhausted';
    if (exhausted || prev.duplicateRejectionSurfaced) dispatch.reportedIssues.add(cmd.id);
    else {
      dispatch.reportedIssues.delete(cmd.id);
      dispatch.pendingFeedback.add(prev);
    }
    prev.duplicateRejectionSurfaced = true;
    const status = exhausted ? 'failed' : 'rejected';
    journal.record({ seq: nextDriverSeq(), kind: 'command', id: cmd.id, name: cmd.name, status, detail: prev.detail });
    journal.write('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status, detail: reason });
    return false;
  }

  #acceptEndMarker(record               , turn        , step        , kind                             )       {
    const { journal, frame } = this.#deps;
    const { cmd } = record;
    const summary = cmd.attrs['summary'] ?? cmd.attrs['reason'] ?? '';
    record.status = 'ok';
    record.detail = summary;
    frame.stepFinal = summary;
    journal.record({
      seq: nextDriverSeq(),
      kind: 'command',
      id: cmd.id,
      name: cmd.name,
      status: 'ok',
      detail: kind === 'replay' ? 'duplicate-idempotent: 返回原回执' : summary,
    });
    if (kind === 'replay') return;
    const partial = cmd.attrs['status'] === 'partial';
    const yielded = cmd.name === 'tf-yield' || partial;
    if (!yielded) journal.record({ seq: nextDriverSeq(), kind: 'final', summary });
    journal.write('plugin:tf-agent/final', {
      summary,
      turn,
      step,
      cmdId: cmd.id,
      ...(kind === 'update' ? { superseded: true } : {}),
      ...(yielded ? { yielded: true } : {}),
      ...(partial ? { status: 'partial' } : {}),
    });
  }
}
