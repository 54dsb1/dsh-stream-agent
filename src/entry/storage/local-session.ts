import { join } from 'node:path';
import type { Warn } from '../adapter-kit.ts';
import { randomUUID } from 'node:crypto';
import { logKey } from './local-key.ts';
import { LocalConflictError } from './local-files.ts';
import { firstLine, readLog, updateLog } from './local-log.ts';

const HEADER_KIND = '__tf_agent_header__';

export interface JsonlSessionHandle {
  close(): Promise<void>;
  append(events: readonly unknown[]): Promise<void>;
  read(from: number): Promise<{ events: readonly unknown[]; eventState?: unknown }>;
  header: unknown;
  inheritedEventCount?: number;
}

export interface JsonlPersistence {
  create(header: unknown, opts?: { inheritedEventCount?: number; signal?: AbortSignal }): Promise<JsonlSessionHandle>;
  open(id: string, mode: string, opts?: { signal?: AbortSignal }): Promise<JsonlSessionHandle>;
}

interface SessionHeader {
  kind: typeof HEADER_KIND;
  sessionId?: string;
  generation?: string;
  header?: unknown;
  inheritedEventCount?: number;
}

function decodeHeader(line: string | undefined, id: string): SessionHeader {
  if (line === undefined) throw new Error(`session log not found: ${id}`);
  const rec = JSON.parse(line) as SessionHeader;
  if (rec?.kind !== HEADER_KIND) throw new Error(`invalid session header: ${id}`);
  return rec;
}

function owner(rec: SessionHeader): string | undefined {
  const meta = rec.header as { id?: unknown; sessionId?: unknown } | undefined;
  const id = rec.sessionId ?? meta?.sessionId ?? meta?.id;
  return typeof id === 'string' ? id : undefined;
}

/** Event headers also identify the session's companion ledger and receipts. */
export function sessionFileName(sessionsDir: string, id: string): string {
  return logKey(sessionsDir, id, path => {
    const line = updateLog(path, (_, file) => ({ value: firstLine(file) }));
    if (!line) return undefined;
    try {
      return owner(decodeHeader(line, id));
    } catch {
      return undefined;
    }
  });
}

class JsonlSessionFile implements JsonlSessionHandle {
  readonly #file: string;
  readonly #warn: Warn;
  readonly #id: string;
  #line?: string;
  #record?: SessionHeader;

  constructor(sessionsDir: string, id: string, warn: Warn) {
    this.#file = join(sessionsDir, sessionFileName(sessionsDir, id) + '.jsonl');
    this.#warn = warn;
    this.#id = id;
  }

  init(header: unknown, inheritedEventCount?: number): void {
    const line = JSON.stringify({
      kind: HEADER_KIND,
      sessionId: this.#id,
      generation: randomUUID(),
      header,
      inheritedEventCount,
    });
    updateLog(this.#file, (_, path) => {
      if (firstLine(path) !== undefined) throw new Error(`session already exists: ${this.#id}`);
      return { value: undefined, lines: line + '\n' };
    });
    this.#line = line;
    this.#record = decodeHeader(line, this.#id);
  }

  open(): void {
    const line = updateLog(this.#file, (_, path) => ({ value: firstLine(path) }));
    const rec = decodeHeader(line, this.#id);
    const id = owner(rec);
    if (id !== undefined && id !== this.#id) throw new LocalConflictError(this.#file);
    this.#line = line;
    this.#record = rec;
  }

  #verify(line: string | undefined): void {
    if (this.#line === undefined) throw new Error('session jsonl not initialized');
    if (line !== this.#line) throw new LocalConflictError(this.#file);
  }

  async append(events: readonly unknown[]): Promise<void> {
    if (this.#line === undefined) throw new Error('session jsonl not initialized');
    if (events.length === 0) return;
    const lines = Array.from(events, event => {
      const line = JSON.stringify(event);
      if (line === undefined) throw new TypeError('session event is not JSON serializable');
      return line + '\n';
    }).join('');
    updateLog(this.#file, (_, path) => {
      this.#verify(firstLine(path));
      return { value: undefined, lines };
    });
  }

  async read(from: number): Promise<{ events: readonly unknown[] }> {
    if (this.#line === undefined) throw new Error('session jsonl not initialized');
    const text = readLog(this.#file);
    this.#verify(text?.split('\n', 1)[0]);
    const events: unknown[] = [];
    let skip = Math.max(0, Math.floor(from));
    const offset = text!.indexOf('\n');
    if (offset >= 0)
      for (const line of text!.slice(offset + 1).split('\n')) {
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line);
          if (skip > 0) skip--;
          else events.push(event);
        } catch (error) {
          this.#warn(`会话 JSONL 坏行跳过（${this.#file}）`, error);
        }
      }
    return { events };
  }

  async close(): Promise<void> {
    this.#line = undefined;
  }
  get header(): unknown {
    return this.#record?.header;
  }
  get inheritedEventCount(): number | undefined {
    const n = this.#record?.inheritedEventCount;
    return typeof n === 'number' ? n : undefined;
  }
}

export function createJsonlPersistence(sessionsDir: string, sessionId: string, warn: Warn): JsonlPersistence {
  return {
    async create(header, opts) {
      opts?.signal?.throwIfAborted();
      const f = new JsonlSessionFile(sessionsDir, sessionId, warn);
      f.init(header, opts?.inheritedEventCount);
      return f;
    },
    async open(id, _mode, opts) {
      opts?.signal?.throwIfAborted();
      const f = new JsonlSessionFile(sessionsDir, id, warn);
      f.open();
      return f;
    },
  };
}
