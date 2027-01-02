import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { redactSecrets } from '../../kernel/security.ts';
import { LocalConflictError, publishText, readTextIfPresent, removeIfPresent, syncParent, withLocalWriter } from '../storage/local-files.ts';
import { pathKey, validStamps, type FileStamp } from './tracked-files.ts';

export const TASK_ID = /^[a-f0-9]{20}$/;
const KEY = /^[\p{L}\p{N}_.-]{1,48}$/u;
const STATES = ['running', 'completed', 'aborted', 'blocked', 'error', 'awaiting:user', 'max-tokens'] as const;
export type Outcome = typeof STATES[number];
export interface Task {
  turn: number;
  step: number;
  status: Outcome;
  goal: string;
  steps: string[];
  plan: string[];
  files: FileStamp[];
}
export type Checkpoint = Task & { id: string; updated: string; revision: string };
export type Note = {
  key: string;
  value: string;
  pinned: boolean;
  archived: boolean;
  updated: number;
  expiresAt?: number;
};
export type NoteAction = 'pin' | 'unpin' | 'archive' | 'restore';

export function activeNote(note: Note, now: number): boolean {
  return !note.archived && (note.expiresAt === undefined || note.expiresAt > now);
}

export function clean(text: string, limit: number): string {
  const excerpt = text.slice(0, 8192)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*/gi, '[REDACTED]')
    .replace(/\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|npm_[a-zA-Z0-9]{20,})\b/g, '[REDACTED]');
  return redactSecrets(excerpt).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, limit).trimEnd();
}

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function validText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && clean(value, limit) === value;
}

function readSmall(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.size > 131072) throw new Error('状态文件类型或大小异常');
  return readTextIfPresent(file);
}

function checkStrings(value: unknown, count: number, width: number) {
  return Array.isArray(value) && value.length <= count && value.every(item => validText(item, width));
}

function parseState(text: string) {
  try { return JSON.parse(text); }
  catch { throw new Error('状态文件不是有效的 JSON'); }
}

function parseTask(text: string | undefined, project: string, id: string): Checkpoint | undefined {
  if (text === undefined) return;
  const row = parseState(text);
  if (row?.schema !== 1 || row.project !== project || row.id !== id ||
      typeof row.revision !== 'string' || !/^[0-9a-f-]{36}$/.test(row.revision) ||
      typeof row.updated !== 'string' || new Date(row.updated).toISOString() !== row.updated ||
      !Number.isSafeInteger(row.turn) || row.turn < 1 || !Number.isSafeInteger(row.step) || row.step < 0 ||
      !STATES.includes(row.status) || !validText(row.goal, 640) || !checkStrings(row.steps, 12, 144) ||
      !checkStrings(row.plan, 10, 160) || !validStamps(row.files)) throw new Error('检查点格式或项目身份不符');
  const { turn, step, status, goal, steps, plan, updated, revision } = row;
  const files = (row.files as FileStamp[]).map(({ path, version }) => ({ path, version }));
  return { id, turn, step, status, goal, steps, plan, files, updated, revision };
}

function parseNotes(text: string | undefined, project: string): Note[] {
  if (text === undefined) return [];
  const row = parseState(text);
  if ((row?.schema !== 1 && row?.schema !== 2) || row.project !== project ||
      !Array.isArray(row.notes) || row.notes.length > 64)
    throw new Error('项目记忆格式或项目身份不符');
  const keys = new Set<string>();
  return row.notes.map((note: Note) => {
    if (!validText(note?.key, 48) || !KEY.test(note.key) || keys.has(note.key) || !note.value || !validText(note.value, 240))
      throw new Error('记忆条目无效');
    keys.add(note.key);
    const { key, value, pinned, archived, updated, expiresAt } = note;
    // v0.9 notes were project-wide, with no expiry.
    if (row.schema === 1) return { key, value, pinned: true, archived: false, updated: 0 };
    if (typeof pinned !== 'boolean' || typeof archived !== 'boolean' ||
        !Number.isSafeInteger(updated) || updated < 0 ||
        (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= 0 || expiresAt > 8640000000000000)))
      throw new Error('记忆的状态或有效期无效');
    return { key, value, pinned, archived, updated, ...(expiresAt === undefined ? {} : { expiresAt }) };
  });
}

// The state root belongs to the plugin, never the source tree. No project
// files are trusted as memory, and session IDs are never used as paths.
export class ProjectStore {
  readonly root: string;
  readonly #project: string;
  readonly #dir: string;

  constructor(state: string, root: string) {
    this.root = resolve(root);
    const real = realpathSync.native(this.root);
    if (!statSync(real).isDirectory()) throw new Error('工作目录无效');
    this.#project = hash(pathKey(real));
    this.#dir = join(state, 'projects', this.#project);
  }

  taskId(session: string): string {
    return hash(this.#project + '\0' + session).slice(0, 20);
  }

  #file(id: string) {
    if (!TASK_ID.test(id)) throw new Error('检查点编号无效');
    return join(this.#dir, 'tasks', id + '.json');
  }

  load(id: string) {
    return parseTask(readSmall(this.#file(id)), this.#project, id);
  }

  list(): { tasks: Checkpoint[]; invalid: number } {
    let names: string[];
    try { names = readdirSync(join(this.#dir, 'tasks')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { tasks: [], invalid: 0 };
      throw error;
    }
    const tasks: Checkpoint[] = [];
    let invalid = 0;
    for (const name of names) {
      if (!/^[a-f0-9]{20}\.json$/.test(name)) continue;
      try {
        const task = this.load(name.slice(0, -5));
        if (task) tasks.push(task);
      } catch { invalid++; }
    }
    return { tasks: tasks.sort((a, b) => b.updated.localeCompare(a.updated)), invalid };
  }

  save(id: string, expected: string | undefined, task: Task): string {
    return withLocalWriter(this.#file(id), path => {
      const before = readSmall(path);
      if (parseTask(before, this.#project, id)?.revision !== expected) throw new LocalConflictError(path);
      const revision = randomUUID();
      const row = { ...task, schema: 1, project: this.#project, id, revision, updated: new Date().toISOString() };
      publishText(path, JSON.stringify(row) + '\n');
      return revision;
    });
  }

  forget(id: string): void {
    withLocalWriter(this.#file(id), file => {
      removeIfPresent(file);
      removeIfPresent(file + '.dsh-tmp');
      syncParent(file);
    });
  }

  notes(): Note[] {
    return parseNotes(readSmall(join(this.#dir, 'memory.json')), this.#project);
  }

  noteVersion(): string {
    const stat = lstatSync(join(this.#dir, 'memory.json'), { bigint: true, throwIfNoEntry: false });
    if (!stat) return 'missing';
    if (!stat.isFile() || stat.size > 131072n) throw new Error('项目记忆文件类型或大小异常');
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  }

  #changeNotes(change: (current: Note[]) => Note[]): Note[] {
    return withLocalWriter(join(this.#dir, 'memory.json'), file => {
      const before = readSmall(file);
      const notes = change(parseNotes(before, this.#project));
      if (notes.length > 64) throw new Error('项目记忆最多 64 条，请先清理过期或不需要的条目');
      const text = JSON.stringify({ schema: 2, project: this.#project, notes }) + '\n';
      if (text !== before) publishText(file, text);
      return notes;
    });
  }

  editNote(key: string, value?: string, options: { pinned?: boolean; ttlMs?: number } = {}): Note[] {
    if (!KEY.test(key) || !validText(key, 48)) throw new Error('记忆键限 1–48 个字母、数字、点、横线或下划线');
    if (value !== undefined && (!value || !validText(value, 240)))
      throw new Error('请使用 1–240 个字符的单行文本，避免密钥、控制字符和连续空格');
    const ttl = options.ttlMs;
    if (ttl !== undefined && (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > 3650 * 86400000))
      throw new Error('有效期限必须大于 0 且不超过 3650 天');
    return this.#changeNotes(current => {
      const notes = current.filter(note => note.key !== key);
      const updated = Date.now();
      if (value !== undefined) notes.push({
        key, value, pinned: options.pinned === true, archived: false, updated,
        ...(ttl === undefined ? {} : { expiresAt: updated + ttl }),
      });
      return notes;
    });
  }

  changeNote(key: string, action: NoteAction): Note[] {
    return this.#changeNotes(notes => {
      const note = notes.find(n => n.key === key);
      if (!note) throw new Error('本项目没有该记忆');
      if (action === 'pin' || action === 'unpin') note.pinned = action === 'pin';
      else note.archived = action === 'archive';
      note.updated = Date.now();
      return notes;
    });
  }

  pruneNotes(): Note[] {
    return this.#changeNotes(notes => notes.filter(n => n.expiresAt === undefined || n.expiresAt > Date.now()));
  }
}
