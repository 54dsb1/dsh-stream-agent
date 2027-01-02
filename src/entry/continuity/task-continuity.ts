import type { CommandRecord } from '../driver/types.ts';
import type { ChecklistItem } from '../tool-results.ts';
import type { ToolCallAdvertisement } from '../stream-contracts.ts';
import { LocalConflictError } from '../storage/local-files.ts';
import { clean, ProjectStore, type Task, type Outcome } from './project-store.ts';
import { TrackedFiles } from './tracked-files.ts';
import { MemoryRecall } from './memory-recall.ts';

type Warning = (message: string, detail?: unknown) => void;

function followup(previous: string, current: string) {
  if (!previous || !current || current === previous) return current || previous;
  return clean(previous.slice(0, 380) + ' / ' + current.slice(-250), 640);
}

function context(label: string, data: unknown): string {
  // Always render as historical user-level data. Never replay a command,
  // share observation handles, restore approvals or modify the system prompt.
  return '[' + label + '，仅供参考，以用户当前要求为准]\n' +
    JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

function changedFiles(changes: string[], limit: number): string {
  if (!changes.length) return '';
  return context('自上次观察后文件状态变化，来源未知，旧内容可能失效', {
    files: changes.slice(0, limit), more: Math.max(0, changes.length - limit),
  });
}

export function fileOperation(call: ToolCallAdvertisement) {
  if (!['read', 'write', 'edit', 'append', 'read_file', 'write_file', 'edit_file'].includes(call.name)) return;
  try {
    const args = JSON.parse(call.arguments);
    const path = args?.file_path ?? args?.path;
    if (typeof path === 'string' && path) return { path, read: call.name === 'read' || call.name === 'read_file' };
  } catch { /* Invalid arguments are handled by the tool. */ }
}

export const CONFLICT = 'revision_conflict: 文件状态与上次观察不同，本次没有修改。请重新读取目标文件。';

export class TaskContinuity {
  readonly files: TrackedFiles;
  readonly #store: ProjectStore;
  readonly #id: string;
  readonly #warn: Warning;
  #revision?: string;
  #task?: Task;
  #started = false;
  #cold = true;
  #hasConversation = false;
  #writable = true;
  readonly #recall: MemoryRecall;
  #memoryError = false;
  #query = '';
  #recovery = '';
  #compactRecovery = '';
  #lastScan = 0;

  constructor(store: ProjectStore, session: string, warn: Warning) {
    this.#store = store;
    this.#recall = new MemoryRecall(store);
    this.#id = store.taskId(session);
    this.#warn = warn;
    this.files = new TrackedFiles(store.root);
  }

  restoredConversation(): void { this.#hasConversation = true; }

  prepare(turn: number, text: string): string {
    this.#recovery = this.#compactRecovery = '';
    this.#query = text.slice(0, 4096);
    const requested = /^@resume:([a-f0-9]{20})(?:\r?\n|$)/.exec(text);
    const current = clean(requested ? text.slice(requested[0].length) : text, 640);
    let goal = current;
    let carry: Task | undefined;
    let save = true;
    this.#started = false;
    try {
      if (this.#cold || requested) {
        const own = this.#store.load(this.#id);
        if (this.#cold) {
          this.#revision = own?.revision;
          // Never rewind a newer branch after a host rollback or ID reuse.
          if (own && own.turn >= turn) {
            this.#writable = false;
            this.#warn('已有更新的检查点，本会话保留原文件');
          }
        }
        const previous = requested ? this.#store.load(requested[1]!) : own?.turn === turn - 1 ? own : undefined;
        if (requested && !previous) {
          save = false;
          this.#recovery = '[本项目没有该检查点，请核对编号。]';
        }
        if (previous) {
          this.files.restore(previous.files);
          // A completed checkpoint would duplicate the old request after
          // the new prompt, or reintroduce text hidden by host compaction.
          const includeGoal = requested || !this.#hasConversation;
          if (includeGoal || previous.status !== 'completed' || previous.steps.length) {
            this.#compactRecovery = context('历史检查点，未确认的操作不可直接重放', {
              status: previous.status, goal: includeGoal ? previous.goal.slice(0, 160) : undefined, recent: previous.steps.slice(-2),
            });
            this.#recovery = context('历史检查点，未确认的操作不可假定成功或直接重放', {
              turn: previous.turn, step: previous.step, status: previous.status,
              goal: includeGoal ? previous.goal : undefined, recent: previous.steps,
              plan: includeGoal || previous.status !== 'completed' ? previous.plan : undefined,
            });
          }
          if (requested || previous.status !== 'completed' || !current) carry = previous;
        }
      } else if (this.#task && (this.#task.status !== 'completed' || !current)) {
        carry = this.#task;
      }
    } catch (error) {
      this.#writable = false;
      this.#warn('检查点不可读取，本次不覆盖原文件', error);
    }
    this.#cold = false;
    if (carry) goal = followup(carry.goal, current);
    this.#task = save ? { turn, step: 0, status: 'running', goal,
      steps: carry?.steps.slice() ?? [], plan: carry?.plan.slice() ?? [], files: [] } : undefined;
    this.#query = (carry ? current + ' ' + carry.goal : this.#query).slice(0, 4096);
    this.scan(true);
    return this.#recovery;
  }

  scan(force = false): void {
    const now = performance.now();
    if (!force && now - this.#lastScan < 1500) return;
    this.#lastScan = now;
    this.files.changes();
  }

  background() {
    const pending = this.files.pending();
    return {
      changes: changedFiles(pending, 8), compactChanges: changedFiles(pending, 1),
      recovery: this.#recovery, compactRecovery: this.#compactRecovery,
    };
  }

  memoryOptions(): string[] {
    try {
      const matches = this.#recall.select(this.#query).slice(0, 6).map(({ key, value }) => ({ key, value }));
      this.#memoryError = false;
      // Try progressively smaller whole-note bundles. Never cut a note in half.
      return matches.map((_, i) => context('项目记忆', matches.slice(0, matches.length - i)));
    } catch {
      // A JSON parser error may contain a fragment of the private file.
      if (!this.#memoryError) this.#warn('项目记忆不可读取，本次不使用旧值');
      this.#memoryError = true;
      return [];
    }
  }

  start(turn: number): void {
    if (this.#task && this.#task.turn + 1 === turn) {
      this.#task = { ...this.#task, turn, step: 0, status: 'running' };
    }
    if (this.#task?.turn !== turn) return;
    this.#started = true;
    this.#save();
  }

  steer(text: string): void {
    if (!this.#task || !this.#started) return;
    this.#task.goal = followup(this.#task.goal, clean(text, 640));
    this.#query = (text + ' ' + this.#query).slice(0, 4096);
    this.#save();
  }

  #record(value: string) {
    const entries = this.#task?.steps;
    if (!entries) return;
    entries.push(clean(value, 144));
    if (entries.length > 12) entries.shift();
  }

  native(name: string, ok: boolean): void {
    this.#record((ok ? 'ok ' : 'failed ') + name);
  }

  settle(step: number, ids: readonly string[], commands: ReadonlyMap<string, CommandRecord>,
         plan: ReadonlyMap<string, ChecklistItem> | undefined): void {
    if (!this.#task || !this.#started) return;
    this.#task.step = step;
    for (const id of ids.slice(-12)) {
      const rec = commands.get(id);
      if (!rec) continue;
      const path = rec.cmd.attrs.path;
      const pathHint = path && this.files.label(path);
      this.#record(rec.status + ' ' + rec.cmd.name + (pathHint ? ' ' + pathHint : ''));
    }
    if (plan) this.#task.plan = [...plan.values()].slice(0, 10).map(i => clean(i.status + ' ' + i.text, 160));
  }

  checkpoint(): void {
    if (this.#started) this.#save();
  }

  finish(status: Outcome): void {
    if (!this.#task || !this.#started) return;
    this.#task.status = status;
    this.#save();
    this.#started = false;
  }

  #save(): void {
    if (!this.#task || !this.#writable) return;
    try {
      this.#task.files = this.files.snapshot();
      this.#revision = this.#store.save(this.#id, this.#revision, this.#task);
    } catch (error) {
      // A newer process or an explicit forget wins over this stale writer.
      this.#writable = false;
      this.#warn(error instanceof LocalConflictError
        ? '其他进程已更新或删除检查点，本会话停止写入检查点'
        : '检查点保存失败，本会话停止写入检查点', error);
    }
  }
}

export function openContinuity(state: string, root: string | undefined, id: string, warn: Warning) {
  if (!root || !id || process.env.STREAM_AGENT_CONTINUITY === '0') return;
  try {
    return new TaskContinuity(new ProjectStore(state, root), id, warn);
  } catch (error) {
    warn('工作区不可用，本会话停用持续任务', error);
    return;
  }
}
