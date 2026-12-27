import { durableTierPrefixes } from '../../kernel/tail-order.ts';

/** F7：长会话段边界阈值的**参考**值（追加区字符数）。160k 字符 ≈ 40k tokens。
 *  0.5.2：不再作为默认值生效（未设 = 0 = 不限制，不做段边界换基）。 */
export const DEFAULT_SEGMENT_MAX_CHARS = 160_000;

/**
 * 0.5.2：零产出打转护栏（协议收敛常量，**不是任务轮数上限**）。
 *
 * 为什么它可以在"不预设任何上限"的前提下保留：判据是"本步有没有新增 ok 命令"，
 * 有产出就清零——所以它只可能终止"反复输出同一个被拒 final / 反复做失败的同一步"
 * 这类协议层打转，永远不会截断正在干活的长任务。
 * 用户仍可用 `limits.stallReentries = 0` 关闭它（或设成任意值）。
 */
export const DEFAULT_STALL_GUARD = 6;

/** v0.3.2：单步正文落追加区的上限（字符）。prose 通常很短；超长只截断历史摘要，
 *  当期 assistant/message 仍完整落盘（不改变可读输出）。 */
export const STEP_PROSE_COMMIT_LIMIT = 4000;

/** v0.3.2：同一回合内"输出被截断 → 要求续写"的最大次数。超过即如实 blocked，
 *  不无限重试（真机 max-tokens 截断的恢复路径需要重发完整命令，次数有界）。 */
export const MAX_TRUNCATION_RETRIES = 4;

/**
 * v0.6.6（41-47 归因）：未闭合 DSML invoke 的流中止阈值（字符）。
 *
 * 模型偶尔会滑回原生 DSML/tool_call 形态且不写闭合标签。插件的旧策略是"等流自然结束，
 * 按 max-tokens 截断续写"——41-47 实测单请求白烧 65,536 output（≈¥0.52），而其中绝大多数
 * 内容既不是可用命令也不是交付正文。这里在**流内**检测：未知 invoke 包装持续增长超过
 * 8000 字符仍无闭合 → 立即中止本请求，记一次 `dsml-runaway-abort`，并用一条格式纠正
 * 驱动重入（不再做"盲续写"）。
 *
 * 已知命令名（`dsmlName !== null`，如 tf-write 的大文件正文）不在此列——合法长正文不得腰斩。
 */
export const DSML_RUNAWAY_ABORT_CHARS = 8_000;

/** v0.6.6：DSML runaway 中止后的格式纠正（每回合一次；替代盲续写）。 */
export const DSML_RUNAWAY_NUDGE =
  '[tf-stream:error cmd=protocol] 上一次输出里的工具调用格式未闭合' +
  `（超过 ${DSML_RUNAWAY_ABORT_CHARS} 字符仍未闭合），已中止该请求以免继续烧 token。\n` +
  '请只使用本插件的命令标签：`<tf-bash cmd="…" id="…"/>`、' +
  '`<tf-read path="…" id="…"/>`、`<tf-write path="…" id="…">正文</tf-write>`。' +
  '每个标签必须自闭合或成对闭合；多次调用就分开写多个标签。';

/** 0.6.0：前缀 fail-closed 后同轮自动续跑上限（每回合）。 */
export const MAX_PREFIX_AUTO_CONTINUES = 2;

/** 0.6.0（PE-2）：read 索引行锚的默认间隔（行）。用户可用 limits.peekAnchorEvery 收紧
 *  （例如 100）；未设时保持 0.5.0 的 200——默认行为逐字节不变。 */
export const DEFAULT_PEEK_ANCHOR_EVERY = 200;

// Keep the full note history on the ledger and bound the in-memory index.

export const NOTE_LOG_MAX = 200;

// 0.5.4 调整批次：分支体字符上限（用户 2026-12-03 裁决；> 500 → 结构化拒绝 branch-body-too-large，
// 零执行。分支体只适合短动作——大段写文件请直接声明，写正文留在主线里可审计）。
export const BRANCH_MAX_BODY_CHARS = 500;

// 0.5.4 调整批次：expect_sha 大小门控（用户 2026-12-03 裁决）——目标内容 < 2048 字节时
// expect_sha 被忽略（按普通读取全文返回 + 记台账）；小文件走"一行回执"省不下几个字节，
// 反而多一次哈希/台账面。≥ 2048 维持现行为（匹配 → 一行回执零正文）。
export const EXPECT_SHA_MIN_BYTES = 2048;

// 0.5.4-P8 批次二（H2-⑥）：expect_sha / 状态块的磁盘哈希读取上限（字节）——超大文件跳过
// 摘要（返回 null，不编造哈希；口径与下方事实读取面一致）。
export const EXPECT_SHA_READ_CAP = 8 * 1024 * 1024;

// v0.6.6 数据新鲜度：文件绑定登记时的 sha16 计算上限（字节）。绑定是每个 tf-read 都登记的
// 高频路径，不跟着 8MiB 的 expect_sha 上限走——超过 1MiB 只记 mtime/size，不读全文哈希。
export const BINDING_SHA_MAX_BYTES = 1024 * 1024;

// P8-r3（S3-9）：内容状态块的**总**读取预算（字节）——64 条路径各 1MB 的同步读同样是
// 事件循环上的秒级卡顿；累计超预算即跳过剩余路径（记账 skipped-byte-budget）。
export const CONTENT_STATE_TOTAL_BYTES = 4 * 1024 * 1024;

// S3-4（P8-r1）：#diskShaCache 条目上限（超出淘汰最旧；缓存只是加速面，淘汰不影响正确性）。
export const DISK_SHA_CACHE_MAX = 256;

// P8-r2（S3-3）：minClearChars 连续推迟上限（超过即强制清理——否则小块永远不降冷）。
export const COLD_DEFERRAL_MAX = 3;

// P8-r2（S3-8）：#lifecycleMarks 条目上限（超出淘汰最旧插入项——龄期表是加速/判定面，
// 淘汰只会让极旧块重新计龄，不会泄漏也不会误判"更冷"）。
export const LIFECYCLE_MARKS_MAX = 512;

// P8-r2（S3-6）：tf-batch forEach 展开的 items 总数上限（跨 op 累计；超限 op 级结构化拒绝）。
export const BATCH_TOTAL_ITEMS_MAX = 512;

// 观测、清单与回执可进入后续历史，瞬态纠错信息留在请求尾部。
// 0.5.4（P7d）：导出供漂移闸测试使用——kernel/tail-order.ts 的层 0/1 前缀集合必须与本集合
// 等价（durable 前置性是转正不破前缀的前提；test/v081-cache-assembly.test.ts 挡住漂移）。
export const DURABLE_TAIL_PREFIXES: readonly string[] = Object.freeze(durableTierPrefixes());

/** v0.4.0：尾块是否会在下一请求转正进追加区（同 DURABLE_TAIL_PREFIXES 判定，单点定义）。
 *  转正集合与排序集合必须是同一个谓词——否则排序后仍会有 transient 块被"夹"在中间。 */
export function isDurableBlock(block: { content: string }): boolean {
  return DURABLE_TAIL_PREFIXES.some(prefix => block.content.startsWith(prefix));
}

export function parsePlanItems(body: string): Array<{ id: string; text: string; active?: boolean }> {
  const items: Array<{ id: string; text: string; active?: boolean }> = [];
  const seen = new Set<string>();
  const activeIds: string[] = [];
  for (const line of body.split('\n')) {
    const activeMatch = line.match(/^\s*>\s*\[([A-Za-z0-9_-]{1,64})\]\s*$/);
    if (activeMatch !== null) {
      activeIds.push(activeMatch[1]!);
      continue;
    }
    const m = line.match(/^\s*[-*]?\s*\[([A-Za-z0-9_-]{1,64})\]\s+(.+?)\s*$/);
    if (m === null) continue;
    const id = m[1]!;
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({ id, text: m[2]! });
  }
  if (activeIds.length > 0) {
    // 只认第一条活动声明；其余交由 planActiveDuplicates 记 fault，不在 item 上留 active=false
    // （避免"被忽略的声明"污染计划快照的语义）。
    const active = activeIds[0]!;
    for (const item of items) if (item.id === active) item.active = true;
  }
  return items;
}

/** 1.3：计划活动项唯一性诊断——返回被忽略的重复 `> [id]` 声明数（0 = 合规）。 */
export function planActiveDuplicates(body: string): number {
  const lines = body.split('\n').filter(l => /^\s*>\s*\[[A-Za-z0-9_-]{1,64}\]\s*$/.test(l));
  return Math.max(0, lines.length - 1);
}
