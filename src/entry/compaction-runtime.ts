// entry/compaction-runtime.ts —— v0.6.6+ 上下文治理的运行时半边（IO / 记账 / 归档）
//
// 与 kernel/compaction-governance.ts 分工：
//   · kernel：纯判定（水位、地板、掩码、切点、净收益、检查点 schema）；
//   · entry（本模块）：配置归一、WAL 归档、断点检查点落盘、运行时指标累计。
//
// fail-open（roadmap §2.5）：归档/检查点写失败 → 返回 ok:false，调用方保留原历史、
// 不做本次压缩；绝不"压了但没备份"。

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
  CompactionLedger,
  RereadTracker,
  advanceCheckpoint,
  decodeCompactionCheckpoint,
  encodeCompactionCheckpoint,
  parseObservationHead,
  resolveEffectiveWindow,
  type CompactionCheckpointRecord,
  type CompactionEvent,
  type CompactionLedgerSummary,
  type ContextWaterStats,
  type RereadSnapshot,
  type WindowResolution,
  summarizeContextWater,
} from '../kernel/compaction-governance.ts';
import { summarizeCompactItems, type CompactItem, type CompactOptions } from '../kernel/compaction.ts';
import type { HistoryDoc } from '../kernel/history-index.ts';

export interface CompactionGovernanceOptions {
  /** 总开关（默认 true；false = v0.6.5 行为，回退点）。 */
  enabled: boolean;
  /** P0-4 Stage-1 掩码（默认 true）。 */
  stage1Mask: boolean;
  /** P0-3 大观测退役阈值（tokens；默认 4096；0 = 不退役）。 */
  retireTokens: number;
  /** P0-3 大观测存活多少块后必须退役（默认 8）。 */
  retireAfterBlocks: number;
  /** P0-4 掩码最小 token（默认 2048）。 */
  maskMinTokens: number;
  /** P0-2 地板下限（tokens；默认 8192）。 */
  floorMinTokens: number;
  /** P0-2 地板上限（tokens；默认 32768）。 */
  floorMaxTokens: number;
  /** P1-2 净收益门槛（默认 true）。 */
  netBenefitGate: boolean;
  /** P1-1 切点策略（默认 auto）。 */
  cutStrategy: 'auto' | 'head-drop' | 'tail-retire';
  /** P0-5 要求保留审计（默认 true）。 */
  requirementAudit: boolean;
  /** P0-7 WAL 归档（默认 true）。 */
  wal: boolean;
  /** 归档目录（projectDir 内相对路径；默认 .dsh-stream-agent/compaction）。 */
  archiveDir: string;
  /** P1-3 历史索引（默认 true）。 */
  history: boolean;
  /** P1-6 预热（默认 false；≥90% 水位时预生成摘要缓存）。 */
  prewarm: boolean;
  /** P2-1 语义检查点（默认 false；仅显式开启且注入端口时调用模型）。 */
  semanticCheckpoint: boolean;
  /** P2-2 语义层字符上限（默认 4000 ≈ 1k token）。 */
  maxSemanticChars: number;
  /** P2-3 断点续压（默认 true；长摘要分页 + 检查点）。 */
  resumable: boolean;
  /** P2-4 思考隔离（默认 true：摘要不读 reasoning）。 */
  reasoningIsolation: boolean;
  /** P2-5 外部压缩接管信号。 */
  owner: { hostBasic: boolean; weave: boolean; other: string | null };
  /** P0-6 模型未命中时的回退窗口（0 = 不推断）。 */
  windowFallback: number;
  /** P0-6 模型窗口覆盖表。 */
  modelWindows: Record<string, number> | undefined;
  /** 长压缩分页大小（条目；默认 200）。 */
  archivePageSize: number;
}

export const GOVERNANCE_DEFAULTS: Readonly<CompactionGovernanceOptions> = Object.freeze({
  enabled: true,
  stage1Mask: true,
  retireTokens: 4_096,
  retireAfterBlocks: 8,
  maskMinTokens: 2_048,
  floorMinTokens: 8_192,
  floorMaxTokens: 32_768,
  netBenefitGate: true,
  cutStrategy: 'auto',
  requirementAudit: true,
  wal: true,
  archiveDir: '.dsh-stream-agent/compaction',
  history: true,
  prewarm: false,
  semanticCheckpoint: false,
  maxSemanticChars: 4_000,
  resumable: true,
  reasoningIsolation: true,
  owner: { hostBasic: false, weave: false, other: null },
  windowFallback: 0,
  modelWindows: undefined,
  archivePageSize: 200,
});

export interface NormalizedGovernance {
  options: CompactionGovernanceOptions;
  warnings: string[];
}

function boolOr(raw: unknown, fallback: boolean): boolean {
  return typeof raw === 'boolean' ? raw : fallback;
}

/** 配置归一：非法值回默认 + 告警（不抛错、不静默）。 */
export function normalizeGovernanceOptions(raw: unknown, projectDir = process.cwd()): NormalizedGovernance {
  const warnings: string[] = [];
  const out: CompactionGovernanceOptions = {
    ...GOVERNANCE_DEFAULTS,
    owner: { ...GOVERNANCE_DEFAULTS.owner },
  };
  if (raw === undefined) return { options: out, warnings };
  if (raw === false) {
    out.enabled = false;
    return { options: out, warnings };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(`compactionGovernance 必须是对象或 false，实际 ${String(raw)}；已按默认值处理`);
    return { options: out, warnings };
  }
  const src = raw as Record<string, unknown>;
  const setBool = (key: keyof CompactionGovernanceOptions, value: unknown): void => {
    if (value === undefined) return;
    if (typeof value !== 'boolean') {
      warnings.push(`compactionGovernance.${String(key)} 必须是布尔值，实际 ${String(value)}；已按默认处理`);
      return;
    }
    (out as unknown as Record<string, unknown>)[key] = value;
  };
  const setInt = (key: keyof CompactionGovernanceOptions, value: unknown, min: number): void => {
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < min) {
      warnings.push(`compactionGovernance.${String(key)} 必须是 ≥${min} 的整数，实际 ${String(value)}；已按默认处理`);
      return;
    }
    (out as unknown as Record<string, unknown>)[key] = value;
  };
  setBool('enabled', src['enabled']);
  setBool('stage1Mask', src['stage1Mask']);
  setBool('netBenefitGate', src['netBenefitGate']);
  setBool('requirementAudit', src['requirementAudit']);
  setBool('wal', src['wal']);
  setBool('history', src['history']);
  setBool('prewarm', src['prewarm']);
  setBool('resumable', src['resumable']);
  setBool('reasoningIsolation', src['reasoningIsolation']);
  setBool('semanticCheckpoint', src['semanticCheckpoint']);
  setInt('retireTokens', src['retireTokens'], 0);
  setInt('retireAfterBlocks', src['retireAfterBlocks'], 1);
  setInt('maskMinTokens', src['maskMinTokens'], 0);
  setInt('floorMinTokens', src['floorMinTokens'], 0);
  setInt('floorMaxTokens', src['floorMaxTokens'], 0);
  setInt('maxSemanticChars', src['maxSemanticChars'], 0);
  setInt('windowFallback', src['windowFallback'], 0);
  setInt('archivePageSize', src['archivePageSize'], 1);
  if (out.floorMaxTokens < out.floorMinTokens) {
    warnings.push(`compactionGovernance.floorMaxTokens (${out.floorMaxTokens}) 小于 floorMinTokens (${out.floorMinTokens})；已交换`);
    const t = out.floorMaxTokens;
    out.floorMaxTokens = out.floorMinTokens;
    out.floorMinTokens = t;
  }
  if (src['cutStrategy'] !== undefined) {
    if (src['cutStrategy'] === 'auto' || src['cutStrategy'] === 'head-drop' || src['cutStrategy'] === 'tail-retire') {
      out.cutStrategy = src['cutStrategy'];
    } else {
      warnings.push(`compactionGovernance.cutStrategy 必须是 auto|head-drop|tail-retire，实际 ${String(src['cutStrategy'])}；已按 auto 处理`);
    }
  }
  if (src['archiveDir'] !== undefined) {
    const dir = typeof src['archiveDir'] === 'string' ? src['archiveDir'].trim().replace(/\\/g, '/').replace(/\/+$/, '') : '';
    if (dir === '' || isAbsolute(dir) || dir.split('/').includes('..')) {
      warnings.push(`compactionGovernance.archiveDir 必须是 projectDir 内的相对路径，实际 ${String(src['archiveDir'])}；已按默认 "${GOVERNANCE_DEFAULTS.archiveDir}" 处理`);
    } else {
      out.archiveDir = dir;
    }
  }
  if (src['owner'] !== undefined && src['owner'] !== null) {
    if (typeof src['owner'] !== 'object' || Array.isArray(src['owner'])) {
      warnings.push('compactionGovernance.owner 必须是对象；已按默认处理');
    } else {
      const owner = src['owner'] as Record<string, unknown>;
      out.owner = {
        hostBasic: boolOr(owner['hostBasic'], false),
        weave: boolOr(owner['weave'], false),
        other: typeof owner['other'] === 'string' && owner['other'] !== '' ? owner['other'] : null,
      };
    }
  }
  if (src['modelWindows'] !== undefined && src['modelWindows'] !== null) {
    if (typeof src['modelWindows'] !== 'object' || Array.isArray(src['modelWindows'])) {
      warnings.push('compactionGovernance.modelWindows 必须是 {name: tokens} 对象；已忽略');
    } else {
      const windows: Record<string, number> = {};
      for (const [key, value] of Object.entries(src['modelWindows'] as Record<string, unknown>)) {
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) windows[key] = Math.floor(value);
        else warnings.push(`compactionGovernance.modelWindows["${key}"] 必须是正数；已忽略`);
      }
      if (Object.keys(windows).length > 0) out.modelWindows = windows;
    }
  }
  // projectDir 只用于将来扩展（当前归档路径已限定为相对路径，防越界）。
  void projectDir;
  return { options: out, warnings };
}

// ---------------------------------------------------------------------------
// 运行时指标（P0-1 / P1-4 / P1-5）
// ---------------------------------------------------------------------------

export interface GovernanceMetrics {
  water: ContextWaterStats;
  window: WindowResolution;
  ledger: CompactionLedgerSummary;
  reread: RereadSnapshot;
  /** 最近一次压缩后的地板（tokens；无压缩 = 0）。 */
  floorTokens: number;
  /** P1-6 预热命中/次数。 */
  prewarm: { hits: number; generated: number };
}

/**
 * 逐驱动器的治理状态：水位样本、地板样本、重读跟踪、压缩账本、预热缓存。
 * 只做累计与快照，不参与判定（判定全部在 kernel 纯函数里）。
 */
export class GovernanceState {
  private readonly samples: number[] = [];
  private readonly floorSamples: number[] = [];
  private readonly reread = new RereadTracker();
  private readonly ledger = new CompactionLedger();
  private prewarmCache: { items: readonly CompactItem[]; lines: readonly string[] } | null = null;
  private prewarmHits = 0;
  private prewarmGenerated = 0;
  private lastFloor = 0;
  private readonly maxSamples: number;

  constructor(maxSamples = 4_096) {
    this.maxSamples = Math.max(64, maxSamples);
  }

  recordRequest(promptTokens: number | null): void {
    if (promptTokens === null || !Number.isFinite(promptTokens) || promptTokens < 0) return;
    this.samples.push(promptTokens);
    if (this.samples.length > this.maxSamples) this.samples.splice(0, this.samples.length - this.maxSamples);
  }

  recordCompaction(event: CompactionEvent): void {
    this.prewarmCache = null;
    this.ledger.record(event);
    if (event.estimatedAfter >= 0) {
      this.lastFloor = event.floorTokens;
      this.floorSamples.push(event.floorTokens);
      if (this.floorSamples.length > this.maxSamples) this.floorSamples.splice(0, this.floorSamples.length - this.maxSamples);
    }
  }

  /** 记录一次取回（tf-read/tf-peek）；返回是否重复。 */
  recordRetrieval(key: string): boolean {
    return this.reread.record(key);
  }

  prewarm(items: readonly CompactItem[], options: CompactOptions): void {
    if (this.prewarmCache !== null || items.length === 0) return;
    this.prewarmCache = { items, lines: summarizeCompactItems(items, options) };
    this.prewarmGenerated += 1;
  }

  summaryLines(items: readonly CompactItem[], options: CompactOptions): string[] | undefined {
    if (this.prewarmCache === null) return undefined;
    const warmed = this.prewarmCache;
    let matched = 0;
    while (matched < items.length && matched < warmed.items.length) {
      const current = items[matched]!;
      const previous = warmed.items[matched]!;
      if (current.role !== previous.role || current.content !== previous.content) break;
      matched += 1;
    }
    if (matched === 0) return undefined;
    this.prewarmHits += 1;
    return [...warmed.lines.slice(0, matched), ...summarizeCompactItems(items.slice(matched), options)];
  }

  snapshot(window: WindowResolution): GovernanceMetrics {
    return {
      water: summarizeContextWater(this.samples, this.floorSamples),
      window,
      ledger: this.ledger.summary(),
      reread: this.reread.snapshot(),
      floorTokens: this.lastFloor,
      prewarm: { hits: this.prewarmHits, generated: this.prewarmGenerated },
    };
  }

  /** P0-1：不依赖窗口的纯水位快照（台账节流写用）。 */
  waterSnapshot(): ContextWaterStats {
    return summarizeContextWater(this.samples, this.floorSamples);
  }
}

/** P0-6：运行时窗口解析（provider/model → 有效窗口；阈值不得高于窗口）。 */
export function resolveRuntimeWindow(input: {
  model: string;
  configuredMaxInput: number;
  highWater: number;
  governance: CompactionGovernanceOptions;
}): WindowResolution {
  return resolveEffectiveWindow({
    model: input.model,
    configuredMaxInput: input.configuredMaxInput,
    highWater: input.highWater,
    fallbackWindow: input.governance.windowFallback,
    ...(input.governance.modelWindows === undefined ? {} : { windows: input.governance.modelWindows }),
  });
}

// ---------------------------------------------------------------------------
// P0-7 / P2-3 WAL 归档 + 断点检查点
// ---------------------------------------------------------------------------

export interface ArchiveEntryInput {
  role: string;
  content: string;
}

export interface ArchiveResult {
  ok: boolean;
  /** 归档文件（相对 projectDir 的路径；fail-open 时为空）。 */
  path: string;
  /** 断点检查点文件（相对 projectDir）。 */
  checkpointPath: string;
  bytes: number;
  /** 条目内容 sha256（与原文一一对应）。 */
  hashes: string[];
  error?: string;
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function safeArchiveDir(projectDir: string, dir: string): string {
  const root = resolve(projectDir);
  const abs = resolve(root, dir);
  const rel = relative(root, abs);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`归档目录越界：${dir}`);
  }
  let existing = abs;
  while (existing !== root && !existsSync(existing)) existing = dirname(existing);
  const physical = relative(realpathSync(root), realpathSync(existing));
  if (physical === '..' || physical.startsWith(`..${sep}`) || isAbsolute(physical)) {
    throw new Error(`归档目录的实际位置越界：${dir}`);
  }
  return abs;
}

function atomicWrite(path: string, writer: (fd: number) => void): void {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writer(fd);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    try {
      renameSync(tmp, path);
    } catch (error) {
      if (process.platform !== 'win32' || existsSync(path)) throw error;
      // Some Windows volumes reject rename even for a fresh destination. A same-volume
      // hard link publishes the already flushed file without exposing a partial write.
      linkSync(tmp, path);
    }
  } finally {
    try { unlinkSync(tmp); } catch { /* No temporary file to clean up. */ }
  }
}

function writeAll(fd: number, body: string): number {
  const data = Buffer.from(body, 'utf8');
  let written = 0;
  while (written < data.length) {
    const count = writeSync(fd, data, written, data.length - written);
    if (count === 0) throw new Error('归档写入未取得进展');
    written += count;
  }
  return written;
}

/**
 * P0-7：压缩前把被丢块原文写入本地归档（JSONL，逐条 sha256），并写断点检查点。
 * 原子提交：先写 .tmp 再 rename；任何失败 → ok:false（调用方保留原历史、不压缩）。
 */
export function archiveCompactionBlocks(input: {
  projectDir: string;
  dir: string;
  sessionId?: string;
  turn: number;
  entries: readonly ArchiveEntryInput[];
  summaryHash: string;
  pageSize?: number;
  resumable?: boolean;
  /** 文件名标签（同一回合多次归档时区分，如 retire）。 */
  label?: string;
}): ArchiveResult {
  const relDir = input.dir.replace(/\\/g, '/').replace(/\/+$/, '');
  const suffix = input.label === undefined || input.label === '' ? '' : `-${safeName(input.label)}`;
  const namespace = archiveNamespace(input.sessionId);
  const hashes = input.entries.map((entry) => sha256Text(entry.content));
  const fingerprint = input.resumable === true
    ? sha256Text(JSON.stringify([input.summaryHash, input.entries.map((entry, index) => [entry.role, hashes[index]])])).slice(0, 32)
    : randomUUID();
  const stem = `${namespace}-t${input.turn}-${fingerprint}${suffix}`;
  const relPath = `${relDir}/${stem}.jsonl`;
  const relCheckpoint = `${relDir}/${stem}.checkpoint.json`;
  try {
    const absDir = safeArchiveDir(input.projectDir, relDir);
    mkdirSync(absDir, { recursive: true });
    // 归档目录默认不進版本库（与 P5 resultStore 同纪律）。
    const ignore = join(absDir, '.gitignore');
    if (!existsSync(ignore)) writeFileSync(ignore, '*\n', 'utf8');
    const pageSize = Math.max(1, Math.floor(input.pageSize ?? 200));
    const now = new Date().toISOString();
    let bytes = 0;
    const absArchive = join(absDir, `${stem}.jsonl`);
    if (input.resumable === true && existsSync(absArchive)) {
      const recovered = recoverArchive(input.projectDir, relPath);
      const intact = !recovered.error && recovered.skipped === 0 && recovered.entries.length === input.entries.length
        && recovered.entries.every((entry, index) => entry.index === index
          && entry.role === input.entries[index]!.role && entry.content === input.entries[index]!.content);
      if (intact) {
        bytes = statSync(absArchive).size;
        const { record } = readCompactionCheckpointFile(input.projectDir, relCheckpoint);
        if (record?.archiveNamespace === namespace && record.archivePath === relPath && record.offset === bytes
          && record.total === input.entries.length && record.processed === record.total && record.summaryHash === input.summaryHash) {
          return { ok: true, path: relPath, checkpointPath: relCheckpoint, bytes, hashes };
        }
      }
    }
    if (bytes === 0) atomicWrite(absArchive, (fd) => {
      const page: string[] = [];
      let chars = 0;
      for (const [index, entry] of input.entries.entries()) {
        const line = JSON.stringify({
          v: 1,
          turn: input.turn,
          index,
          role: entry.role,
          bytes: Buffer.byteLength(entry.content),
          sha256: hashes[index],
          content: entry.content,
        }) + '\n';
        page.push(line);
        chars += line.length;
        if (page.length >= pageSize || chars >= 256 * 1024) {
          bytes += writeAll(fd, page.join(''));
          page.length = 0;
          chars = 0;
        }
      }
      bytes += writeAll(fd, page.join(''));
    });
    const checkpoint: CompactionCheckpointRecord = {
      version: 1,
      turn: input.turn,
      processed: input.entries.length,
      total: input.entries.length,
      offset: bytes,
      summaryHash: input.summaryHash,
      archivePath: relPath,
      archiveNamespace: namespace,
      updatedAt: now,
    };
    const written = writeCompactionCheckpointFile(input.projectDir, relCheckpoint, checkpoint);
    if (!written.ok) throw new Error(written.error ?? '检查点写入失败');
    return { ok: true, path: relPath, checkpointPath: relCheckpoint, bytes, hashes };
  } catch (error) {
    return {
      ok: false,
      path: '',
      checkpointPath: '',
      bytes: 0,
      hashes: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function safeName(value: string | undefined | null): string {
  const cleaned = String(value ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned === '' ? 'session' : cleaned.slice(0, 80);
}

function archiveNamespace(sessionId: string | undefined): string {
  return `${safeName(sessionId).slice(0, 40)}-${sha256Text(sessionId ?? '').slice(0, 24)}`;
}

function checkpointNameMatches(name: string, sessionId: string, namespace = archiveNamespace(sessionId)): boolean {
  const accepts = (namespace: string): boolean => {
    const prefix = `${namespace}-t`;
    return name.startsWith(prefix) && /^\d+(?:-[\w.-]+)?\.checkpoint\.json$/.test(name.slice(prefix.length));
  };
  if (accepts(namespace)) return true;
  return sessionId !== '' && sessionId === safeName(sessionId) && accepts(sessionId);
}

export function writeCompactionCheckpointFile(
  projectDir: string,
  relPath: string,
  record: CompactionCheckpointRecord,
): { ok: boolean; error?: string } {
  try {
    const abs = safeArchiveDir(projectDir, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    atomicWrite(abs, (fd) => { writeAll(fd, encodeCompactionCheckpoint(record)); });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function readCompactionCheckpointFile(
  projectDir: string,
  relPath: string,
): { record: CompactionCheckpointRecord | null; error?: string } {
  try {
    const abs = safeArchiveDir(projectDir, relPath);
    if (!existsSync(abs)) return { record: null, error: '检查点不存在' };
    return decodeCompactionCheckpoint(readFileSync(abs, 'utf8'));
  } catch (error) {
    return { record: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/** 续压：把一页处理进度推进到检查点（不倒退；重复调用安全）。 */
export function resumeCompaction(
  projectDir: string,
  relPath: string,
  page: { processed: number; offset: number; summaryHash: string },
): { record: CompactionCheckpointRecord | null; error?: string } {
  const current = readCompactionCheckpointFile(projectDir, relPath);
  if (current.record === null) return current;
  const next = advanceCheckpoint(current.record, { ...page, updatedAt: new Date().toISOString() });
  const written = writeCompactionCheckpointFile(projectDir, relPath, next);
  return written.ok ? { record: next } : { record: null, error: written.error };
}

/** 恢复：读回归档条目（hash 校验失败的条目跳过并计数——不把损坏内容当真）。 */
export function recoverArchive(
  projectDir: string,
  relPath: string,
): { entries: Array<{ index: number; role: string; content: string }>; skipped: number; error?: string } {
  try {
    const abs = safeArchiveDir(projectDir, relPath);
    if (!existsSync(abs)) return { entries: [], skipped: 0, error: '归档不存在' };
    const entries: Array<{ index: number; role: string; content: string }> = [];
    let skipped = 0;
    for (const line of readFileSync(abs, 'utf8').split('\n')) {
      if (line.trim() === '') continue;
      try {
        const parsed = JSON.parse(line) as { index?: unknown; role?: unknown; content?: unknown; sha256?: unknown };
        if (typeof parsed.content !== 'string' || typeof parsed.role !== 'string'
          || typeof parsed.index !== 'number' || !Number.isSafeInteger(parsed.index) || parsed.index < 0) {
          skipped += 1;
          continue;
        }
        if (typeof parsed.sha256 !== 'string' || sha256Text(parsed.content) !== parsed.sha256) {
          skipped += 1;
          continue;
        }
        entries.push({ index: parsed.index, role: parsed.role, content: parsed.content });
      } catch {
        skipped += 1;
      }
    }
    return { entries, skipped };
  } catch (error) {
    return { entries: [], skipped: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

export function archiveHistoryDocument(
  content: string, turn: number, archivePath: string, index: number, fallbackHandle?: string | null,
): HistoryDoc | null {
  const parsed = parseObservationHead(content);
  const fileHandle = archivePath === '' ? undefined : `archive:${basename(archivePath, '.jsonl')}:${index}`;
  const handle = parsed?.handle || fileHandle || fallbackHandle;
  if (!handle) return null;
  const family = parsed?.handle.split(':')[1];
  return { handle, tool: family ? `tf-${family}` : 'archive', target: parsed?.key ?? '', text: content, turn };
}

function archiveStamp(file: string): string {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile()) throw new Error('归档不是普通文件');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

type CachedArchive = { version: string; docs: HistoryDoc[]; partial?: boolean };

/** Reconcile the current session on demand. Only previously verified immutable
 * files can be reused. No second, unsanitized on-disk copy of a conversation. */
export class SessionArchiveReader {
  #cache = new Map<string, CachedArchive>();
  #decoded = 0;
  get decodedFiles() { return this.#decoded; }

  read(projectDir: string, dir: string, sessionId: string): HistoryDoc[] {
    const docs = new Map<string, HistoryDoc>();
    const next = new Map<string, CachedArchive>();
    let remaining = 512;
    try {
      for (const checkpoint of completedArchives(projectDir, dir, sessionId)) {
        try {
          const path = resolve(projectDir, checkpoint.archivePath);
          const stamp = archiveStamp(path);
          const version = JSON.stringify([sessionId, checkpoint, stamp]);
          let cached = this.#cache.get(path);
          // A window can end inside an archive. Reuse its prefix until a
          // rotation or overlapping handle makes older rows visible again.
          const needsOlder = cached?.partial &&
            docs.size + cached.docs.filter(doc => !docs.has(doc.handle)).length < 512;
          if (cached?.version !== version || needsOlder) {
            const entries = completedArchiveEntries(projectDir, checkpoint);
            this.#decoded++;
            if (!entries.length || archiveStamp(path) !== stamp) continue;
            const members = new Map<string, HistoryDoc>();
            for (const entry of entries.reverse()) {
              const doc = archiveHistoryDocument(entry.content, checkpoint.turn, checkpoint.archivePath, entry.index);
              if (doc && !members.has(doc.handle)) members.set(doc.handle, doc);
              if (members.size === 512) break;
            }
            cached = { version, docs: [...members.values()] };
          }
          if (remaining > 0) {
            const keep = cached.docs.length <= remaining ? cached
              : { version, docs: cached.docs.slice(0, remaining), partial: true };
            next.set(path, keep);
            remaining -= keep.docs.length;
          }
          for (const doc of cached.docs) {
            if (!docs.has(doc.handle)) docs.set(doc.handle, doc);
            if (docs.size === 512) break;
          }
          if (docs.size === 512) break;
        } catch { /* An archive can disappear while a different process rotates it. */ }
      }
    } catch { /* A missing archive directory is an empty index. */ }
    this.#cache = next;
    return [...docs.values()].reverse();
  }
}

export function recoverSessionHistory(projectDir: string, dir: string, sessionId: string): HistoryDoc[] {
  return new SessionArchiveReader().read(projectDir, dir, sessionId);
}

// Discover a resumable archive without reading the full conversation or building
// the search index. Hash the namespace once even in a shared checkpoint folder.
export function hasSessionArchive(projectDir: string, dir: string, sessionId: string): boolean {
  if (!sessionId) return false;
  try {
    const root = safeArchiveDir(projectDir, dir);
    if (!existsSync(root)) return false;
    const namespace = archiveNamespace(sessionId);
    return readdirSync(root).some(name =>
      name.endsWith('.checkpoint.json') && checkpointNameMatches(name, sessionId, namespace) &&
      (completedArchive(projectDir, dir, sessionId, name)?.total ?? 0) > 0);
  } catch { return false; }
}

function completedArchives(projectDir: string, dir: string, sessionId: string): CompactionCheckpointRecord[] {
  const root = safeArchiveDir(projectDir, dir);
  const namespace = archiveNamespace(sessionId);
  return readdirSync(root).flatMap((name) => {
    if (!name.endsWith('.checkpoint.json') || !checkpointNameMatches(name, sessionId, namespace)) return [];
    const record = completedArchive(projectDir, dir, sessionId, name);
    return record === null ? [] : [record];
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.archivePath.localeCompare(a.archivePath));
}

function completedArchive(projectDir: string, dir: string, sessionId: string, name: string): CompactionCheckpointRecord | null {
  if (!checkpointNameMatches(name, sessionId)) return null;
  try {
    const file = safeArchiveDir(projectDir, join(dir, name));
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 131072) return null;
  } catch { return null; }
  const { record } = readCompactionCheckpointFile(projectDir, join(dir, name));
  if (record === null || record.processed !== record.total) return null;
  if (record.archiveNamespace !== undefined && record.archiveNamespace !== archiveNamespace(sessionId)) return null;
  const expectedPath = resolve(projectDir, dir, name.replace(/\.checkpoint\.json$/, '.jsonl'));
  if (resolve(projectDir, record.archivePath) !== expectedPath) return null;
  try {
    const info = lstatSync(expectedPath);
    if (!info.isFile() || (name.startsWith(`${archiveNamespace(sessionId)}-t`) && info.size !== record.offset)) return null;
  } catch { return null; }
  return record;
}

function completedArchiveEntries(projectDir: string, checkpoint: CompactionCheckpointRecord): ReturnType<typeof recoverArchive>['entries'] {
  const recovered = recoverArchive(projectDir, checkpoint.archivePath);
  const complete = !recovered.error && recovered.skipped === 0 && recovered.entries.length === checkpoint.total
    && recovered.entries.every((entry, index) => entry.index === index);
  return complete ? recovered.entries : [];
}

/** Recover an exact archive handle even after it has left the in-memory search index. */
export function recoverHistoryDocument(projectDir: string, dir: string, sessionId: string, handle: string): HistoryDoc | null {
  const match = /^archive:([A-Za-z0-9._-]+):(\d+)$/.exec(handle);
  if (match !== null) {
    const index = Number(match[2]);
    if (!Number.isSafeInteger(index)) return null;
    const checkpoint = completedArchive(projectDir, dir, sessionId, `${match[1]}.checkpoint.json`);
    if (checkpoint === null) return null;
    const entry = completedArchiveEntries(projectDir, checkpoint)[index];
    return entry === undefined ? null : { handle, text: entry.content, turn: checkpoint.turn, tool: 'archive' };
  }
  if (!handle.startsWith('obs:')) return null;
  try {
    for (const checkpoint of completedArchives(projectDir, dir, sessionId)) {
      const entry = completedArchiveEntries(projectDir, checkpoint)
        .findLast((item) => parseObservationHead(item.content)?.handle === handle);
      if (entry !== undefined) return archiveHistoryDocument(entry.content, checkpoint.turn, checkpoint.archivePath, entry.index);
    }
  } catch { /* Missing or inaccessible archive directory. */ }
  return null;
}
