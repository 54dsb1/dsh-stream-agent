import { isBindingStale, staleLine, type FileBinding } from '../../kernel/obs.ts';
import { splitEditBody, type TfCommand } from '../../kernel/parser.ts';
import { isSecretPath } from '../../kernel/security.ts';
import type { DriverJournal } from '../driver/journal.ts';
import { EXPECT_SHA_READ_CAP, BINDING_SHA_MAX_BYTES, DISK_SHA_CACHE_MAX } from '../driver/policy.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TurnState, CommandState } from '../driver/state.ts';
import { contentFingerprint } from '../tool-results.ts';
import { CONTENT_STATE_MAX_FILE_BYTES } from '../workspace-files.ts';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

// Associate filesystem evidence with handles and reject stale edit bases.

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly round: TurnState;
  readonly dispatch: CommandState;
}

export class FileBindings {
  /** S3-4（P8-r1）：磁盘 sha16 缓存（abs path + mtime + size → 哈希）。压缩边界的状态块
   *  每路径算一遍全文件 sha 会阻塞事件循环；mtime/size 未变即复用。 */
  diskShaCache = new Map<string, { mtimeMs: number; size: number; sha: string | null }>();

  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  // --------------------------------------------------- 0.6.0 TF-PEEK（PE-1/PE-3）

  // Derive candidate line numbers only from an already observed, exact file snapshot.
  // Never perform an edit, broaden replacement scope, or copy source into the fault log.
  editConflictHint(cmd: TfCommand, count: number): string {
    const { env, settings, round, dispatch } = this.#deps;
    const hint = '请把目标位置独有的上下文同时保留在 OLD 和 NEW 中，只替换目标位置。';
    const old = splitEditBody(cmd.body ?? '')?.old;
    const raw = cmd.attrs['path'];
    if (!raw || !old || count < 2 || count > 64) return hint;
    const path = env.files.resolvePath(raw);
    for (const id of [...round.turnCommandIds].reverse()) {
      const prior = dispatch.commands.get(id);
      if (prior?.status !== 'ok' || !prior.handle || prior.cmd.name !== 'tf-read') continue;
      const binding = settings.obs.fileBindingOf(prior.handle);
      if (!binding || binding.path !== path) continue;
      if (!binding.sha16 || this.staleGuard(prior.handle)) break;
      const text = settings.obs.contentOf(prior.handle);
      if (
        !text ||
        Buffer.byteLength(text) !== binding.size ||
        createHash('sha256').update(text).digest('hex').slice(0, 16) !== binding.sha16
      )
        break;
      const lines: number[] = [];
      let line = 1,
        start = 0;
      while (lines.length <= count) {
        const pos = text.indexOf(old, start);
        if (pos < 0) break;
        for (; start < pos; start++) if (text[start] === '\n') line++;
        lines.push(line);
        const end = pos + old.length;
        for (; start < end; start++) if (text[start] === '\n') line++;
      }
      if (lines.length !== count) break;
      return (
        '最近读取快照中的候选起始行：' + lines.slice(0, 6).join(', ') + (lines.length > 6 ? ' 等' : '') + '。' + hint
      );
    }
    return hint;
  }

  /** PE-3：登记 tf-read 句柄的文件快照。stat 失败（宿主沙箱/虚拟路径）不登记——
   *  peek 端只在有快照时校验（fail-open：不因为拿不到 stat 就拒绝取回）。 */
  registerFileBinding(cmd: TfCommand, handle: string | null): void {
    const { env, journal, settings } = this.#deps;
    if (handle === null) return;
    const raw = cmd.attrs['path'] ?? '';
    if (raw === '') return;
    try {
      const abs = env.files.resolvePath(raw);
      const info = statSync(abs);
      if (!info.isFile()) return;
      // v0.6.6 数据新鲜度：登记时算一次 sha16（≤1MiB；走 #diskShaCache，同文件不重复读）。
      // 拿不到（密钥/超大/IO 失败）就不写——[stale] 行降级为只报 mtime/size，不编造哈希。
      const detailed =
        info.size > 0 && info.size <= BINDING_SHA_MAX_BYTES
          ? this.diskSha16Detailed(abs, BINDING_SHA_MAX_BYTES)
          : { sha: null as string | null };
      settings.obs.registerFileBinding(handle, {
        path: abs,
        mtimeMs: info.mtimeMs,
        size: info.size,
        ...(detailed.sha === null ? {} : { sha16: detailed.sha }),
      });
    } catch (error) {
      journal.warn(`PE-3 文件快照登记失败（${raw}）：peek 不做 stat 校验（fail-open）`, error);
    }
  }

  // ---------------- 0.5.4-P8 批次二（H2-⑥）：内容寻址（expect_sha / tf-verify / 状态块）

  /**
   * 磁盘内容 sha256 前 16 位（相对路径按 #fileRoot 解析；缺失 / 非文件 / 超大 → null，
   * 不编造哈希——与事实读取面同口径）。哈希源复用 node:crypto sha256（不重写第二份哈希）。
   *
   * S3-11（P8-r1）：与 tf-read 同闸——密钥路径**不**算哈希（此前状态块/expect_sha 会对
   * .env 之类的文件照样算摘要并把 sha 露进模型可见块；allowSensitivePaths !== true 时跳过，
   * 记 skipped-secret 台账）。
   * S3-4（P8-r1）：按 path + mtime + size 缓存（#diskShaCache）——压缩边界的 64 行状态块
   * 不再每次同步读满 ≤8MB × 64 个文件。
   */
  diskSha16(rawPath: string): string | null {
    const detailed = this.diskSha16Detailed(rawPath);
    return detailed.sha;
  }

  diskSha16Detailed(
    rawPath: string,
    maxBytes = EXPECT_SHA_READ_CAP,
  ): { sha: string | null; reason?: 'secret' | 'missing' | 'too-large' | 'io-error'; size?: number } {
    const { env, journal, settings } = this.#deps;
    try {
      const abs = env.files.resolvePath(rawPath);
      if (settings.source.allowSensitivePaths !== true && isSecretPath(abs)) {
        // S3-11：密钥路径不计算、不暴露内容指纹（与 tf-read 同一套 isSecretPath）。
        journal.write('plugin:tf-agent/cache', { cause: 'disk-sha', event: 'skipped-secret', path: rawPath });
        return { sha: null, reason: 'secret' };
      }
      const info = statSync(abs);
      if (!info.isFile()) return { sha: null, reason: 'missing' };
      if (info.size > maxBytes) return { sha: null, reason: 'too-large', size: info.size };
      const cached = this.diskShaCache.get(abs);
      if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        return { sha: cached.sha };
      }
      const buf = readFileSync(abs);
      const sha = createHash('sha256').update(buf).digest('hex').slice(0, 16);
      this.diskShaCache.set(abs, { mtimeMs: info.mtimeMs, size: info.size, sha });
      if (this.diskShaCache.size > DISK_SHA_CACHE_MAX) {
        const oldest = this.diskShaCache.keys().next();
        if (!oldest.done) this.diskShaCache.delete(oldest.value);
      }
      return { sha };
    } catch {
      return { sha: null, reason: 'missing' };
    }
  }

  /**
   * expect_sha 的判定源（内容指纹口径，16-hex）：tf-read = 磁盘文件；tf-peek = 句柄原文
   * （obs 存储——与注入面同源，模型声明"我以为的内容"对照的就是它将看到的内容）。
   */
  contentSha16For(cmd: TfCommand): string | null {
    const { settings } = this.#deps;
    if (cmd.name === 'tf-read') return this.diskSha16(cmd.attrs['path'] ?? '');
    const handle = cmd.attrs['handle'] ?? '';
    if (handle === '') return null;
    for (const h of settings.obs.resolveHandleRef(handle)) {
      const content = settings.obs.contentOf(h);
      if (content !== null) return contentFingerprint(content);
    }
    return null;
  }

  /**
   * 0.5.4 调整批次：expect_sha 目标内容的**字节数**（大小门控判据）。
   * tf-read = 磁盘文件 stat 大小；tf-peek = 句柄原文 UTF-8 字节。null = 不可得
   * （缺失 / 非文件 / 超大 / 密钥路径无句柄）——此时维持既有行为（尝试匹配，失配即全文）。
   */
  contentBytesFor(cmd: TfCommand): number | null {
    const { env, settings } = this.#deps;
    if (cmd.name === 'tf-read') {
      const raw = cmd.attrs['path'] ?? '';
      if (raw === '') return null;
      try {
        const abs = env.files.resolvePath(raw);
        if (settings.source.allowSensitivePaths !== true && isSecretPath(abs)) return null;
        const info = statSync(abs);
        if (!info.isFile() || info.size > EXPECT_SHA_READ_CAP) return null;
        return info.size;
      } catch {
        return null;
      }
    }
    const handle = cmd.attrs['handle'] ?? '';
    if (handle === '') return null;
    for (const h of settings.obs.resolveHandleRef(handle)) {
      const content = settings.obs.contentOf(h);
      if (content !== null) return Buffer.byteLength(content, 'utf8');
    }
    return null;
  }

  /**
   * S3-10（P8-r1）：expect_sha 回执路径的**真实句柄**。
   *  - tf-peek：声明的句柄本身就是取回地址（原样回显）；
   *  - tf-read：登记一次 obs 观测（内容来自磁盘、≤1MB、非二进制）→ 取句柄，回执里的
   *    `tf-peek handle="…"` 才有可执行地址。拿不到（过大/二进制/读失败）返回 ''，回执文案
   *    如实说明"未登记句柄"。
   */
  receiptObservationHandle(cmd: TfCommand, expectSha: string): string {
    const { env, settings } = this.#deps;
    if (cmd.name === 'tf-peek') return cmd.attrs['handle'] ?? '';
    const raw = cmd.attrs['path'] ?? '';
    if (raw === '') return '';
    let text: string;
    try {
      const abs = env.files.resolvePath(raw);
      const info = statSync(abs);
      if (!info.isFile() || info.size > CONTENT_STATE_MAX_FILE_BYTES) return '';
      const buf = readFileSync(abs);
      if (buf.includes(0)) return ''; // 二进制：不登记（取回也是乱码，指引无意义）
      text = buf.toString('utf8');
    } catch {
      return '';
    }
    const observation = settings.obs.observe({
      tool: 'tf-read',
      ok: true,
      key: `receipt:${raw}:${expectSha}`,
      content: text,
      callId: cmd.id,
    });
    const handle = observation.handle ?? '';
    if (handle !== '') this.registerFileBinding(cmd, handle);
    return handle;
  }

  /** PE-3：取回前的 stat 校验。返回 null = 未变更（或该句柄无文件绑定）；否则返回
   *  `[stale]` 一行——调用方必须把它当作**取回结果**，不得再返回旧文。
   *
   *  v0.6.6 数据新鲜度：先查写后 tombstone（path 纪元）——插件写过该路径就判 stale，
   *  不依赖 mtime/size 是否变化，也不依赖绑定是否还在 512 条表内；stat 只用于补当前
   *  mtime/size/sha 证据。stat 失败（文件已删）仍按 stale 处理。 */
  staleGuard(handle: string): { binding: FileBinding; line: string } | null {
    const { settings } = this.#deps;
    const binding = settings.obs.fileBindingOf(handle);
    const invalidatedPath = settings.obs.invalidatedPathOf(handle);
    const path = invalidatedPath ?? binding?.path;
    if (path === undefined) return null;
    let stat: { mtimeMs: number; size: number } | null = null;
    try {
      const info = statSync(path);
      if (!info.isFile()) throw new Error('not a file');
      stat = { mtimeMs: info.mtimeMs, size: info.size };
    } catch {
      stat = null;
    }
    const effective: FileBinding = binding ?? {
      path,
      mtimeMs: 0,
      size: 0,
    };
    // 判定只看 tombstone / mtime / size / 缺失——正常取回不读盘算哈希。
    const stale = invalidatedPath !== null || stat === null || isBindingStale(effective, stat);
    if (!stale) return null;
    // 已经 stale 才补当前 sha（≤1MiB；[stale] 行给"登记 sha vs 当前 sha"的证据）。
    let current: { mtimeMs: number; size: number; sha16: string | null } | null = null;
    if (stat !== null) {
      const disk =
        stat.size > 0 && stat.size <= BINDING_SHA_MAX_BYTES
          ? this.diskSha16Detailed(path, BINDING_SHA_MAX_BYTES)
          : { sha: null as string | null };
      current = { ...stat, sha16: disk.sha };
    }
    const reason = invalidatedPath !== null ? 'written' : current === null ? 'missing' : 'stat';
    return { binding: effective, line: staleLine(effective, current, reason) };
  }

  /** PE-3：批量候选的 stale 判定——只要还有未变更的候选就放行（同名文件多句柄场景）；
   *  全部变更/缺失时返回第一条 `[stale]` 文案。
   *  0.6.0 复查修复：返回结构从"是否放行"改为 (fresh, staleLine)——fresh = 通过守卫的
   *  候选（保序）。此前守卫"任一新鲜即放行"，而正文固定取 handleCandidates[0]：多句柄
   *  候选（request:N 段句柄）下第一个候选 stale、第二个新鲜时，守卫放行、返回的却是
   *  第一个候选的旧文且无标注（违反 PE-3"旧文不得冒充当前内容"）。取回点必须从 fresh
   *  取内容——返回的正文一定来自未变更句柄。 */
  filterFreshHandles(handles: readonly string[]): { fresh: string[]; staleLine: string | null } {
    if (handles.length === 0) return { fresh: [], staleLine: null };
    const fresh: string[] = [];
    let staleLine: string | null = null;
    for (const h of handles) {
      const verdict = this.staleGuard(h);
      if (verdict === null) fresh.push(h);
      else if (staleLine === null) staleLine = verdict.line;
    }
    return { fresh, staleLine: fresh.length === 0 ? staleLine : null };
  }
}
