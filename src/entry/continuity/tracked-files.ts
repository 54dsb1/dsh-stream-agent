import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { isSecretPath, redactSecrets } from '../../kernel/security.ts';

const LIMIT = 32;
export type FileStamp = { path: string; version: string };

export function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

export function validPath(path: unknown): path is string {
  return typeof path === 'string' && path.length > 0 && path.length <= 384 &&
    !isAbsolute(path) && !/[\\:\x00-\x1f\x7f]/.test(path) && redactSecrets(path) === path &&
    !/\b(?:sk-|gh[pousr]_|npm_)[a-zA-Z0-9_-]{16,}/.test(path) &&
    path.split('/').every(part => !!part && part !== '.' && part !== '..' && !/[. ]$/.test(part) &&
      !/^(?:\.git|\.ssh|\.dsh-stream-agent)$/i.test(part) && !isSecretPath(part));
}

export function validStamps(items: unknown): items is FileStamp[] {
  return Array.isArray(items) && items.length <= LIMIT && items.every(item =>
    validPath(item?.path) && typeof item.version === 'string' &&
    (item.version === 'missing' || /^-?\d{1,32}(?::-?\d{1,32}){4}$/.test(item.version)));
}

// Only inspect file identity and metadata. No recursive watcher, source reads,
// or execution of paths supplied by the stored checkpoint.
export class TrackedFiles {
  readonly #files = new Map<string, FileStamp>();
  readonly #announced = new Map<string, string>();
  readonly #root: string;
  readonly #real: string;

  constructor(root: string) {
    this.#root = resolve(root);
    this.#real = realpathSync.native(this.#root);
  }

  #relative(raw: string): string | undefined {
    if (!raw || typeof raw !== 'string' || raw.includes('\0')) return;
    if (process.platform === 'win32' && /^(?:[\\/]{2}|[a-z]:(?![\\/]))/i.test(raw)) return;
    const abs = resolve(this.#root, raw);
    for (const root of [this.#root, this.#real]) {
      const path = relative(root, abs).split(sep).join('/');
      if (validPath(path)) return path;
    }
  }

  #version(path: string): string {
    try {
      // Do not follow a replaced parent directory into a different project.
      let abs = this.#real;
      for (const part of path.split('/')) {
        abs = resolve(abs, part);
        const info = lstatSync(abs, { bigint: true });
        if (info.isSymbolicLink()) return 'unavailable';
        if (info.isFile()) {
          if (relative(this.#real, abs).split(sep).join('/') !== path) return 'unavailable';
          return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
        }
        if (!info.isDirectory()) return 'unavailable';
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    }
    return 'unavailable';
  }

  restore(files: readonly FileStamp[]): void {
    this.#files.clear();
    this.#announced.clear();
    for (const file of files) this.#files.set(pathKey(file.path), file);
  }

  snapshot(): FileStamp[] {
    return [...this.#files.values()];
  }

  label(raw: string): string | undefined {
    const path = this.#relative(raw);
    return path ? this.#files.get(pathKey(path))?.path : undefined;
  }

  sample(raw: string): FileStamp | undefined {
    const path = this.#relative(raw);
    if (!path) return;
    const version = this.#version(path);
    if (version !== 'unavailable') return { path, version };
  }

  observe(raw: string): void {
    const sample = this.sample(raw);
    if (sample && sample.version !== 'missing') this.#remember(sample);
  }

  // A read that overlapped a change cannot authorize the bytes that
  // happened to be on disk when the reply arrived.
  changedDuringRead(before: FileStamp | undefined): boolean {
    if (!before || this.#version(before.path) === before.version) return false;
    this.#remember(before);
    return true;
  }

  #remember(stamp: FileStamp): void {
    const key = pathKey(stamp.path);
    this.#announced.delete(key);
    this.#files.delete(key);
    this.#files.set(key, stamp);
    if (this.#files.size > LIMIT) {
      const oldest = this.#files.keys().next().value!;
      this.#files.delete(oldest);
      this.#announced.delete(oldest);
    }
  }

  conflict(raw: string): boolean {
    const path = this.#relative(raw);
    const file = path && this.#files.get(pathKey(path));
    return !!file && this.#version(file.path) !== file.version;
  }

  confirmMissing(raw: string): boolean {
    const path = this.#relative(raw);
    if (!path || !this.#files.has(pathKey(path)) || this.#version(path) !== 'missing') return false;
    this.#files.set(pathKey(path), { path, version: 'missing' });
    this.#announced.delete(pathKey(path));
    return true;
  }

  changes(): string[] {
    const changes: string[] = [];
    for (const [key, file] of this.#files) {
      const version = this.#version(file.path);
      if (version === file.version) {
        this.#announced.delete(key);
      } else if (this.#announced.get(key) !== version) {
        changes.push(describe(file, version));
        this.#announced.set(key, version);
      }
    }
    return changes;
  }

  pending(): string[] {
    return [...this.#announced].map(([key, version]) => describe(this.#files.get(key)!, version));
  }
}

function describe(file: FileStamp, version: string): string {
  const status = version === 'unavailable' ? '不可核对' : version === 'missing' ? '已删除'
    : file.version === 'missing' ? '重新出现' : '状态已变';
  return status + ' ' + file.path;
}
