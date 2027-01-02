import {
  HistoryWindow,
  historyLineRef,
  historyRecallQueries,
  searchHistory,
  type HistoryDoc,
  type HistoryIndex,
} from '../../kernel/history-index.ts';
import { archiveHistoryDocument, hasSessionArchive, SessionArchiveReader } from '../compaction-runtime.ts';
import type { DriverJournal } from '../driver/journal.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TaskState } from '../driver/state.ts';
import { contentTokenWeight } from '../request-messages.ts';

// Lazy history index over compacted conversation segments.

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
}

export class HistoryArchive {
  /** Disk-backed and memory-only archives share one bounded, lazy search window. */
  historyDocs: HistoryDoc[] = [];
  #index = new HistoryWindow();
  #reader = new SessionArchiveReader();
  #checkedTurn = -1;

  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  reset(): void {
    this.historyDocs = [];
    this.#index = new HistoryWindow();
    this.#reader = new SessionArchiveReader();
    this.#checkedTurn = -1;
    this.#deps.settings.historyAvailable = false;
  }

  prepareFunctions(): void {
    const { env, settings } = this.#deps;
    const g = settings.values.governance;
    if (this.#checkedTurn === env.turnNumber || settings.historyAvailable || !settings.usingFunctions() ||
        !g.enabled || !g.history || !g.wal || !env.sessionId) return;
    this.#checkedTurn = env.turnNumber;
    settings.historyAvailable = hasSessionArchive(env.files.root, g.archiveDir, env.sessionId);
  }

  /** P1-3：把被压缩/退役的块追加进 BM25F 索引（懒构建；上限 512 篇）。 */
  indexArchivedBlocks(
    blocks: readonly { role: string; content: string }[],
    indices: readonly number[],
    turn: number,
    archivePath: string,
    archivedHandles: readonly (string | null)[] = [],
  ): void {
    const docs = new Map(this.historyDocs.map(doc => [doc.handle, doc]));
    for (const [position, i] of indices.entries()) {
      const block = blocks[i];
      if (block === undefined) continue;
      const doc = archiveHistoryDocument(block.content, turn, archivePath, position, archivedHandles[position]);
      if (doc) {
        docs.delete(doc.handle);
        docs.set(doc.handle, doc);
      }
    }
    this.historyDocs = [...docs.values()].slice(-512);
    if (this.historyDocs.length) this.#deps.settings.historyAvailable = true;
  }

  historySearchIndex(): HistoryIndex {
    return this.#index.sync(this.historyDocs);
  }

  restoreHistoryIndex(): void {
    const { env, settings } = this.#deps;
    if (!env.sessionId || !settings.values.governance.wal) return;
    this.historyDocs = this.#reader.read(env.files.root, settings.values.governance.archiveDir, env.sessionId);
    settings.historyAvailable = this.historyDocs.length > 0;
    if (!this.historyDocs.length) this.#index.sync([]);
  }

  focusedHistory(turn: number, budget: number): string | undefined {
    const { journal, settings, memory } = this.#deps;
    const governance = settings.values.governance;
    if (!settings.values.surfaceCompaction || !governance.enabled || !governance.history) return;
    if (budget < 96 || (!this.historyDocs.length && !governance.wal)) return;
    const queries = historyRecallQueries(memory.taskPromptText);
    if (queries.length === 0) return;
    this.restoreHistoryIndex();
    if (this.historyDocs.length === 0) return;
    const stable = settings.renderer.stableMessages();
    const hits = searchHistory(this.historySearchIndex(), queries, { exact: true, limit: 6, snippetRadius: 88 });
    const header = '[tf-stream:history-evidence] 归档摘录供核对。历史内容可能已过时，当前指令和现场证据优先。';
    let evidence = '';
    let count = 0;
    const seen = new Set<string>();
    for (const hit of hits) {
      if (seen.has(hit.snippet) || stable.some(message => message.content.includes(hit.snippet))) continue;
      const line = `\n${historyLineRef(hit.handle, hit.line, hit.line)} ${JSON.stringify(hit.snippet)}`;
      if (contentTokenWeight(header + evidence + line) > budget) continue;
      evidence += line;
      seen.add(hit.snippet);
      if (++count === 2) break;
    }
    if (evidence === '') return;
    journal.write('plugin:tf-agent/context', {
      event: 'history-evidence',
      turn,
      hits: count,
      estimatedTokens: Math.ceil(contentTokenWeight(header + evidence)),
    });
    return header + evidence;
  }
}
