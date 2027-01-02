import type { DriverJournal } from '../driver/journal.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TaskState, DriverCounters, ConversationState, CommandState } from '../driver/state.ts';
import type { ReadPrefetch } from '../context/read-prefetch.ts';
import { extractUserMessageContent } from '../session-events.ts';
import { readStructuredTaskBudget } from '../tool-results.ts';

// Accept a new user task. Only task-local evidence and counters are cleared here.

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
  readonly counters: DriverCounters;
  readonly timeline: ConversationState;
  readonly dispatch: CommandState;
  readonly prefetcher: ReadPrefetch;
}

export class TaskIntake {
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  /** Accept a task without issuing a model request. Only structured options
   * affect limits. User text and attachments remain part of the history. */
  pushUserTask(text: string, message?: unknown): void {
    const { env, settings, memory, counters, timeline, dispatch, prefetcher } = this.#deps;
    this.#recordDiscarded();
    dispatch.releaseTask(memory.taskCommandIds);
    env.shell.beginTask();
    prefetcher.beginTask();
    settings.obs.beginTaskEpoch();
    timeline.beginTask();
    settings.applyPendingSwitches();
    this.#applyBudget(message);
    memory.begin(text, counters, settings.obs.peekMetrics());
    settings.peek.beginTurn();
    settings.peek.invalidate();

    timeline.segmentKeepFrom = settings.renderer.appendBlockCount;
    env.ports.continuity?.prepare(env.turnNumber + 1, text);
    const taskMedia = extractUserMessageContent((message as { content?: unknown } | undefined)?.content).media;
    // DSH admits an empty, identified message for retrying the previous
    // request. Keep the durable marker out of the model's text input.
    if (!text && !taskMedia.length && (message as { id?: string } | undefined)?.id) return;
    settings.renderer.appendHistory({
      role: 'user',
      content: text,
      ...(taskMedia.length > 0 ? { media: taskMedia } : {}),
    });
    settings.obs.registerRequestText(env.turnNumber + 1, text);
  }

  #applyBudget(message?: unknown): void {
    const { settings, memory } = this.#deps;
    const taskBudget = readStructuredTaskBudget(message) ?? {};
    const assemblySteps = settings.source.maxSteps ?? settings.source.maxRequests ?? 0;
    if (taskBudget.maxSteps !== undefined && assemblySteps > 0 && taskBudget.maxSteps > assemblySteps) {
      taskBudget.maxSteps = assemblySteps;
    }
    const assemblyInput = settings.source.maxInputTokens ?? 0;
    if (taskBudget.maxInputTokens !== undefined && assemblyInput > 0 && taskBudget.maxInputTokens > assemblyInput) {
      taskBudget.maxInputTokens = assemblyInput;
    }
    if (settings.effectiveLimits().maxInputTokens !== (taskBudget.maxInputTokens ?? settings.values.maxInputTokens)) {
      settings.resetCompactionPolicy();
    }
    memory.taskBudget = taskBudget;
  }

  #recordDiscarded(): void {
    const { journal, memory } = this.#deps;
    if (memory.plan !== null || memory.planAnnounced !== null) {
      journal.write('plugin:tf-agent/plan', { revision: memory.plan?.revision ?? 0, cleared: 'task-boundary' });
    }
    if (memory.pendingNativeBlocks.length > 0) {
      journal.write('plugin:tf-agent/fault', {
        fault: 'pending-native-dropped',
        reason: 'task-boundary',
        blocks: memory.pendingNativeBlocks.length,
      });
    }
    if (memory.pendingNotes.length > 0) {
      journal.write('plugin:tf-agent/fault', {
        fault: 'pending-notes-dropped',
        reason: 'task-boundary',
        notes: memory.pendingNotes.length,
      });
    }
  }
}
