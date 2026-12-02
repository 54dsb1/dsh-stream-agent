// kernel/tail-order.ts —— 0.5.4（P7d）：缓存感知的注入尾块装配（纯函数半边）
//
// 内核层纪律（与 tool-flow.ts / tool-batch.ts 同级）：零框架依赖、无 IO、无副作用。
// 排序的接线点在 loop.ts 重入路径的尾块组装处（setTail 之前）；转正判定
// （DURABLE_TAIL_PREFIXES / isDurableBlock）仍在 loop.ts——两者的一致性由
// test/v081-cache-assembly.test.ts 的漂移闸挡住。
//
// ## 目标（plan §3-P7d）
//
// 注入块按「稳定 → 易变」排序，让相邻请求间的公共前缀更长（provider 前缀缓存命中）：
//   层 0  批次观测 / 合并块 / 回执（[tf-stream:observation / [tf-stream:receipt）
//         —— 体量最大、语义最稳：下一请求转正进历史后是公共前缀的主力；
//   层 1  取回与结果面（[tf-stream:peek / [tf-stream:tool-result / [tf-stream:replay /
//         [tf-stream:plan）—— 同为 durable 事实块，但单块体量与复用价值弱于观测；
//   层 2  错误块 / 交互块（[tf-stream:error / nudge / closeout / digest / 一次性提示）
//         —— 最易变：瞬态、不转正，必须全部排在 durable 块之后（v0.4.0 已有的硬约束）。
//
// ## 设计约束（plan §3-P7d，硬性）
//
// 1. **会话内装配顺序一旦确立，不得在后继请求改变**：层判定是纯内容函数（块头前缀），
//    同一块在任何请求得到同一层号；同层内保持注入相对顺序（稳定排序）——规则确定 ⇒ 序列可复现。
// 2. **层 < 2 ⟺ durable**：层 0/1 的前缀集合必须与 loop.ts 的 DURABLE_TAIL_PREFIXES 完全等价
//    （本模块排序的 durable 前置性是 #commitDeliveredTail 转正不破前缀的前提；漂移闸测试挡住）。
// 3. **不改变块语义 / 账本口径 / 写序语义**：只重排尾块，不增删改任何块。

/** 尾块稳定性分层（数值越小越稳定；层判定是纯内容函数，会话内恒定）。 */
export const TAIL_TIER_OBSERVATION = 0;
export const TAIL_TIER_RESULT = 1;
export const TAIL_TIER_VOLATILE = 2;

/** 层 0：批次观测 / 合并块 / 自写回验回执（体量最大、语义最稳的 durable 事实块）。 */
const TIER0_PREFIXES: readonly string[] = [
  '[tf-stream:observation',
  '[tf-stream:receipt',
];

/** 层 1：取回与结果面（同为 durable 事实块）。 */
const TIER1_PREFIXES: readonly string[] = [
  '[tf-stream:peek',
  '[tf-stream:tool-result',
  '[tf-stream:replay',
  '[tf-stream:plan',
];

/**
 * 尾块稳定性层号（纯内容函数；同一 content 永远同一层号——设计约束 1）。
 * 未知块头（自定义 nudge / digest / 一次性提示等）一律层 2（最易变，排最后）。
 */
export function tailBlockTier(content: string): number {
  for (const prefix of TIER0_PREFIXES) {
    if (content.startsWith(prefix)) return TAIL_TIER_OBSERVATION;
  }
  for (const prefix of TIER1_PREFIXES) {
    if (content.startsWith(prefix)) return TAIL_TIER_RESULT;
  }
  return TAIL_TIER_VOLATILE;
}

/** 层 0/1 的全部块头前缀（漂移闸用：必须与 loop.ts 的 DURABLE_TAIL_PREFIXES 等价）。 */
export function durableTierPrefixes(): readonly string[] {
  return [...TIER0_PREFIXES, ...TIER1_PREFIXES];
}

export interface TailBlockLike {
  role?: string;
  content: string;
}

/**
 * 缓存感知排序（稳定 → 易变）：按层号稳定排序，同层保持注入相对顺序。
 *
 * 输出保证（转正不破前缀的前提）：全部层 0/1（durable）块在全部层 2（transient）块之前，
 * 且 durable 子序列的相对顺序在「同层内保序」下不因本函数改变块间的层间归属。
 * 块对象原样透传（不复制、不改写 content）。
 */
export function orderTailBlocksForCache<T extends TailBlockLike>(blocks: readonly T[]): T[] {
  return [...blocks].sort((a, b) => tailBlockTier(a.content) - tailBlockTier(b.content));
}
