import type { ParserEvent } from '../../kernel/parser.ts';
import { nextDriverSeq, type DriverJournal } from '../driver/journal.ts';
import type { DriverSession } from '../driver/session.ts';
import type { TaskState, TurnState, StepState, CommandState } from '../driver/state.ts';
import { STRAY_CLOSE_LEDGER_CAP } from '../tool-results.ts';
import {
  BENIGN_DSML_WRAPPERS,
  NON_BODY_COMMANDS,
  capText,
  dsmlWrapperTagName,
  isPureDsmlWrapper,
  malformedCloserNudge,
} from '../turn-feedback.ts';

type Malformed = Extract<ParserEvent, { type: 'malformed' }>;
type Problem = Extract<ParserEvent, { type: 'malformed' | 'truncated' | 'cycle' }>;

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly memory: TaskState;
  readonly round: TurnState;
  readonly frame: StepState;
  readonly dispatch: CommandState;
}

/** Parser diagnostics are independent of whether the scheduler has a free
 * lane. A malformed token is never executable. */
export class ProtocolRepair {
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  handle(event: Problem): void {
    const { journal, round, frame, dispatch } = this.#deps;
    switch (event.type) {
      case 'malformed':
        return this.#malformed(event);
      case 'truncated':
        // v0.6.6：DSML runaway 已在流内以 `dsml-runaway-abort` 记过账——这次的
        // `unclosed-dsml-invoke` 是同一次事实，不重复记 fault、也不挂盲续写。
        if (event.reason === 'unclosed-dsml-invoke') {
          frame.invalidInvoke = true;
          round.truncation = null;
          break;
        }
        journal.record({ seq: nextDriverSeq(), kind: 'truncated', raw: event.raw, reason: event.reason });
        journal.write('plugin:tf-agent/fault', { fault: 'truncated-command', reason: event.reason });
        // v0.3.2：截断不再只是台账——本步结束前由 #turnLoop 强制一次续写注入。
        round.truncation = { reason: event.reason, raw: event.raw };
        break;
      case 'cycle':
        // 环上的命令永不就绪 → 收束判定以结构化错误重入
        journal.record({ seq: nextDriverSeq(), kind: 'cycle', cycle: event.cycle });
        for (const id of event.cycle) {
          const rec = dispatch.commands.get(id);
          if (rec !== undefined && rec.status === 'pending') {
            rec.status = 'failed';
            rec.detail = `depends_on 环：${event.cycle.join(' -> ')}`;
            journal.record({
              seq: nextDriverSeq(),
              kind: 'command',
              id,
              name: rec.cmd.name,
              status: 'failed',
              detail: rec.detail,
            });
          }
        }
        break;
    }
  }

  #malformed(event: Malformed): void {
    const { env, journal, memory, frame } = this.#deps;
    const { reason, raw } = event;
    journal.record({ seq: nextDriverSeq(), kind: 'malformed', raw, reason });
    const wrapper = dsmlWrapperTagName(raw);
    if (reason === 'dsml-wrapper' && wrapper && BENIGN_DSML_WRAPPERS.has(wrapper) && isPureDsmlWrapper(raw)) {
      journal.write('plugin:tf-agent/note', {
        note: 'dsml-wrapper-ignored',
        level: 'debug',
        reason,
        wrapper,
        raw: raw.slice(0, 120),
      });
      return;
    }
    journal.write('plugin:tf-agent/fault', {
      fault: 'malformed-command',
      reason,
      raw: raw.slice(0, 200),
      detail: `${reason}: ${capText(raw, 120)}`,
    });
    if (
      reason === 'dsml-wrapper' ||
      reason === 'invalid-action-wrapper' ||
      reason === 'invalid-write-body' ||
      reason === 'dsml-unknown-invoke' ||
      reason === 'unclosed-dsml-invoke' ||
      reason.startsWith('dsml-invoke:') ||
      reason.startsWith('missing-attribute:')
    ) {
      frame.invalidInvoke = true;
      return;
    }
    if (reason === 'tf-on-disabled') {
      journal.write('plugin:tf-agent/command', { kind: 'tf-on-ignored', reason: 'branchPrewrite-disabled' });
      journal.warn('[stream-loop] tf-on 分支段已忽略（branchPrewrite 未启用）：整段丢弃，不解析、不执行');
      return;
    }
    if (event.reason.startsWith('bad-attribute-syntax') && !memory.attrSyntaxGuided) {
      memory.attrSyntaxGuided = true;
      env.repairs.set(
        'attribute',
        '[tf-stream:error cmd=protocol] 标签属性里有裸换行或未转义引号，' +
          '整条命令被丢弃（未执行、未占用 id）。多行代码可用 tf-write 成 .py 再 `python 文件.py`；' +
          '单行 python -c 用外层单引号：<tf-bash cmd=\'python -c "print(1)"\' id="b1"/>。',
      );
      journal.record({ seq: nextDriverSeq(), kind: 'fault', fault: 'bad-attribute-guidance', detail: event.reason });
      journal.write('plugin:tf-agent/fault', { fault: 'bad-attribute-guidance', reason: event.reason });
    }
    if (reason.startsWith('stray-close-tag')) this.#stray(event);
  }

  #stray(event: Malformed): void {
    const { env, journal, memory, frame } = this.#deps;
    const seen = (memory.strayCloseCounts.get(event.reason) ?? 0) + 1;
    memory.strayCloseCounts.set(event.reason, seen);
    if (seen > STRAY_CLOSE_LEDGER_CAP) {
      if (seen === STRAY_CLOSE_LEDGER_CAP + 1) {
        journal.record({
          seq: nextDriverSeq(),
          kind: 'fault',
          fault: 'stray-close-flood',
          detail: `${event.reason} 超过 ${STRAY_CLOSE_LEDGER_CAP} 次/回合：后续只进 malformed 事实，不再逐条记 fault`,
        });
        journal.write('plugin:tf-agent/note', {
          note: 'stray-close-flood',
          level: 'debug',
          reason: event.reason,
          cap: STRAY_CLOSE_LEDGER_CAP,
        });
      }
      return;
    }
    if (memory.strayCloseGuided) return;
    const name = event.reason.slice('stray-close-tag:'.length).trim();
    if (name && frame.streamParsedNames.has(name)) {
      journal.record({ seq: nextDriverSeq(), kind: 'fault', fault: 'redundant-closer', detail: event.reason });
      journal.write('plugin:tf-agent/fault', { fault: 'redundant-closer', reason: event.reason, ignored: true });
      return;
    }
    memory.strayCloseGuided = true;
    if (NON_BODY_COMMANDS.has(name)) {
      journal.write('plugin:tf-agent/note', {
        note: 'stray-close-ignored',
        level: 'debug',
        reason: event.reason,
        name,
      });
      return;
    }
    env.repairs.set('closer', malformedCloserNudge(event.raw));
    journal.record({
      seq: nextDriverSeq(),
      kind: 'fault',
      fault: 'malformed-closer-guidance',
      detail: `第一次畸形闭合（${event.reason}）→ 挂定向纠错注入`,
    });
    journal.write('plugin:tf-agent/fault', { fault: 'malformed-closer-guidance', reason: event.reason });
  }
}
