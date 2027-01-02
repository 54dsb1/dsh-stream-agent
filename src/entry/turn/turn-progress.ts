import { classifyTool } from '../../kernel/obs.ts';
import { nextDriverSeq, type DriverJournal } from '../driver/journal.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TaskState, TurnState, CommandState } from '../driver/state.ts';
import type { CommandRecord } from '../driver/types.ts';
import {
  CONTENT_CALL_FAMILIES,
  CONTENT_MUTATING_COMMANDS,
  DECLARATIVE_COMMANDS,
  MUTATING_CALL_FAMILIES,
  MUTATING_COMMANDS,
  PLAN_ONLY_CALL_TOOLS,
  normalizeTaskPath,
} from '../tool-results.ts';
import { capText } from '../turn-feedback.ts';

// Classify useful progress separately from retries and duplicate observations.

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
  readonly round: TurnState;
  readonly dispatch: CommandState;
}

export class TurnProgress {
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  turnProgress(): { information: number; fileMutations: number } {
    const { round, dispatch } = this.#deps;
    let information = 0,
      fileMutations = 0;
    for (const id of round.turnCommandIds) {
      const rec = dispatch.commands.get(id);
      if (rec?.status !== 'ok') continue;
      if (this.isMutationOk(rec)) fileMutations++;
      else if (this.#isInformative(rec)) information++;
    }
    return { information, fileMutations };
  }

  productiveOkCount(): number {
    const progress = this.turnProgress();
    return progress.information + progress.fileMutations;
  }

  /** v0.6.3（B 组）：单条 ok 命令是否改写了文件**内容**（删除/建目录/移动不算）。 */
  isContentMutation(rec: CommandRecord): boolean {
    if (CONTENT_MUTATING_COMMANDS.has(rec.cmd.name)) return true;
    if (rec.cmd.name !== 'tf-call') return false;
    const tool = rec.cmd.attrs['name'] ?? 'tf-call';
    return !PLAN_ONLY_CALL_TOOLS.has(tool.toLowerCase()) && CONTENT_CALL_FAMILIES.has(classifyTool(tool));
  }

  #isInformative(rec: CommandRecord): boolean {
    const { settings, memory } = this.#deps;
    if (DECLARATIVE_COMMANDS.has(rec.cmd.name)) return false;
    // 自写回验：原文是本任务 tf-write 写的，读它不产生新事实（与修复限制 1 同判据）。
    if (
      rec.cmd.name === 'tf-read' &&
      settings.values.selfReadFeedback !== 'full' &&
      typeof rec.cmd.attrs['path'] === 'string' &&
      memory.writtenPaths.has(normalizeTaskPath(rec.cmd.attrs['path']))
    )
      return false;
    return rec.observation?.info_gain === 'full';
  }

  /** 声明式待办不会改变工作区。 */
  isMutationOk(rec: CommandRecord): boolean {
    if (rec.programMutation || MUTATING_COMMANDS.has(rec.cmd.name)) return true;
    if (rec.cmd.name !== 'tf-call') return false;
    const tool = rec.cmd.attrs['name'] ?? 'tf-call';
    return !PLAN_ONLY_CALL_TOOLS.has(tool.toLowerCase()) && MUTATING_CALL_FAMILIES.has(classifyTool(tool));
  }

  deliverFallbackFinal(turn: number, step: number, detail: string, text = '本回合已中止。'): void {
    const { env, journal, round } = this.#deps;
    if (round.fallbackFinalDelivered) return;
    round.fallbackFinalDelivered = true;
    try {
      env.ports.events?.finalAnswer?.(turn, step, text);
    } catch (error) {
      journal.warn('中止说明写入失败', error);
    }
    journal.record({
      seq: nextDriverSeq(),
      kind: 'fault',
      fault: 'fallback-final',
      detail: capText(detail, 120),
    });
    journal.write('plugin:tf-agent/fault', {
      fault: 'fallback-final',
      detail,
      turn,
      step,
      commands: this.productiveOkCount(),
    });
  }
}
