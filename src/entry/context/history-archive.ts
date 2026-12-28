import {
  buildHistoryIndex,
  historyLineRef,
  historyRecallQueries,
  searchHistory,
  type HistoryDoc,
  type HistoryIndex,
} from '../../kernel/history-index.ts';
import { archiveHistoryDocument, hasSessionArchive, recoverSessionHistory, resolveRuntimeWindow } from '../compaction-runtime.ts';
import type { DriverJournal } from '../driver/journal.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TaskState } from '../driver/state.ts';
import { contentTokenWeight, estimatePromptTokens } from '../request-messages.ts';

// Lazy history index over compacted conversation segments.

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
}

export class HistoryArchive {
  /** P1-3：压缩归档块构建的 BM25F 索引（懒构建，归档追加后失效重建）。 */
  historyDocs: HistoryDoc[] = [];
  historyIndex: HistoryIndex | null = null;
  historyRecovered = false;
  #checked = false;

  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  reset(): void {
    this.historyDocs = [];
    this.historyIndex = null;
    this.historyRecovered = this.#checked = false;
    this.#deps.settings.historyAvailable = false;
  }

  prepareFunctions(): void {
    const { env, settings } = this.#deps;
    const g = settings.values.governance;
    if (this.#checked || settings.historyAvailable || !settings.usingFunctions() ||
        !g.enabled || !g.history || !g.wal || !env.sessionId) return;
    this.#checked = true;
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
    for (const [position, i] of indices.entries()) {
      const block = blocks[i];
      if (block === undefined) continue;
      const doc = archiveHistoryDocument(block.content, turn, archivePath, position, archivedHandles[position]);
      if (doc !== null && !this.historyDocs.some(old => old.handle === doc.handle)) this.historyDocs.push(doc);
    }
    if (this.historyDocs.length > 512) this.historyDocs = this.historyDocs.slice(-512);
    this.historyIndex = null;
    if (this.historyDocs.length) this.#deps.settings.historyAvailable = true;
  }

  historySearchIndex(): HistoryIndex {
    if (this.historyIndex === null) this.historyIndex = buildHistoryIndex(this.historyDocs);
    return this.historyIndex;
  }

  restoreHistoryIndex(): void {
    const { env, settings } = this.#deps;
    if (this.historyRecovered || env.sessionId === undefined || !settings.values.governance.wal) return;
    this.historyRecovered = true;
    if (this.#checked && !settings.historyAvailable) return;
    const disk = recoverSessionHistory(env.files.root, settings.values.governance.archiveDir, env.sessionId);
    this.historyDocs = [...new Map([...disk, ...this.historyDocs].map(doc => [doc.handle, doc])).values()].slice(-512);
    this.historyIndex = null;
    if (this.historyDocs.length) settings.historyAvailable = true;
  }

  appendFocusedHistory(turn: number): void {
    const { journal, settings, memory } = this.#deps;
    const governance = settings.values.governance;
    if (!settings.values.surfaceCompaction || !governance.enabled || !governance.history) return;
    // With no session archive there is no evidence to budget. Avoid walking
    // and estimating an entire stable prefix on each ordinary followup.
    if (!this.historyDocs.length && (this.historyRecovered || !governance.wal ||
        (this.#checked && !settings.historyAvailable))) return;
    const queries = historyRecallQueries(memory.taskPromptText);
    if (queries.length === 0) return;
    const stable = settings.renderer.stableMessages();
    const configuredMaxInput = settings.effectiveLimits().maxInputTokens;
    const window = resolveRuntimeWindow({
      model: settings.values.model,
      configuredMaxInput,
      highWater: settings.effectiveWatermarks().highWater,
      governance,
    });
    const used = estimatePromptTokens([...stable, ...settings.renderer.pendingMessages()], settings.toolChars());
    const budget = window.maxInput <= 0 ? 240 : Math.min(240, window.highWaterTokens - used);
    if (budget < 96) return;
    this.restoreHistoryIndex();
    if (this.historyDocs.length === 0) return;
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
    settings.renderer.appendHistory({ role: 'user', content: header + evidence });
    journal.write('plugin:tf-agent/context', {
      event: 'history-evidence',
      turn,
      hits: count,
      estimatedTokens: Math.ceil(contentTokenWeight(header + evidence)),
    });
  }
}
