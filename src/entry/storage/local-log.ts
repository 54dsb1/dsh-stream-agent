// Append-only logs keep their existing JSONL format. A durable undo record
// protects an entire append (including multiple events) without copying a long
// transcript on each write. Readers use the same lock as appenders.
import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, openSync, readSync, writeFileSync } from 'node:fs';
import {
  publishText,
  readTextIfPresent,
  removeFile,
  removeIfPresent,
  synchronous,
  syncParent,
  withLocalWriter,
} from './local-files.ts';

interface Undo {
  fileId: string;
  before: number;
  after: number;
}

function identity(fd: number): { fileId: string; size: number } {
  const stat = fstatSync(fd, { bigint: true });
  const size = Number(stat.size);
  if (!stat.isFile() || !Number.isSafeInteger(size)) throw new Error('invalid local log');
  return { fileId: `${stat.dev}:${stat.ino}`, size };
}

function recover(path: string, marker: string): void {
  const raw = readTextIfPresent(marker);
  if (raw === undefined) return;
  const undo = JSON.parse(raw) as Undo;
  const fd = openSync(path, 'r+');
  try {
    const { fileId, size } = identity(fd);
    if (
      !undo ||
      undo.fileId !== fileId ||
      !Number.isSafeInteger(undo.before) ||
      !Number.isSafeInteger(undo.after) ||
      undo.before < 0 ||
      undo.before > size ||
      size > undo.after
    ) {
      // Someone replaced or modified this log outside the transaction protocol.
      throw new Error(`cannot safely roll back local log: ${path}`);
    }
    if (size !== undo.before) ftruncateSync(fd, undo.before);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  removeFile(marker);
  syncParent(marker);
}

function append(path: string, marker: string, lines: string): void {
  if (!lines.endsWith('\n')) throw new TypeError('expected complete JSONL lines');
  if (!existsSync(path)) {
    publishText(path, lines);
    return;
  }
  try {
    const fd = openSync(path, 'a+');
    try {
      const { fileId, size } = identity(fd);
      const tail = Buffer.alloc(1);
      const needsSeparator = size > 0 && readSync(fd, tail, 0, 1, size - 1) === 1 && tail[0] !== 10;
      const body = needsSeparator ? '\n' + lines : lines;
      const undo: Undo = { fileId, before: size, after: size + Buffer.byteLength(body) };
      publishText(marker, JSON.stringify(undo));
      writeFileSync(fd, body, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // This unlink is the commit point. A crash before it rolls back on next access.
    removeFile(marker);
  } catch (error) {
    try {
      recover(path, marker);
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], `local log recovery pending: ${path}`);
    }
    throw error;
  }
  syncParent(marker);
}

export function updateLog<T>(
  file: string,
  update: (read: () => string | undefined, path: string) => { value: T; lines?: string },
): T {
  return withLocalWriter(file, path => {
    const marker = path + '.dsh-undo';
    removeIfPresent(path + '.dsh-tmp');
    removeIfPresent(marker + '.dsh-tmp');
    recover(path, marker);
    const { value, lines } = synchronous(update(() => readTextIfPresent(path), path));
    synchronous(value);
    if (lines) append(path, marker, lines);
    return value;
  });
}

export function appendLog(file: string, lines: string): void {
  updateLog(file, () => ({ value: undefined, lines }));
}

export function readLog(file: string): string | undefined {
  if (!existsSync(file) && !existsSync(file + '.dsh-undo')) return undefined;
  return updateLog(file, read => ({ value: read() }));
}

/** Read only the header, even on a large session. Call inside updateLog. */
export function firstLine(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const chunks: Buffer[] = [];
    for (;;) {
      const buf = Buffer.allocUnsafe(4096);
      const n = readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      const bytes = buf.subarray(0, n);
      const end = bytes.indexOf(10);
      chunks.push(end < 0 ? bytes : bytes.subarray(0, end));
      if (end >= 0) break;
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** Bounded tail probe inside updateLog. Missing LF, short reads and lines
 * exceeding the probe budget all require the caller's full validation path. */
export function lastCompleteLine(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const { size } = fstatSync(fd);
    if (!size) return undefined;
    const buf = Buffer.allocUnsafe(Math.min(size, 8192));
    const offset = size - buf.length;
    const n = readSync(fd, buf, 0, buf.length, offset);
    if (n !== buf.length || buf[n - 1] !== 10) return undefined;
    const bytes = buf.subarray(0, n - 1);
    const start = bytes.lastIndexOf(10) + 1;
    if (!start && offset > 0) return undefined;
    return bytes.toString('utf8', start);
  } finally {
    closeSync(fd);
  }
}
