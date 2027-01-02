// Local file operations share the session root and the same sensitive-path policy.
import { appendFileSync, closeSync, existsSync, lstatSync, realpathSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { MAX_GUARDED_FILE_BYTES } from '../kernel/change-store.ts';
import type { TfCommand } from '../kernel/parser.ts';
import { isSecretPath, secretReadRefusalDetail } from '../kernel/security.ts';
import { globMatch } from '../kernel/tool-batch.ts';
import { selectJsonPath } from './turn-feedback.ts';

export const CONTENT_STATE_MAX_FILE_BYTES = 1024 * 1024;

export class WorkspaceFiles {
  root: string;
  readonly #allowSensitivePaths: boolean;

  readonly #policy?: () => unknown;

  constructor(root: string, allowSensitivePaths: boolean, policy?: () => unknown) {
    this.#policy = policy;
    this.root = root;
    this.#allowSensitivePaths = allowSensitivePaths;
  }


  /**
   * 回执路径解析（与 revisionFacts 同一根：projectDir ?? cwd）。
   * 0.6.0 收口（核验 P2）：resolve 而非 join——`./a`、`b/../c` 等相对段必须归一，
   * 否则同一文件的不同写法会分裂句柄/守卫/回滚的身份，Windows 与 POSIX 行为也不一致。
   */
  resolvePath(raw: string): string {
    return resolve(this.root, raw);
  }

  /** Direct operations have no host executor to enforce path or write policy. */
  localPath(raw: string, write = false): string {
    const rel = relative(this.root, this.resolvePath(raw));
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) || (write && !rel))
      throw new Error('workspace-boundary: 本地操作需要工作区内的具体路径');
    let path = realpathSync.native(this.root);
    for (const part of rel ? rel.split(sep) : []) {
      if (process.platform === 'win32' && /:|[. ]$/.test(part))
        throw new Error('workspace-boundary: 无法确认 Windows 路径');
      path = join(path, part);
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('workspace-boundary: 本地操作不跟随链接');
    }
    if (!this.#allowSensitivePaths && isSecretPath(path)) throw new Error(secretReadRefusalDetail(raw));
    if (write && this.#policy) {
      const policy = this.#policy() as { mode?: string; workspaceRoot?: string; additionalWritableRoots?: string[] } | undefined;
      if (policy?.mode !== 'workspace-write' && policy?.mode !== 'danger-full-access')
        throw new Error('read-only: 宿主未允许本地写入');
      if (policy.mode === 'workspace-write') {
        const roots = [policy.workspaceRoot ?? this.root, ...(policy.additionalWritableRoots ?? [])];
        const allowed = roots.some(root => {
          try {
            const child = relative(realpathSync.native(root), path);
            return !!child && !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep);
          } catch { return false; }
        });
        if (!allowed) throw new Error('workspace-boundary: 目标不在宿主的可写目录内');
      }
    }
    return path;
  }

  /** 0.6.2（第十一轮 B）：目标文件当前字节数；缺失 / 非普通文件 / stat 失败 → null。
   *  空正文覆盖守卫用（fail-open：拿不到事实时不拦写）。 */
  nonEmptyTargetBytes(raw: string): number | null {
    try {
      const abs = this.resolvePath(raw);
      if (!existsSync(abs)) return null;
      const info = statSync(abs);
      return info.isFile() ? info.size : null;
    } catch {
      return null;
    }
  }

  /** 0.6.2（第十二轮）：本任务写过的文件里，末字节不是换行符（`\n`）的文本文件清单。
   *  只读事实，不改任何状态；收尾步的缺尾换行回执用（第十二轮）。
   *  闸与 writtenFileText 同口径：缺失 / 非普通文件 / 空文件 / 超 1MB / 前 4KB 含 NUL
   *  （二进制，末字节无意义）→ 跳过；路径经 resolvePath 归一并对同一文件去重。
   *  任何读取失败一律 fail-open（拿不到事实就不拦收尾）。 */
  writtenFileText(raw: string): string | null {
    if (raw === '') return null;
    try {
      const abs = this.resolvePath(raw);
      const info = statSync(abs);
      if (!info.isFile() || info.size > CONTENT_STATE_MAX_FILE_BYTES) return null;
      const buf = readFileSync(abs);
      if (buf.includes(0)) return null;
      return buf.toString('utf8');
    } catch {
      return null;
    }
  }

  // --------------------------- 0.6.2：驱动器内部文件操作（append / 字符级读 / 原语）

  /** tf-append / tf-edit(mode=append|anchor=eof) 是否走 EOF 追加（有字面 anchor 的仍走宿主 edit）。 */
  isAppendCommand(cmd: TfCommand): boolean {
    if (cmd.name === 'tf-append') {
      const anchor = cmd.attrs['anchor'];
      return anchor === undefined || anchor === '' || /^eof$/i.test(anchor);
    }
    if (cmd.name === 'tf-edit') {
      return cmd.attrs['mode'] === 'append' || /^eof$/i.test(cmd.attrs['anchor'] ?? '');
    }
    return false;
  }

  /**
   * 0.6.2（P0）：tf-append 的 fs 直达实现。v0.6.1 映射宿主 apply_patch，但真实宿主没有
   * 该工具（a1/a2 全部 unknown tool）。这里直接 appendFileSync；失败由调用方回退 read→write
   * （宿主 write 工具，路径/沙箱语义与 tf-write 完全一致）。
   */
  localAppend(cmd: TfCommand): { ok: true; detail: string } | { ok: false; detail: string } {
    const raw = cmd.attrs['path'] ?? '';
    const body = cmd.body ?? '';
    if (raw === '') return { ok: false, detail: 'append-missing-path: tf-append/tf-edit(mode=append) 需要 path 属性' };
    if (body === '') return { ok: false, detail: 'append-empty-body: 追加正文为空（body 必须是要追加的内容）' };
    if (this.#allowSensitivePaths !== true && isSecretPath(raw)) {
      return { ok: false, detail: secretReadRefusalDetail(raw) };
    }
    try {
      const abs = this.localPath(raw, true);
      let prefix = '';
      if (existsSync(abs)) {
        const info = statSync(abs);
        if (!info.isFile()) return { ok: false, detail: `append-not-file: ${raw} 不是普通文件` };
        if (info.size > MAX_GUARDED_FILE_BYTES) {
          return { ok: false, detail: `append-too-large: ${raw} 超过 ${MAX_GUARDED_FILE_BYTES} 字节；请用 tf-bash 追加或分段处理` };
        }
        // 上一行没有换行时补一个换行，避免 CSV/日志行粘连（正文自身以换行开头则不补）。
        if (info.size > 0 && !body.startsWith('\n')) {
          let last = 0;
          const fd = openSync(abs, 'r');
          try {
            const buf = Buffer.alloc(1);
            readSync(fd, buf, 0, 1, info.size - 1);
            last = buf[0] ?? 0;
          } finally {
            closeSync(fd);
          }
          if (last !== 0x0a) prefix = '\n';
        }
      }
      // 单次写入 prefix+body：避免"先补换行、正文写入失败"留下半截状态。
      appendFileSync(abs, prefix + body, 'utf8');
      const after = statSync(abs);
      return { ok: true, detail: `appended ${body.length} chars（${raw}，文件 ${after.size} 字节）` };
    } catch (error) {
      return { ok: false, detail: `append-fs-failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** 追加失败的回退：读取现有内容 + 宿主 write 整体写回（父目录由宿主 write 创建）。 */
  appendViaWrite(cmd: TfCommand): { name: string; arguments: Record<string, unknown> } | { error: string } {
    const raw = cmd.attrs['path'] ?? '';
    const body = cmd.body ?? '';
    if (raw === '' || body === '') return { error: 'append-fallback-invalid: path/body 为空' };
    if (this.#allowSensitivePaths !== true && isSecretPath(raw)) {
      return { error: secretReadRefusalDetail(raw) };
    }
    try {
      const abs = this.localPath(raw, true);
      let existing = '';
      if (existsSync(abs)) {
        const info = statSync(abs);
        if (!info.isFile()) return { error: `append-not-file: ${raw} 不是普通文件` };
        if (info.size > MAX_GUARDED_FILE_BYTES) {
          return { error: `append-too-large: ${raw} 超过 ${MAX_GUARDED_FILE_BYTES} 字节，无法回退 read→write` };
        }
        const buf = readFileSync(abs);
        if (buf.includes(0)) return { error: `append-binary: ${raw} 含 NUL 字节；请用 tf-bash 处理二进制` };
        existing = buf.toString('utf8');
      }
      const sep = existing !== '' && !existing.endsWith('\n') && !body.startsWith('\n') ? '\n' : '';
      return { name: 'write', arguments: { file_path: raw, content: `${existing}${sep}${body}` } };
    } catch (error) {
      return { error: `append-read-failed: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** 宿主 read 的单行截断提示：给出精确的字符偏移续读命令（offset_chars 不是行号）。 */
  readTruncationHint(raw: string): string {
    const escaped = raw.replace(/"/g, '&quot;');
    const generic = `[tf-stream:note] 上面的读取被宿主按行截断（line truncated）。`
      + `字符级续读：<tf-read path="${escaped}" offset_chars="0" limit_chars="4000"/>`
      + `（offset_chars 是字符位置，不是行号；也可用 tf-read select_key="字段" 直接取 JSON 字段）。`;
    if (raw === '') return generic;
    try {
      const text = readFileSync(this.resolvePath(raw), 'utf8');
      const long: Array<{ line: number; offset: number; chars: number }> = [];
      let offset = 0;
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].length > 2000) long.push({ line: i + 1, offset, chars: lines[i].length });
        offset += lines[i].length + 1;
      }
      if (long.length === 0) return generic;
      const commands = long.slice(0, 3)
        .map((l) => `<tf-read path="${escaped}" offset_chars="${l.offset}" limit_chars="2000"/>`)
        .join(' ');
      const linesText = long.slice(0, 3).map((l) => `L${l.line}(${l.chars} 字符)`).join('、');
      return `[tf-stream:note] ${long.length} 行超过宿主单行上限：${linesText}${long.length > 3 ? ' 等' : ''}。`
        + `字符级续读：${commands}（offset_chars 是字符位置，不是行号；也可用 tf-read select_key="字段" 直接取 JSON 字段）。`;
    } catch {
      return generic;
    }
  }

  /** tf-read 的字符级窗口 / JSON 字段投影（CJK 单行 2600 字符不再被宿主按行截到 2000）。 */
  isLocalReadCommand(cmd: TfCommand): boolean {
    return cmd.name === 'tf-read'
      && (cmd.attrs['offset_chars'] !== undefined
        || cmd.attrs['limit_chars'] !== undefined
        || cmd.attrs['select_key'] !== undefined);
  }

  localRead(cmd: TfCommand): { content: string; isError?: boolean } {
    const raw = cmd.attrs['path'] ?? '';
    if (raw === '') return { content: 'read-missing-path: tf-read 需要 path 属性', isError: true };
    if (this.#allowSensitivePaths !== true && isSecretPath(raw)) {
      return { content: secretReadRefusalDetail(raw), isError: true };
    }
    try {
      const abs = this.localPath(raw);
      const info = statSync(abs);
      if (!info.isFile()) return { content: `read-not-file: ${raw} 不是普通文件`, isError: true };
      if (info.size > MAX_GUARDED_FILE_BYTES) {
        return { content: `read-too-large: ${raw} 超过 ${MAX_GUARDED_FILE_BYTES} 字节；先用 tf-grep 定位或 tf-peek 按句柄取回`, isError: true };
      }
      const buf = readFileSync(abs);
      if (buf.includes(0)) return { content: `read-binary: ${raw} 含 NUL 字节；文本命令不读二进制`, isError: true };
      let text = buf.toString('utf8');
      const key = cmd.attrs['select_key'];
      if (key !== undefined && key !== '') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch (error) {
          return { content: `select-key-not-json: ${raw} 不是合法 JSON（${error instanceof Error ? error.message : String(error)}）`, isError: true };
        }
        const picked = selectJsonPath(parsed, key);
        if (picked === undefined) {
          const top = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? Object.keys(parsed as Record<string, unknown>).slice(0, 20).join(', ')
            : '(根不是对象)';
          return { content: `select-key-not-found: "${key}" 不存在；顶层字段：${top}`, isError: true };
        }
        text = typeof picked === 'string' ? picked : JSON.stringify(picked, null, 2);
      }
      const offRaw = cmd.attrs['offset_chars'] ?? cmd.attrs['offset'] ?? '0';
      const limRaw = cmd.attrs['limit_chars'] ?? cmd.attrs['limit'] ?? '4000';
      if (!/^\d+$/.test(offRaw)) return { content: `invalid-offset-chars:${offRaw}（须为非负整数，单位是字符）`, isError: true };
      if (!/^\d+$/.test(limRaw)) return { content: `invalid-limit-chars:${limRaw}（须为正整数，单位是字符）`, isError: true };
      let offset = Number(offRaw);
      const limit = Math.min(Math.max(1, Number(limRaw)), 20_000);
      if (offset > text.length) {
        return { content: `offset-chars-out-of-range: ${offset} > 内容长度 ${text.length}`, isError: true };
      }
      if (offset > 0 && /[\uDC00-\uDFFF]/.test(text[offset] ?? '')) offset--;
      let end = Math.min(text.length, offset + limit);
      if (/[\uDC00-\uDFFF]/.test(text[end] ?? '')) end++;
      const slice = text.slice(offset, end);
      const keyLabel = key !== undefined && key !== '' ? ` select_key="${key.replace(/"/g, '&quot;')}"` : '';
      const cont = end < text.length
        ? `；续读：<tf-read path="${raw.replace(/"/g, '&quot;')}" offset_chars="${end}" limit_chars="${limit}"${keyLabel}/>\n（offset_chars 是字符位置，不是行号）`
        : '';
      return { content: `[tf-read${keyLabel} chars ${offset}-${end} of ${text.length}]${cont}\n${slice}` };
    } catch (error) {
      return { content: `read-failed: ${error instanceof Error ? error.message : String(error)}`, isError: true };
    }
  }

  /**
   * 0.6.2：文件系统原语（tf-mv/tf-rm/tf-mkdir/tf-stat）。
   * 宿主不保证提供 rename/delete/mkdir/stat 工具（tf-call("delete_file") 实测 unknown-tool）；
   * 这里直接走 node:fs，与 tf-read/tf-write 共用同一个工作区根与密钥闸。
   */
  localFsPrimitive(cmd: TfCommand): { content: string; isError?: boolean } {
    const guard = (raw: string): string | null => {
      if (raw === '') return 'missing-path';
      if (this.#allowSensitivePaths !== true && isSecretPath(raw)) return secretReadRefusalDetail(raw);
      return null;
    };
    try {
      if (cmd.name === 'tf-mkdir') {
        const raw = cmd.attrs['path'] ?? '';
        const denied = guard(raw);
        if (denied !== null) return { content: `tf-mkdir: ${denied}`, isError: true };
        const abs = this.localPath(raw, true);
        const recursive = cmd.attrs['recursive'] !== 'false';
        if (existsSync(abs)) {
          const info = statSync(abs);
          if (info.isDirectory()) return { content: `mkdir-ok: ${raw}（已存在）` };
          return { content: `mkdir-conflict: ${raw} 已存在且不是目录`, isError: true };
        }
        mkdirSync(abs, { recursive });
        return { content: `mkdir-ok: ${raw}${recursive ? '（recursive）' : ''}` };
      }
      if (cmd.name === 'tf-rm') {
        const raw = cmd.attrs['path'] ?? '';
        const denied = guard(raw);
        if (denied !== null) return { content: `tf-rm: ${denied}`, isError: true };
        if (raw === '.' || raw === './' || raw === '/' || /^[A-Za-z]:[\\/]?$/.test(raw)) {
          return { content: `rm-refused: 拒绝删除工作区根/磁盘根（${raw}）——请给出具体路径`, isError: true };
        }
        const abs = this.localPath(raw, true);
        const recursive = cmd.attrs['recursive'] === 'true';
        const force = cmd.attrs['force'] === 'true';
        if (!existsSync(abs)) {
          return force ? { content: `rm-ok: ${raw}（不存在，force）` } : { content: `rm-not-found: ${raw}（不存在；确认后用 force="true"）`, isError: true };
        }
        const info = statSync(abs);
        if (info.isDirectory() && !recursive) {
          return { content: `rm-directory: ${raw} 是目录；删除目录需 recursive="true"`, isError: true };
        }
        rmSync(abs, { recursive, force: false });
        return { content: `rm-ok: ${raw}${info.isDirectory() ? '（recursive）' : ''}` };
      }
      if (cmd.name === 'tf-mv') {
        const from = cmd.attrs['from'] ?? '';
        const to = cmd.attrs['to'] ?? '';
        const deniedFrom = guard(from);
        if (deniedFrom !== null) return { content: `tf-mv from: ${deniedFrom}`, isError: true };
        const deniedTo = guard(to);
        if (deniedTo !== null) return { content: `tf-mv to: ${deniedTo}`, isError: true };
        const fromAbs = this.localPath(from, true);
        const toAbs = this.localPath(to, true);
        if (fromAbs === toAbs) return { content: `mv-noop: from 与 to 相同（${from}）`, isError: true };
        if (!existsSync(fromAbs)) return { content: `mv-not-found: ${from}`, isError: true };
        if (existsSync(toAbs) && cmd.attrs['overwrite'] !== 'true') {
          return { content: `mv-exists: ${to} 已存在；确认覆盖请加 overwrite="true"`, isError: true };
        }
        if (!existsSync(dirname(toAbs))) {
          return { content: `mv-no-parent: ${dirname(toAbs)} 不存在；先 tf-mkdir`, isError: true };
        }
        // Let the filesystem replace a file atomically. A failed rename (for
        // example across devices) must leave the existing target intact.
        renameSync(fromAbs, toAbs);
        return { content: `mv-ok: ${from} → ${to}` };
      }
      // tf-stat
      const raw = cmd.attrs['path'] ?? '';
      const denied = guard(raw);
      if (denied !== null) return { content: `tf-stat: ${denied}`, isError: true };
      const abs = this.localPath(raw);
      if (!existsSync(abs)) {
        return { content: JSON.stringify({ path: raw, exists: false }, null, 2) };
      }
      const info = statSync(abs);
      return {
        content: JSON.stringify({
          path: raw,
          exists: true,
          type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
          size: info.size,
          mtimeMs: info.mtimeMs,
          ctimeMs: info.ctimeMs,
        }, null, 2),
      };
    } catch (error) {
      return { content: `${cmd.name}-failed: ${error instanceof Error ? error.message : String(error)}`, isError: true };
    }
  }

  /**
   * 0.6.2：显式 recursive 的 tf-glob（默认非递归；截断时标注"已显示 X/Y"）。
   * 宿主 glob 的目录语义不一致（task 目录 8 文件非递归、仓库根 2630 条溢出到 tmp 文件），
   * 显式参数让模型自己决定递归深度与上限。
   */
  localGlob(cmd: TfCommand): { content: string; isError?: boolean } {
    const pattern = cmd.attrs['pattern'] ?? '';
    if (pattern === '') return { content: 'glob-missing-pattern: tf-glob 需要 pattern 属性', isError: true };
    const baseRaw = cmd.attrs['path'] ?? '.';
    const recursive = cmd.attrs['recursive'] !== 'false';
    const maxRaw = cmd.attrs['max'] ?? '200';
    if (!/^\d+$/.test(maxRaw)) return { content: `invalid-max:${maxRaw}（tf-glob max 须为正整数）`, isError: true };
    const max = Math.max(1, Math.min(Number(maxRaw), 10_000));
    try {
      const baseAbs = this.localPath(baseRaw);
      if (!existsSync(baseAbs)) return { content: `glob-path-not-found: ${baseRaw}`, isError: true };
      if (!statSync(baseAbs).isDirectory()) return { content: `glob-not-directory: ${baseRaw}`, isError: true };
      const found: string[] = [];
      let total = 0;
      const walk = (abs: string, rel: string, depth: number): void => {
        if (total > 10_000) return;
        let entries: import('node:fs').Dirent[];
        try {
          entries = readdirSync(abs, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
          if (entry.isDirectory()) {
            if (!recursive || depth >= 64) continue;
            if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.dsh-stream') continue;
            walk(join(abs, entry.name), childRel, depth + 1);
            continue;
          }
          if (!entry.isFile() || !globMatch(pattern, childRel)) continue;
          total += 1;
          if (found.length < max) found.push(childRel);
        }
      };
      walk(baseAbs, '', 0);
      const header = `[tf-glob pattern="${pattern}" recursive=${recursive}] 已显示 ${found.length}/${total}`
        + (total > found.length ? `（截断；提高 max=${Math.min(10_000, max * 4)} 可看更多，或收窄 path/pattern）` : '');
      const body = found.length === 0 ? '（无匹配）' : found.join('\n');
      return { content: `${header}\n${body}` };
    } catch (error) {
      return { content: `glob-failed: ${error instanceof Error ? error.message : String(error)}`, isError: true };
    }
  }
}
