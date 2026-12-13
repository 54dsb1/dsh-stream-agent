// kernel/task-state.ts —— 结构化任务状态块（0.6.2 第二轮归因）
//
// 目标：每次请求都携带「必须保留的事实」，而不是靠模型从长历史里自己回忆：
//   · 用户约束（任务原文里的硬约束句子）；
//   · 待完成验收项（tf-plan 未验证项）；
//   · 文件版本（路径 + 版本/哈希 + 句柄）；
//   · 变更回执（写入/编辑/追加的路径、操作、diffstat、回执 id / 差异句柄）；
//   · 失败证据（未修复的失败命令摘要）。
// 已完成步骤的详细历史留在结果库/句柄里，按需 tf-peek 取回；本块只保留索引事实。
//
// 内核纪律：零 IO、零框架依赖；输出确定性（同输入同字节），有界（maxChars）。
// 与 compaction 的 content-state 块互补：后者是「压缩边界重放」，本块是「每请求状态」。

export interface TaskStateConstraint {
  text: string;
}

export interface TaskStateAccept {
  id: string;
  text: string;
}

export interface TaskStateFile {
  path: string;
  /** 版本标记（可来自句柄 @vN 或写入次数） */
  version?: string;
  /** 内容哈希前缀（sha256/16 或等价短哈希） */
  sha?: string;
  /** 取回句柄（tf-peek 可读原文） */
  handle?: string;
  /** v0.6.6：句柄登记后该路径又被写过（stat/tombstone 判定）——此时 sha 与 handle 不同源，
   *  不得并列展示成"当前内容"；渲染为 `stale=1`，模型应重新 tf-read。 */
  stale?: boolean;
}

export interface TaskStateChange {
  path: string;
  /** write / edit / append / revert */
  op: string;
  /** 变更回执 id（tf-diff change="…" / tf-changes 可读） */
  receipt?: string;
  /** 差异句柄或 diffstat（如 +12/−3） */
  diff?: string;
}

export interface TaskStateFailure {
  cmdId: string;
  tool: string;
  /** 失败摘要（已脱敏、已截断） */
  summary: string;
}

export interface TaskStateInput {
  constraints?: readonly TaskStateConstraint[];
  accepts?: readonly TaskStateAccept[];
  files?: readonly TaskStateFile[];
  changes?: readonly TaskStateChange[];
  failures?: readonly TaskStateFailure[];
  /** 块总字符上限（默认 2400；超出按节从尾部裁剪并标注） */
  maxChars?: number;
}

const DEFAULT_MAX_CHARS = 2400;
const MAX_CONSTRAINTS = 6;
const MAX_ACCEPTS = 8;
const MAX_FILES = 12;
const MAX_CHANGES = 6;
const MAX_FAILURES = 4;

function clip(text: string, limit: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= limit ? one : `${one.slice(0, Math.max(0, limit - 1))}…`;
}

/**
 * 渲染 `[tf-stream:task-state]` 块。没有任何事实时返回 null（零字节，不制造空块）。
 */
export function renderTaskState(input: TaskStateInput): string | null {
  const lines: string[] = [];

  const constraints = [...new Set((input.constraints ?? [])
    .map((c) => clip(c.text, 180))
    .filter((t) => t !== ''))].slice(0, MAX_CONSTRAINTS);
  if (constraints.length > 0) {
    lines.push(`约束: ${constraints.map((c) => `「${c}」`).join('；')}`);
  }

  const accepts = (input.accepts ?? []).slice(0, MAX_ACCEPTS);
  if (accepts.length > 0) {
    lines.push(`待验收: ${accepts.map((a) => `${a.id}=${clip(a.text, 90)}`).join('；')}`);
  }

  const files = (input.files ?? []).slice(0, MAX_FILES);
  if (files.length > 0) {
    lines.push(`文件: ${files.map((f) => {
      const bits = [f.path];
      if (f.version !== undefined && f.version !== '') bits.push(f.version.startsWith('@') ? f.version : `@${f.version}`);
      if (f.sha !== undefined && f.sha !== '') bits.push(`sha=${f.sha}`);
      if (f.handle !== undefined && f.handle !== '') bits.push(`handle=${f.handle}`);
      if (f.stale === true) bits.push('stale=1');
      return bits.join(' ');
    }).join('；')}`);
  }

  const changes = (input.changes ?? []).slice(0, MAX_CHANGES);
  if (changes.length > 0) {
    lines.push(`变更: ${changes.map((c) => {
      const bits = [`${c.op} ${c.path}`];
      if (c.diff !== undefined && c.diff !== '') bits.push(c.diff);
      if (c.receipt !== undefined && c.receipt !== '') bits.push(`change=${c.receipt}`);
      return bits.join(' ');
    }).join('；')}`);
  }

  const failures = (input.failures ?? []).slice(0, MAX_FAILURES);
  if (failures.length > 0) {
    lines.push(`失败: ${failures.map((f) => `${f.cmdId} ${f.tool}: ${clip(f.summary, 130)}`).join('；')}`);
  }

  if (lines.length === 0) return null;

  const header = '[tf-stream:task-state] 本任务必须保留的事实（详细历史按句柄取回）';
  const maxChars = input.maxChars !== undefined && input.maxChars > 0 ? input.maxChars : DEFAULT_MAX_CHARS;
  let body = lines.join('\n');
  if (header.length + 1 + body.length > maxChars) {
    const keep: string[] = [];
    let used = header.length + 1;
    for (const line of lines) {
      if (used + line.length + 1 > maxChars - 20) break;
      keep.push(line);
      used += line.length + 1;
    }
    body = `${keep.join('\n')}\n…（状态块超过 ${maxChars} 字符，其余事实用 tf-peek / tf-changes 取回）`;
  }
  return `${header}\n${body}`;
}
