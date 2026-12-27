import { TfStreamParser, type ParserEvent, type TfCommand } from '../../kernel/parser.ts';
import { testTextBudgeted } from '../../kernel/regex-budget.ts';
import type { DriverJournal } from '../driver/journal.ts';
import { BRANCH_MAX_BODY_CHARS } from '../driver/policy.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TaskState, CommandState } from '../driver/state.ts';
import type { CommandRecord } from '../driver/types.ts';

type Branch = Extract<ParserEvent, { type: 'on' }>;
interface Dependencies {
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
  readonly dispatch: CommandState;
}

function parseBranch(body: string) {
  const branchParser = new TfStreamParser({ branchPrewrite: true });
  const events = [...branchParser.feed(body), ...branchParser.end()];
  const commands: TfCommand[] = [];
  let parseError: string | undefined;
  let nested = false;
  for (const event of events) {
    switch (event.type) {
      case 'command':
        commands.push(event.command);
        if (event.command.on) nested = true;
        break;
      case 'text':
      case 'done':
        break;
      case 'on':
        nested = true;
        break;
      case 'cycle':
        parseError ??= 'cycle:' + event.cycle.join('->');
        break;
      default:
        if (event.type === 'malformed' && /^\s*<tf-on(?=[\s/>])/.test(event.raw)) nested = true;
        parseError ??= `${event.type}:${event.reason}`;
    }
  }
  return { commands, nested, parseError };
}

/** A branch belongs to its actual preceding command, never an old record
 * that happens to have the same ID. All checks precede any child dispatch. */
export class CommandBranch {
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  attach(event: Branch, target: CommandRecord | undefined): boolean {
    const { journal, dispatch } = this.#deps;
    const cmdId = event.afterId ?? '';
    if (!target || target.cmd.id !== cmdId || (target.cmd.name !== 'tf-bash' && target.cmd.name !== 'tf-code')) {
      journal.write('plugin:tf-agent/command', { cmdId, kind: 'tf-on-orphan', reason: 'no-barrier-command-to-attach' });
      journal.warn('[stream-loop] tf-on 分支段无附着目标（非 tf-bash/tf-code 或无前导命令）：已忽略');
      return false;
    }
    const meta = { cmdId, name: target.cmd.name, expect: event.expect.slice(0, 80) };
    if (target.cmd.on) {
      journal.write('plugin:tf-agent/command', { ...meta, kind: 'tf-on-duplicate' });
      return false;
    }
    target.cmd = { ...target.cmd, on: { expect: event.expect, body: event.body } };
    if (target.status === 'pending' || target.status === 'dispatched') {
      dispatch.queue.trackBranch(target);
      journal.write('plugin:tf-agent/command', { ...meta, kind: 'tf-on-attached' });
      return false;
    }
    journal.write('plugin:tf-agent/command', { ...meta, kind: 'tf-on-late', reason: 'replay-now' });
    return !target.branchHandled;
  }

  expand(rec: CommandRecord): TfCommand[] {
    const { journal, settings } = this.#deps;
    const { cmd } = rec;
    if (!cmd.on || (cmd.name !== 'tf-bash' && cmd.name !== 'tf-code') || rec.branchHandled) return [];
    rec.branchHandled = true;
    const meta = { cmdId: cmd.id, name: cmd.name };
    if (!settings.values.branchPrewrite.enabled) {
      journal.write('plugin:tf-agent/command', { ...meta, kind: 'tf-on-ignored', reason: 'branchPrewrite-disabled' });
      journal.warn(`[stream-loop] tf-on 分支段已忽略（branchPrewrite 未启用）：${cmd.id}`);
      return [];
    }
    if (rec.status !== 'ok') {
      journal.write('plugin:tf-agent/command', { ...meta, kind: 'tf-on-skip', reason: 'barrier-failed' });
      return [];
    }
    if (!this.#matches(cmd, cmd.on.expect, rec)) return [];
    const size = cmd.on.body.length;
    if (size > BRANCH_MAX_BODY_CHARS) {
      return this.#reject(
        cmd,
        'body-too-large',
        `分支体 ${size} 字符 > ${BRANCH_MAX_BODY_CHARS}（分支体只适合短动作；大段写文件请直接在主线声明）`,
        { chars: size, max: BRANCH_MAX_BODY_CHARS },
      );
    }
    const { commands, nested, parseError } = parseBranch(cmd.on.body);
    if (nested)
      return this.#reject(cmd, 'nested-on', '分支体内不得再声明 tf-on（嵌套分支无深度护栏，整体拒绝、零执行）');
    if (parseError) return this.#reject(cmd, 'parse-error', parseError, { detail: parseError.slice(0, 200) });
    if (!commands.length) {
      journal.write('plugin:tf-agent/command', { ...meta, kind: 'tf-on-skip', reason: 'empty-branch' });
      return [];
    }
    journal.write('plugin:tf-agent/command', {
      ...meta,
      kind: 'tf-on-run',
      expect: cmd.on.expect.slice(0, 80),
      commands: commands.map(c => c.name),
    });
    const ids = new Map(commands.map((child, i) => [child.id, `${cmd.id}#on${i + 1}`]));
    return commands.map((child, i) => ({
      ...child,
      id: `${cmd.id}#on${i + 1}`,
      seq: 0,
      depends_on: child.depends_on.map(id => ids.get(id) ?? id),
    }));
  }

  #matches(cmd: TfCommand, expect: string, rec: CommandRecord): boolean {
    const { journal, settings } = this.#deps;
    const obsHandle = rec.observation?.handle ?? null;
    const obsText = obsHandle !== null ? settings.obs.contentOf(obsHandle) : null;
    const content = obsText ?? rec.output ?? '';
    if (obsText === null && rec.output !== undefined && rec.output.includes('（内环投影：')) {
      journal.write('plugin:tf-agent/command', {
        cmdId: cmd.id,
        name: cmd.name,
        kind: 'tf-on-expect-truncated',
        chars: rec.output.length,
      });
    }
    let hit = false;
    if (expect.startsWith('re:')) {
      const source = expect.slice(3);
      const verdict = !source.trim()
        ? {
            ok: false as const,
            reason: 'expect 的 re: 正则源为空（空正则匹配一切，不能作为分支条件；请写具体模式或改用子串 expect）',
          }
        : testTextBudgeted(content, source, '');
      if (!verdict.ok) {
        this.#reject(cmd, 'bad-expect-regex', verdict.reason, { detail: verdict.reason.slice(0, 200) });
        return false;
      }
      hit = verdict.hit;
    } else hit = content.includes(expect);
    if (!hit) {
      journal.write('plugin:tf-agent/command', {
        cmdId: cmd.id,
        name: cmd.name,
        kind: 'tf-on-skip',
        reason: 'expect-miss',
        expect: expect.slice(0, 80),
      });
    }
    return hit;
  }

  #reject(cmd: TfCommand, reason: string, detail: string, data?: Record<string, unknown>): never[] {
    const { journal, memory } = this.#deps;
    memory.branchRefusals.push({ cmdId: cmd.id, reason: `branch-${reason}: ${detail}` });
    journal.write('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, kind: 'tf-on-refused', reason, ...data });
    return [];
  }
}
