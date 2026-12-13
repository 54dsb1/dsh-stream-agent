/**
 * kernel/tool-flow.ts —— 工具三态分流（P1：delayed / blocking / barrier）
 *
 * 内核层纪律（与 obs.ts 同级）：零框架依赖、无 IO、无副作用，纯函数 + 冻结常量表。
 *
 * ## 为什么需要第三个轴
 *
 * `classifyTool`（obs.ts）回答的是"这条结果值多少 token"（family → info_gain），
 * 本模块回答的是**另一件事**："这条结果的边界是什么"——它该不该打断模型的思考、
 * 该不该成为下一次请求的重入事由。两个轴正交，不能混用：
 *
 * | flow      | 语义                                             | 命令                                                       |
 * |-----------|--------------------------------------------------|------------------------------------------------------------|
 * | `delayed` | 成功不需要回执：动作已生效即可，失败会另行报到     | tf-write / tf-edit / tf-append / tf-revert                  |
 * | `blocking`| 同批声明，批次结束一次反馈（结果决定下一步）       | tf-read / tf-grep / tf-glob / tf-peek / tf-call / tf-skill / tf-changes / tf-diff / tf-batch |
 * | `barrier` | 现状语义：结果或状态本身构成回合边界               | tf-bash / tf-code / tf-ask / tf-final / tf-plan             |
 *
 * 判据来自 xuxiang/thinkflow 的"工具边界最小化"：**不需要结果的动作不形成回合边界**。
 * 写/改/追加/回滚都是"声明式副作用"——模型给出参数即完成，正文本来就在它的上下文里，
 * 回执只是把同一句话再说一遍（真机证据：回执反而诱发"写→读回验→再写"的循环）。
 *
 * ## 失败升级（不变量 3：失败可见）
 *
 * `delayed` 只作用于**成功**。`shouldInjectResult(flow, ok)` 在 `ok === false` 时一律
 * 返回 true——失败必须走结构化错误块进下一请求，绝不因为"它是 delayed"而静默。
 *
 * ## 装配开关 `toolFlow`
 *
 * `barrier-all` = 全部按 barrier 处理 = 0.5.3 语义（逐字节等价），用于回退与金样对照。
 * 分类函数自带 mode 参数：`toolFlowOf('tf-write', 'barrier-all') === 'barrier'`。
 *
 * ## 未知命令
 *
 * 未登记的 tf-* / 宿主工具名 → `barrier`（保守：宁可多一次回执，也不静默吞掉一条
 * 模型的输出）。新增命令必须**显式**补进表——`TOOL_FLOW_TABLE` 是唯一权威。
 */

/** 工具边界三态。 */
export type ToolFlow = 'delayed' | 'blocking' | 'barrier';

/** 装配开关：`auto` = 按表分流；`barrier-all` = 全部 barrier（0.5.3 语义，回退点）。 */
export type ToolFlowMode = 'auto' | 'barrier-all';

/** 未知命令的保守缺省（barrier）。 */
export const DEFAULT_TOOL_FLOW: ToolFlow = 'barrier';

/**
 * 命令名 → flow 的唯一权威表（`tf-` 前缀的全量命令，25 条，与 parser COMMAND_NAMES 一致）。
 *
 * 表驱动的原因：分类、单测、文档共用一份数据，避免"注释说 A、代码做 B"的漂移。
 * 主机工具名（宿主工具经 tf-call 透传）不在表内 → 走 `tf-` 前缀以外的未知分支（barrier）。
 */
export const TOOL_FLOW_TABLE: Readonly<Record<string, ToolFlow>> = Object.freeze({
  // ---- delayed：声明式副作用，成功不回执（失败一律可见）----
  'tf-write': 'delayed',
  'tf-edit': 'delayed',
  'tf-append': 'delayed',
  'tf-revert': 'delayed',
  // 0.6.2：文件系统原语——副作用命令，成功不回执。
  'tf-mv': 'delayed',
  'tf-rm': 'delayed',
  'tf-mkdir': 'delayed',
  // ---- blocking：同批声明，批次结束一次反馈 ----
  'tf-read': 'blocking',
  'tf-grep': 'blocking',
  'tf-glob': 'blocking',
  'tf-stat': 'blocking',
  'tf-peek': 'blocking',
  // v0.6.6（P1-3）：历史检索结果决定下一步（blocking，一次反馈）。
  'tf-history': 'blocking',
  'tf-call': 'blocking',
  'tf-skill': 'blocking',
  'tf-changes': 'blocking',
  'tf-diff': 'blocking',
  // 0.5.4（P6）：声明式批量执行——N 个只读操作合成 1 次调用，结果合成一个观测块
  // （结果决定后续，属 blocking；ops 白名单只收只读族，写类/barrier 类在批内 op 级报错）。
  'tf-batch': 'blocking',
  // 0.5.4-P8 批次二（H2-⑥）：内容寻址校验——只回一行匹配/失配结果（结果决定模型要不要
  // 重读，同 peek 语义属 blocking）。
  'tf-verify': 'blocking',
  // ---- barrier：结果/状态本身就是回合边界（0.5.3 现状语义）----
  'tf-bash': 'barrier',
  'tf-code': 'barrier',
  'tf-ask': 'barrier',
  'tf-final': 'barrier',
  'tf-yield': 'barrier',
  'tf-plan': 'barrier',
});

/** 表内的全部命令名（稳定顺序 = 声明顺序；测试与文档取值用）。 */
export const TOOL_FLOW_COMMANDS: readonly string[] = Object.freeze(Object.keys(TOOL_FLOW_TABLE));

/**
 * 命令名 → flow。纯函数，大小写与首尾空白不敏感（协议解析已归一，这里只防御）。
 *
 * - `mode = 'barrier-all'`（装配回退点）→ 恒 `barrier` = 0.5.3 语义；
 * - 表外命令（未知 tf-* 或宿主工具名）→ `barrier`（保守）。
 */
export function toolFlowOf(name: string, mode: ToolFlowMode = 'auto'): ToolFlow {
  if (mode === 'barrier-all') return 'barrier';
  const key = name.trim().toLowerCase();
  return TOOL_FLOW_TABLE[key] ?? DEFAULT_TOOL_FLOW;
}

/**
 * 这条命令的结果该不该进下一次请求（模型可见面）。
 *
 * 唯一规则：**delayed 且成功 → 不注入**。其余一律注入：
 * - delayed 失败 → true（不变量 3：失败可见，走结构化错误块）；
 * - blocking / barrier → true（现状语义不变）。
 */
export function shouldInjectResult(flow: ToolFlow, ok: boolean): boolean {
  return !(flow === 'delayed' && ok);
}

/** `toolFlowOf` + `shouldInjectResult` 的组合便捷式（调用点只需命令名与成败）。 */
export function shouldInjectCommandResult(name: string, ok: boolean, mode: ToolFlowMode = 'auto'): boolean {
  return shouldInjectResult(toolFlowOf(name, mode), ok);
}

/**
 * 命令是否"delayed 且成功"——即模型可见面应当对它保持沉默的那一类。
 * 与 `shouldInjectCommandResult` 互为反义，保留具名判定是为了让调用点自解释。
 */
export function isSilentSuccess(name: string, ok: boolean, mode: ToolFlowMode = 'auto'): boolean {
  return !shouldInjectCommandResult(name, ok, mode);
}
