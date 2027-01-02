import {
  extractImportSpecifiers,
  normalizePrefetchKey,
  renderPrefetchPointer,
  resolvePrefetchCandidates,
} from '../../kernel/prefetch.ts';
import { countLines } from '../../kernel/result-store.ts';
import { isSecretPath } from '../../kernel/security.ts';
import { nextDriverSeq, type DriverJournal } from '../driver/journal.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TaskState, CommandState } from '../driver/state.ts';
import type { CommandRecord, DispatchBatch } from '../driver/types.ts';
import type { FileBindings } from './file-bindings.ts';
import type { ObservationDelivery } from '../turn/observation-delivery.ts';
import { normalizeTaskPath, observationKey, prefetchAbsKey } from '../tool-results.ts';
import { closeSync, openSync, readSync, statSync, realpathSync, type Stats } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

// Speculative reads and write-dependent cache invalidation.

type CachedRead = { path: string; content: string; seenAssembly: boolean; truncated?: boolean; stat: Stats };

function current(entry: CachedRead, path: string): boolean {
  try {
    const now = statSync(path);
    const old = entry.stat;
    return now.isFile() && now.dev === old.dev && now.ino === old.ino &&
      now.size === old.size && now.ctimeMs === old.ctimeMs && now.mtimeMs === old.mtimeMs;
  } catch { return false; }
}

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
  readonly dispatch: CommandState;
  readonly bindings: FileBindings;
  readonly delivery: ObservationDelivery;
}

export class ReadPrefetch {
  /** 0.5.4（P7a）：投机预取缓存（内存、会话生命周期；key = 归一相对路径）。
   *  每个条目只给一次消费窗口（两个装配边界之间）：第一次装配标 seenAssembly，
   *  第二次装配仍未被消费 → 静默丢弃 + 台账（零干扰判定：门控不命中零注入零开销）。 */
  readonly #prefetchCache = new Map<string, CachedRead>();
  /** 0.5.4（P7a）：本步被预取命中的读取路径（置信门控命中 → 指针块；装配时消费并清空）。
   *  S2-6/S3-9：窗口消费移到**实际发请求**的装配路径（#consumePrefetchWindow）——
   *  非 normal 档与不发请求的收束装配不再白烧窗口；跨回合结束仍留存的缓存**条目**
   *  记 dropped reason=ended 清空，deferred 的 hits 留到下一次 normal 发送装配注入。 */
  #prefetchHits: string[] = [];
  /** S2-2：本任务内已成功写入（tf-write/tf-edit/tf-append/tf-revert 成功落定）的路径
   *  （S3-G：归一绝对路径集合，win32 case 归一）——#consumePrefetch 的兜底闸：命中缓存
   *  但本任务内该路径已有写记录 → 跳过预取照常执行（写序不破，不变量 2 的第二道防线）。 */
  readonly #prefetchWritten = new Set<string>();

  readonly #deps: Dependencies;

  beginTask(): void {
    if (this.#prefetchHits.length) {
      this.#deps.journal.write('plugin:tf-agent/prefetch', {
        event: 'dropped',
        reason: 'task-boundary',
        hits: this.#prefetchHits,
      });
    }
    this.#prefetchHits = [];
    this.#prefetchCache.clear();
    this.#prefetchWritten.clear();
  }

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  /**
   * 0.5.4（P7a）：批次读（tf-batch 或带 tf-read 的批次）落定后的投机预取。
   *
   * 置信源：本波成功 tf-read 的命中文件正文；tf-batch 则取**批内成功 tf-read op 的
   * 路径集合**（S2-5 修正：此前取聚合观测的 `src.path` 恒空 → posixDirname('') →
   * 恒零候选，best-effort 是死路径），每个成功 path 独立做一次 best-effort import
   * 提取（仍受 ≤4 文件/批总上限）。提取 import/require 目标
   * （相对路径与 `@/` 别名；裸包名不收），解析成 projectDir 相对候选，存在且非密钥路径
   * 才读（上限 maxFiles ≤4 / 批、单文件 ≤ maxCharsPerFile）。
   *
   * 0.5.4-P8（H1-①）：import 链**多跳**解析——深度 ≤2（a.ts → b.ts → c.ts）：
   * 第一跳候选读到的正文继续提取其 import 目标（第二跳），总候选仍受同一
   * ≤4 文件/批硬上限；队列广度优先（先近后远：全部第一跳候选先于第二跳），
   * 门控、静默失败、台账口径全部不变。写失效（#invalidatePrefetchForWrite /
   * #prefetchWritten）作用于同一 #prefetchCache，对多跳条目同样生效。
   *
   * 投机失败**静默丢弃**（记 `plugin:tf-agent/prefetch` 台账，不进 [tf-stream:error]——
   * 预取不是模型声明的命令，不违反不变量 3 的"失败可见"）。读到的内容进 `#prefetchCache`。
   */
  maybePrefetchBatch(batch: DispatchBatch): void {
    const { env, journal, settings, dispatch } = this.#deps;
    const cfg = settings.values.speculativePrefetch;
    if (!cfg.enabled) return;
    const projectDir = env.workspaceRoot;
    if (projectDir === undefined) return;
    // 多跳硬上限（plan §6.6-H1-①：深度 ≤2）；hop=0 是批次命中的源文件本身。
    const maxHops = 2;
    type FrontierSource = { path: string; content: string; hop: number };
    const queue: FrontierSource[] = [];
    for (const cmdId of batch.cmdIds) {
      const rec = dispatch.commands.get(cmdId);
      if (rec === undefined || rec.status !== 'ok') continue;
      if (rec.cmd.name === 'tf-batch') {
        // S2-5：批内成功 tf-read op 的真实路径集合作候选源（含 forEach 展开的每个文件）
        for (const src of rec.batchReadSources ?? []) queue.push({ ...src, hop: 0 });
        continue;
      }
      if (rec.cmd.name !== 'tf-read') continue;
      const handle = rec.observation?.handle ?? null;
      if (handle === null) continue;
      const content = settings.obs.contentOf(handle);
      if (content === null) continue;
      // S3-6/S2-3（R2）：源路径同样归一到 projectDir 相对根（与 batchReadSources 一致）——
      // sessionCwd ≠ projectDir 时按声明路径直接当 projectDir 相对会错根（候选落空）。
      queue.push({ path: this.prefetchRelPathOf(rec.cmd.attrs['path'] ?? ''), content, hop: 0 });
    }
    let stored = 0;
    const storedPaths: string[] = [];
    const storedHops: number[] = [];
    let attempted = 0;
    const expanded = new Set<string>();
    while (queue.length > 0 && stored < cfg.maxFiles) {
      const src = queue.shift()!;
      if (src.hop >= maxHops) continue; // 第二跳条目不再展开（深度 ≤2 硬上限）
      if (expanded.has(src.path)) continue; // 同一文件不重复展开（环与去重）
      expanded.add(src.path);
      for (const spec of extractImportSpecifiers(src.content)) {
        if (stored >= cfg.maxFiles) break;
        for (const rel of resolvePrefetchCandidates(spec, src.path)) {
          if (stored >= cfg.maxFiles) break;
          const key = normalizePrefetchKey(rel);
          if (key === '' || this.#prefetchCache.has(key) || storedPaths.includes(key) || expanded.has(key)) continue;
          attempted += 1;
          // 密钥路径拒读（与 tf-read 同一套 isSecretPath；预取不豁免安全面——静默跳过并记台账）
          if (settings.source.allowSensitivePaths !== true && isSecretPath(key)) {
            journal.write('plugin:tf-agent/prefetch', {
              event: 'miss',
              path: key,
              reason: 'secret-path',
              batchId: batch.batchId,
            });
            continue;
          }
          try {
            const abs = resolve(projectDir, rel);
            // 工作区边界（硬约束）：解析结果必须仍在 projectDir 内（`../` 逃逸候选直接放弃）
            const relCheck = relative(resolve(projectDir), abs);
            if (relCheck.startsWith('..') || isAbsolute(relCheck)) continue;
            const stat = statSync(abs);
            if (!stat.isFile()) continue;
            // A symlink or junction can point outside the workspace or to a
            // sensitive file even when the import path looks innocuous.
            if (relative(realpathSync.native(projectDir), realpathSync.native(abs)) !== relCheck) continue;
            // S3-3（R2）：有界读——只读 maxCharsPerFile 的字节上界（UTF-8 每字符 ≤4 字节
            // + 少量余量），超大文件不再 readFileSync 全量进内存；超界内容按截断处理。
            // ≤maxCharsPerFile 的文件整个落在读界内，逐字节不变。读失败照旧静默 miss。
            const byteLimit = (cfg.maxCharsPerFile + 64) * 4;
            const fileHandle = openSync(abs, 'r');
            let text: string;
            try {
              const buf = Buffer.alloc(byteLimit);
              const bytesRead = readSync(fileHandle, buf, 0, byteLimit, 0);
              text = buf.subarray(0, bytesRead).toString('utf8');
            } finally {
              closeSync(fileHandle);
            }
            // 0.6.1 审计 P3：截断快照可以继续省 token（行为保持），但消费时不得按
            // "已读全文"登记 revision——否则 tf-edit 守卫会放行基于半截内容的修改。
            // 条目带 truncated 标记，命中路径按实际覆盖的行段登记读范围。
            const truncated = stat.size > byteLimit || text.length > cfg.maxCharsPerFile;
            if (text.length > cfg.maxCharsPerFile) text = text.slice(0, cfg.maxCharsPerFile);
            this.#prefetchCache.set(key, { path: key, content: text, seenAssembly: false, truncated, stat });
            storedPaths.push(key);
            storedHops.push(src.hop + 1);
            stored += 1;
            // 多跳：新读到的正文入队（其 import 目标成为下一跳候选；受同一总上限约束）
            queue.push({ path: key, content: text, hop: src.hop + 1 });
          } catch {
            // 解析不到/读不到就放弃（plan §3-P7a：不强求）；候选继续
            continue;
          }
        }
      }
    }
    if (stored > 0 || attempted > 0) {
      journal.write('plugin:tf-agent/prefetch', {
        event: 'batch',
        batchId: batch.batchId,
        turn: batch.turn,
        step: batch.step,
        stored,
        paths: storedPaths,
        capFiles: cfg.maxFiles,
        capCharsPerFile: cfg.maxCharsPerFile,
        // H1-①：逐路径跳深（1=第一跳 / 2=第二跳；台账口径只增不改，旧行为缺省即全 1）
        ...(storedHops.length > 0 ? { hops: storedHops } : {}),
      });
    }
  }

  /**
   * 0.5.4（P7a）：置信门控命中消费——模型声明的 tf-read 命中投机缓存时，结果直接取自
   * 预取内容（**不走宿主工具执行**，省一次 executeTools），观测/句柄/文件绑定/revision
   * 事实全部按正常 tf-read 同口径登记（注入面零特判）。命中记 `plugin:tf-agent/prefetch
   * event=hit` 并入 `#prefetchHits`（下一请求装配时出指针块）。未命中返回 false（照常执行）。
   *
   * S2-B（R3）：命中判定与 #invalidatePrefetchForWrite 同款——两侧 resolve 成绝对路径后
   * 比较（声明路径按**工具解析根** `#sessionCwd ?? projectDir` resolve；缓存键按
   * projectDir 根 resolve）。此前只 normalizePrefetchKey(声明路径) 字符串比较、未对齐根：
   * sessionCwd ≠ projectDir 时声明 `path="a.ts"`（语义 sessionCwd/a.ts）会假命中缓存键
   * `'a.ts'`（= projectDir/a.ts），把错文件当 tf-read 结果注入（R2 修了写侧失效，消费侧漏了）。
   * S3-G（R3）：win32 两侧统一 case 归一（NTFS 不区分大小写），posix 保持敏感。
   */
  consumePrefetch(rec: CommandRecord): boolean {
    const { env, journal, settings, bindings, delivery } = this.#deps;
    const raw = rec.cmd.attrs['path'] ?? '';
    if (raw === '') return false;
    // S2-3：范围读（offset/limit）不走预取——缓存条目是**全文**快照，行段语义必须
    // 真实执行（声明形状 > 投机快照；否则行段结果会被全文冒充）。
    if (rec.cmd.attrs['offset'] !== undefined || rec.cmd.attrs['limit'] !== undefined) return false;
    const projectDir = env.workspaceRoot;
    if (projectDir === undefined) return false;
    const toolBase = env.sessionCwd ?? projectDir;
    let declaredAbs: string;
    try {
      declaredAbs = resolve(toolBase, raw);
    } catch {
      return false;
    }
    const declaredKey = prefetchAbsKey(declaredAbs);
    let matchedKey: string | undefined;
    let matched: CachedRead | undefined;
    for (const [key, entry] of this.#prefetchCache) {
      let entryAbs: string;
      try {
        entryAbs = resolve(projectDir, entry.path);
      } catch {
        continue;
      }
      if (prefetchAbsKey(entryAbs) !== declaredKey) continue;
      matchedKey = key;
      matched = entry;
      break;
    }
    if (matched === undefined || matchedKey === undefined) return false;
    // S2-2 兜底闸（不变量 2）：本任务内该路径已有成功写记录 → 缓存条目必然过期，
    // 删除并照常执行（写序不破；主闸是写成功落定处的 #invalidatePrefetchForWrite）。
    if (this.#prefetchWritten.has(declaredKey) || !current(matched, declaredAbs)) {
      this.#prefetchCache.delete(matchedKey);
      return false;
    }
    this.#prefetchCache.delete(matchedKey);
    this.#prefetchHits.push(matched.path);
    const entry = matched;
    const observation = settings.obs.observe({
      tool: 'tf-read',
      ok: true,
      key: observationKey(rec.cmd),
      content: entry.content,
      callId: rec.cmd.id,
    });
    rec.observation = observation;
    if (observation.handle !== null) bindings.registerFileBinding(rec.cmd, observation.handle);
    env.ports.continuity?.files.observe(rec.cmd.attrs.path ?? '');
    // revision 事实镜像（与正常 tf-read 同口径——后续 tf-edit/append 的守卫语义不因预取而缺位）
    if (env.ports.revisionFacts !== undefined) {
      const readPath = rec.cmd.attrs['path'] ?? '';
      const rev = env.ports.revisionFacts.revision(readPath);
      if (rev !== null) {
        const off = rec.cmd.attrs['offset'];
        const lim = rec.cmd.attrs['limit'];
        const hasRange = off !== undefined || lim !== undefined;
        const start = off !== undefined && /^\d+$/.test(off) ? Number(off) : 1;
        const end = lim !== undefined && /^\d+$/.test(lim) ? start + Number(lim) : Number.MAX_SAFE_INTEGER;
        // 预取快照被 maxCharsPerFile 截断时，只按实际覆盖的行段登记读范围——
        // 不能让截断正文冒充全文读授权（后续 tf-edit 会写到未读区域）。
        if (entry.truncated === true) {
          env.revisionGuard.observeRead(readPath, rev, { start: 1, end: Math.max(1, countLines(entry.content)) });
        } else {
          env.revisionGuard.observeRead(readPath, rev, hasRange ? { start, end } : undefined);
        }
      }
    }
    rec.status = 'ok';
    rec.handle = observation.handle ?? undefined;
    rec.detail = `prefetch ${entry.content.length} chars（投机预取命中，未执行宿主工具）`;
    // 预取命中与宿主 tf-read 共用效果记录。
    delivery.recordEffect(rec.cmd, rec, entry.content);
    journal.record({
      seq: nextDriverSeq(),
      kind: 'observation',
      handle: observation.handle,
      key: observationKey(rec.cmd),
      infoGain: observation.info_gain,
      reason: observation.reason,
    });
    journal.record({
      seq: nextDriverSeq(),
      kind: 'command',
      id: rec.cmd.id,
      name: rec.cmd.name,
      status: 'ok',
      handle: observation.handle ?? undefined,
      detail: rec.detail,
    });
    journal.write('plugin:tf-agent/command', {
      cmdId: rec.cmd.id,
      name: rec.cmd.name,
      status: 'ok',
      handle: observation.handle ?? undefined,
      prefetch: true,
    });
    journal.write('plugin:tf-agent/prefetch', {
      event: 'hit',
      cmdId: rec.cmd.id,
      path: entry.path,
      chars: entry.content.length,
    });
    return true;
  }

  /**
   * S3-6/S2-3（R2）：把一个工具声明的路径（按**工具解析根** = `#sessionCwd ?? projectDir`
   * 解析，与 loop.ts 批次 baseDir / bash cwd 口径一致）归一到 **projectDir 相对** posix 路径。
   * 预取候选解析（resolvePrefetchCandidates）与缓存键统一以 projectDir 为根；解析越界
   * （逃出 projectDir）或无 projectDir 时原样返回（best-effort：预取面的工作区边界闸会放弃）。
   * sessionCwd === projectDir（常见装配）时为恒等变换，零行为差。
   */
  prefetchRelPathOf(rawPath: string): string {
    const { env } = this.#deps;
    const projectDir = env.workspaceRoot;
    if (projectDir === undefined || rawPath === '') return rawPath;
    try {
      const toolRoot = env.sessionCwd ?? projectDir;
      const abs = resolve(toolRoot, rawPath);
      const rel = relative(resolve(projectDir), abs);
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return rawPath;
      return rel;
    } catch {
      return rawPath;
    }
  }

  /**
   * S2-2/S2-3（不变量 2）：写族命令成功落定 → 预取缓存中"解析后同路径"的条目立即失效。
   * 缓存条目是落定时刻的正文快照；写之后它的内容不再是文件事实，继续被置信门控命中
   * 会让"后声明的读"读到旧文（写序被预取破坏）。两侧各自 resolve 成绝对路径后相等才删
   * （大小写/相对/绝对形态等价），并写 `plugin:tf-agent/prefetch event=invalidated
   * reason=written` 台账；同时登记 #prefetchWritten 供 #consumePrefetch 兜底。
   *
   * S2-3（R2）：解析基准修正——写路径按**工具解析根**（`#sessionCwd ?? projectDir`）解析
   * （工具相对路径实际按它解析）；缓存键在存入侧已统一为 projectDir 相对（#prefetchRelPathOf）
   * → 按 projectDir 解析。此前两侧都用 projectDir：sessionCwd ≠ projectDir 时写后预取
   * 漏失效（写序可被预取破坏）。
   * S3-G（R3）：两侧比较前统一 case 归一（win32 lowercase——NTFS 不区分大小写；
   * posix 保持敏感）。#prefetchWritten 键空间同步改为归一绝对路径，与 #consumePrefetch
   * 的兜底闸同基准。
   */
  #invalidatePrefetchForWrite(rawPath: string): void {
    const { env, journal, settings } = this.#deps;
    if (!settings.values.speculativePrefetch.enabled) return;
    if (rawPath === '') return;
    const projectDir = env.workspaceRoot;
    if (projectDir === undefined) return;
    const toolBase = env.sessionCwd ?? projectDir;
    let absTarget: string;
    try {
      absTarget = resolve(toolBase, rawPath);
    } catch {
      return;
    }
    const targetKey = prefetchAbsKey(absTarget);
    this.#prefetchWritten.add(targetKey);
    if (this.#prefetchCache.size === 0) return;
    for (const [key, entry] of this.#prefetchCache) {
      let absEntry: string;
      try {
        absEntry = resolve(projectDir, entry.path);
      } catch {
        continue;
      }
      if (prefetchAbsKey(absEntry) !== targetKey) continue;
      this.#prefetchCache.delete(key);
      journal.write('plugin:tf-agent/prefetch', { event: 'invalidated', reason: 'written', path: key });
    }
  }

  /**
   * P8-r2（S2-6 + S3-5）：插件自身写入成功后的一切"写后失效"统一入口——
   *  ① 预取缓存同路径条目（#invalidatePrefetchForWrite，写序主闸）；
   *  ② #diskShaCache 同路径条目（S3-5：插件写后 mtime 精度不足/同 ms 同 size 双写时，
   *     mtime+size 判定会命中旧哈希——直接删条目，下次数磁盘现算）。
   */
  noteFileMutation(rawPath: string, keepCurrentWrite = true): void {
    const { env, settings, memory, bindings } = this.#deps;
    if (rawPath === '') return;
    this.#invalidatePrefetchForWrite(rawPath);
    try {
      const abs = env.files.resolvePath(rawPath);
      bindings.diskShaCache.delete(abs);
      // v0.6.6 数据新鲜度：该路径的旧句柄全部判 stale（即使绑定被淘汰 / mtime 粒度不足）。
      // keepHandle = 本次写入产生的新句柄（写句柄在写入前已登记绑定）——它的纪元跟到新值。
      const path = normalizeTaskPath(rawPath);
      // A PTC action has no new tf-write handle. Invalidate the prior one.
      if (!keepCurrentWrite) memory.writeHandleByPath.delete(path);
      const keep = keepCurrentWrite ? memory.writeHandleByPath.get(path) : undefined;
      settings.obs.invalidatePath(abs, keep);
    } catch {
      // 路径不可解析 → 缓存键也不存在，无需处理。
    }
  }

  /** P8-r2（S2-6）：tf-call 的写族落定 → 按参数路径失效；路径不可得 → 整表失效（保守）。 */
  noteCallMutation(args: Record<string, unknown> | undefined): void {
    const { settings } = this.#deps;
    const pathKeys = ['path', 'file', 'file_path', 'filepath', 'filename', 'target', 'target_path'];
    let invalidated = 0;
    if (args !== undefined) {
      for (const key of pathKeys) {
        const value = args[key];
        if (typeof value === 'string' && value !== '') {
          this.noteFileMutation(value);
          invalidated += 1;
        }
      }
    }
    if (invalidated > 0) return;
    // 内环/写类工具改的是未知路径 → 预取与 sha 缓存整表失效（宁可重读，不读旧文）。
    // v0.6.6 数据新鲜度：路径不可枚举的写入 → 所有已登记句柄判 stale（保守）。
    // 只在"确实写了文件但拿不到路径"时用；tf-code 不在此列（代码可能只读，若也整表
    // 失效会让后续每个 peek 都要求重读——41-47 冒烟实测会把上下文放大 5 倍）。
    settings.obs.invalidateAllPaths();
    this.clearWriteDependentCaches('unknown-path-write-tool');
  }

  /** P8-r2（S2-6）：写路径不可枚举（tf-code 内环写 / tf-call 无路径参数）→ 整表失效。 */
  clearWriteDependentCaches(reason: string): void {
    const { journal, bindings } = this.#deps;
    const hadPrefetch = this.#prefetchCache.size > 0;
    const hadSha = bindings.diskShaCache.size > 0;
    this.#prefetchCache.clear();
    bindings.diskShaCache.clear();
    if (hadPrefetch || hadSha) {
      journal.write('plugin:tf-agent/cache', { cause: 'write-invalidation', event: 'cleared-all', reason });
    }
  }

  /** 在实际发送下一请求前消费预取窗口。 */
  consumePrefetchWindow(): Array<{ role: 'user'; content: string }> {
    const { journal, settings, delivery } = this.#deps;
    if (!settings.values.speculativePrefetch.enabled) return [];
    const blocks: Array<{ role: 'user'; content: string }> = [];
    const hits = this.#prefetchHits;
    this.#prefetchHits = [];
    if (hits.length > 0) {
      const pointer = renderPrefetchPointer(hits);
      blocks.push({ role: 'user', content: pointer });
      delivery.noteFeedback('handle', pointer);
      journal.write('plugin:tf-agent/prefetch', { event: 'pointer', hits, chars: pointer.length });
    }
    for (const [key, entry] of this.#prefetchCache) {
      if (!entry.seenAssembly) {
        entry.seenAssembly = true;
        continue;
      }
      this.#prefetchCache.delete(key);
      journal.write('plugin:tf-agent/prefetch', {
        event: 'drop',
        path: key,
        reason: 'gating-miss（模型未声明读取，零干扰丢弃）',
      });
    }
    return blocks;
  }

  /**
   * S2-6：回合收尾（final/awaiting/blocked/error——所有 break 收束分支的汇合点）：
   * 仍留存的预取缓存**条目**写台账 `event=dropped reason=ended` 后清空——条目不再跨
   * 回合滞留（一次消费窗口以回合为最长期限）。deferred 的 **hits** 不在此清空（S2-6：
   * 留到下一次 normal 发送装配注入指针块——同一任务内档位单调不回落，下一 normal
   * 装配在收束后的后续发送点出现）；它们在指针注入时消费。
   */
  dropPrefetchAtTurnEnd(): void {
    const { journal, settings } = this.#deps;
    if (!settings.values.speculativePrefetch.enabled) return;
    for (const [key] of this.#prefetchCache) {
      journal.write('plugin:tf-agent/prefetch', { event: 'dropped', reason: 'ended', path: key });
    }
    this.#prefetchCache.clear();
  }
}
