// File transactions for local plugin state. The JSON snapshot is the data.
// SQLite holds only the OS writer lock. No payload, revision or PID lives there.
import {
  closeSync,
  constants,
  copyFileSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const LOCK_NAME = '.stream-agent.lock.sqlite';
const LOCK_WAIT_MS = 10_000;
const held = new Set<string>();

export class LocalConflictError extends Error {
  readonly code = 'STATE_CONFLICT';
  constructor(file: string) {
    super(`Local state changed since the last read: ${file}`);
    this.name = 'LocalConflictError';
  }
}

export function synchronous<T>(value: T): T {
  if (value != null && typeof (value as { then?: unknown }).then === 'function') {
    // An accidental async callback may also reject after we have rolled back.
    void Promise.resolve(value).catch(() => {});
    throw new TypeError('local transactions require a synchronous callback');
  }
  return value;
}

/**
 * Serialize the entire read/modify/publish sequence, including initialization
 * and crash recovery. BEGIN IMMEDIATE waits in the SQLite VFS. Process exit
 * releases the OS lock, even on SIGKILL. Never delete or rotate the lock file.
 */
export function withLocalWriter<T>(file: string, run: (absolutePath: string) => T): T {
  const dir = dirname(resolve(file));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const root = realpathSync.native(dir);
  const lock = join(root, LOCK_NAME);
  const key = process.platform === 'win32' ? lock.toLowerCase() : lock;
  if (held.has(key)) throw new Error(`nested local transaction: ${file}`);
  // Lazy loading keeps plugins using host persistence independent of SQLite.
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (!sqlite) throw new Error('node:sqlite unavailable, refusing an unlocked local write');
  const db = new sqlite.DatabaseSync(lock);
  held.add(key);
  try {
    try {
      db.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}; BEGIN IMMEDIATE`);
    } catch (error) {
      if ((error as { errcode?: number }).errcode === 5) {
        throw new Error(`local state lock timeout (${LOCK_WAIT_MS} ms): ${file}`, { cause: error });
      }
      throw error;
    }
    return synchronous(run(join(root, basename(file))));
  } finally {
    // Closing an uncommitted, empty transaction just releases the reservation.
    try {
      db.close();
    } finally {
      held.delete(key);
    }
  }
}

export function readTextIfPresent(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// Windows can briefly deny rename/unlink while another process closes a
// reader. Keep the writer lock and the original snapshot throughout. Retry
// only the metadata operation (255 ms total), never the transaction callback.
function changeFile(operation: () => void): void {
  if (process.platform !== 'win32') return operation();
  let pause: Int32Array | undefined;
  for (let delay = 1; ; delay *= 2) {
    try {
      return operation();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (delay > 128 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
      pause ??= new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(pause, 0, 0, delay);
    }
  }
}

export function removeFile(file: string): void {
  changeFile(() => unlinkSync(file));
}

export function removeIfPresent(file: string): void {
  try {
    removeFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export function syncParent(file: string): void {
  // The Windows fs API does not expose flushable directory handles.
  if (process.platform === 'win32') return;
  const fd = openSync(dirname(file), 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Only under withLocalWriter. A killed writer can leave this reserved staging file. */
export function publishText(file: string, text: string): void {
  const tmp = file + '.dsh-tmp';
  removeIfPresent(tmp);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, text, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    changeFile(() => renameSync(tmp, file));
  } catch (error) {
    removeIfPresent(tmp);
    throw error;
  }
  syncParent(file);
}

/** Preserve the only copy of malformed data even if the replacement fails. */
export function backupCorrupt(file: string): string {
  let backup = file + '.corrupt';
  for (let n = 0; ; ++n) {
    try {
      copyFileSync(file, backup, constants.COPYFILE_EXCL);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      backup = `${file}.corrupt-${Date.now()}-${n}`;
    }
  }
  const fd = openSync(backup, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncParent(backup);
  return backup;
}

export function updateSnapshot<T>(
  file: string,
  update: (current: string | undefined, path: string) => { value: T; text?: string },
): T {
  return withLocalWriter(file, path => {
    removeIfPresent(path + '.dsh-tmp');
    const before = readTextIfPresent(path);
    const { value, text } = synchronous(update(before, path));
    synchronous(value);
    if (text !== undefined && text !== before) publishText(path, text);
    return value;
  });
}
