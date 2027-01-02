import { HistoryWindow, searchHistory, tokenizeHistory, type HistoryDoc } from '../../kernel/history-index.ts';
import { activeNote, type Note, type ProjectStore } from './project-store.ts';

const KEY_REFERENCE = /(?:^|\s)@memory:([\p{L}\p{N}_.-]{1,48})(?=\s|$)/gu;
const COMMON = new Set(['the', 'for', 'and', 'from', 'this', 'that', 'with', 'please', '继续', '一下', '这个', '项目', '使用']);

function distinctTerms(text: string): Set<string> {
  const tokens = tokenizeHistory(text.slice(0, 4096));
  return new Set(tokens.filter(t => t.length >= 2 && !COMMON.has(t)));
}

// Keep matching local and deterministic. A CJK unigram or a common English
// word alone is too weak to recall a note. Pinned notes still respect expiry.
export class MemoryRecall {
  readonly #index = new HistoryWindow();
  #docs = new Map<string, HistoryDoc>();
  #active: Note[] = [];
  #version?: string;
  #validUntil = 0;
  #last?: { query: string; matches: Note[] };
  #view = this.#index.sync([]);
  readonly #store: ProjectStore;

  constructor(store: ProjectStore) {
    this.#store = store;
  }

  #refresh(now: number): void {
    const version = this.#store.noteVersion();
    if (this.#version === version && now < this.#validUntil) return;
    const notes = this.#store.notes().filter(note => activeNote(note, now));
    const docs = new Map<string, HistoryDoc>();
    for (const note of notes) {
      const old = this.#docs.get(note.key);
      docs.set(note.key, old?.text === note.value ? old
        : { handle: note.key, target: note.key, text: note.value });
    }
    this.#docs = docs;
    this.#view = this.#index.sync([...docs.values()]);
    this.#last = undefined;
    this.#active = notes;
    this.#validUntil = Math.min(...notes.map(n => n.expiresAt ?? Infinity));
    this.#version = version;
  }

  select(query: string, now = Date.now()): Note[] {
    this.#refresh(now);
    if (!this.#active.length) return [];
    if (this.#last?.query === query) return this.#last.matches.slice();
    const requested = new Set([...query.matchAll(KEY_REFERENCE)].map(m => m[1]!));
    const terms = new Set([...distinctTerms(query.replace(KEY_REFERENCE, ' '))].slice(0, 96));
    const scores = new Map<string, number>();
    if (terms.size) {
      const index = this.#view;
      const wordsInQuery = [...terms];
      const byHandle = new Map(index.docs.map((doc, i) => [doc.handle, index.tf[i]!]));
      for (const hit of searchHistory(index, [[...terms].join(' ')], { limit: 64 })) {
        const words = byHandle.get(hit.handle)!;
        if (wordsInQuery.some(term => words.has(term)))
          scores.set(hit.handle, hit.score);
      }
    }
    const priority = (n: Note) => requested.has(n.key) ? 2 : n.pinned ? 1 : 0;
    const matches = this.#active.filter(n => priority(n) || scores.has(n.key))
      .sort((a, b) => priority(b) - priority(a) ||
        (scores.get(b.key) ?? 0) - (scores.get(a.key) ?? 0) || b.updated - a.updated ||
        (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    this.#last = { query, matches };
    return matches.slice();
  }
}
