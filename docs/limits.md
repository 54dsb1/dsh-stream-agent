# 用户自定义行为上限（limits）

默认输入窗口为 **1,000,000 tokens**。默认保留最近 30 条，摘要最多 16,000 字符，单次读取上限 200,000 字符。请求次数和连续停滞次数均无默认上限。显式配置会逐项覆盖默认值。

## A 模式函数调用

R4 的 `functionTools` 在 A 模式按模型名为 DeepSeek V4 系列自动启用，兼容其他模型时可显式设为 `true`，设为 `false` 使用精简文本协议。自定义系统提示词、协议正文或分段、显式宿主原生工具和 plan 装配继续走原路径。模式 B、C 保持原行为。

原生函数调用与结果按 ID 配对，结果保留正文、错误和取回句柄，完整命令仅出现在调用参数中。长结果可见路径、行数和字节数。不同会话出现同名文件时另存，已有文件保持原样。

六个函数映射到 tf-read、tf-write、tf-edit、tf-bash、tf-grep 和 tf-peek。参数通过校验后交给原调度器。函数批次要等响应正常结束才执行，未声明的调用或不完整的批次不会转交任意宿主工具。同批 shell 等待前面的写入。工具故障仍提供错误结果。纯文本命令继续支持流中派发。若适配器拒绝函数能力，驱动可利用现有的单次流恢复机会转入文本协议。

当前会话已有可用归档并开启历史检索时，原生函数增加 `history`，映射到 `tf-history`。搜索参数 `query` 最多 2,000 字符，支持 `limit` 和 `chronological`。按 `handle` 读取时，行列从 1 开始，每次至多 80 行、6,000 字符。长行的下一页从返回的 `from_col` 继续。两种参数不能混用。关闭 `compactionGovernance.history` 后不声明该函数。

每次函数响应及对应结果作为一个整体进入上下文。默认 `provider-required` 配合 pi-ai OpenAI Completions v2 元数据且来源、块序一致时，允许在本回合向原提供方的同一模型续传相应推理块。没有合适的元数据时只发调用和结果。`drop-stale` 关闭推理和状态续传。思考内容不会当成命令执行，也不会写入文本压缩摘要。函数定义和回传推理的估算开销计入输入窗口。已有的 DSH 会话显示与记录保持原行为。

回合用时保存在运行详情和回合记录中。工具结果不再按分钟附加时间提示。

## 重复操作与诊断

A 模式最近 10 个请求中，若至少两次推理长度达到 8,192 字符，且至少三个不同步骤用不同命令 ID 成功执行了同一路径的 tf-write，驱动器会在下一次正常请求中列出最近三个调用 ID。每回合最多一次，不保留推理原文，不增加请求或限制生成。显式 ID 的幂等重放和失败写入不计入。

A 模式只采集实际成功执行的命令。正数 `real` 来自标准错误，同一步的多次测量合并为最小值、最大值和次数。Python 配对时钟、timeit、cProfile 需要有数值输出，只记录本步有测量行为，不把任意浮点数解释为耗时。失败、超时和可识别的重定向错误不作为成功计时。

最近 10 个请求中，3 步出现有效 `real` 即可提示。窗口内推理累计达到 8,192 字符时，首次提示可提前到 2 个计时步，或单步 `real` 至少 2 秒时。短推理下纯 Python 局部计时不提示。提示用于解释系统负载、依赖加载和工作量，不判断任务是否达标。

首次提示后，成功的显式文件修改会清空计时样本。再次提示需要 3 步新的计时，并满足前述推理或 `real` 条件。计时提示每回合最多两次。对短命令和非空的有限输出，还会在之前 8 步中查找重复的命令与结果。第 3 次相同观测可提示一次，显式修改会清空该记录。Shell 内部操作可能改变外部状态，插件始终照常执行命令。计时、重复观测、改写、重复推理每步合计至多一条提示，不额外发请求。

诊断保留最近 24 条计时或重复观测记录和全回合计数。`writeEpoch` 只标记驱动确认的显式文件变更。`profile` 只标明识别到局部计时。`wall` 内的用时单位为秒，其余名称以 `Ms` 结尾的诊断以毫秒计。诊断不保存命令内容、输出文本、推理原文或内部匹配指纹。原有宿主会话日志及评测导出仍可能包含敏感内容。

工具失败详情在脱敏后最多保留 4,000 字符。长输出优先保留标准错误和末尾异常。Python 导入异常与本回合已观察到的临时脚本同名时，错误块可提示可能的遮蔽原因。插件不会自动改名或删除文件。

**0.6.0 面板显式化**：`dsh-stream-agent limits`、桌面控制页与 `status --json` 的
`limitCatalog` 现在逐键同时给出「用户值 · 默认值 · 生效值」，不再需要靠文档推断
"留空等于多少"。控制页输入框的 placeholder 就是默认值，行尾还有一行
`默认 X · 生效 Y`。

---

## 1. 数值语义

| 值 | 意义 |
|----|------|
| 未定义 | 继承该项默认值 |
| `0` | 对步数、停滞和读取等表示不限，其他项按下表解释 |
| 正数 | 按该项的单位和语义生效 |

换基计数 `maxRebasesPerTurn` 和 `maxRebasesPerSession` 允许显式设为 `0`
——"本回合/本会话禁止换基"；**未设 = 不限制**（运行时内部初值 -1，但 CLI/面板不接受 -1 输入）。
要允许换基就留空；要禁止才写 `0`。

---

## 2. 全部键（31 个）

| 键 | 单位 | 说明 |
|----|------|------|
| `maxSteps` | 次 | 单任务请求数上限（轮数）。旧名 `maxRequests` |
| `maxInputTokens` | token | 输入窗口，默认 1,000,000，显式 0 关闭按窗口压缩 |
| `observeBudgetTokens` | token | 预算观测阈值（只告警，不改行为） |
| `maxTokens` | token | **输出预算**（请求 `max_tokens`）。`0` = 委托给 provider，不发字段 |
| `thinkingBudget` | token | **思考预算**（请求 `thinking.budget_tokens`）。`0` = 关闭；`≥1024` 才生效 |
| `streamUsage` | 0\|1 | **流式用量上报**（请求 `stream_options.include_usage`）。`0` = 关，`1` = 开 |
| `maxRetries` | 次 | 传输层建连重试。驱动器的异常流恢复次数独立计算 |
| `retryBackoffMs` | 毫秒 | 建连退避及流恢复的基础等待时间 |
| `peekBudgetChars` | 字符 | 每回合取回（tf-peek）总预算 |
| `peekAnchorEvery` | 行 | 读索引行锚间隔（未设 = 200，可设 100 更密） |
| `maxReadChars` | 字符 | 单次读取上限，超出转行锚索引 |
| `readFeedbackLimit` | 字符 | 回灌截断（`0` = 不截断） |
| `readFeedbackBudgetPerRequest` | 字符 | 单请求读回灌预算 |
| `codeValueInjectLimit` | 字符 | tf-code 的 logs 注入上限（值恒注入，超限只截 logs） |
| `nativeResultLimit` | 字符 | 原生 tool_call 结果单块注入上限 |
| `toolResultChars` | 字符 | 任意工具结果（非 tf-read）注入上限；缺省 8192，0 = 不截断（P1-1） |
| `keepRecent` | 条 | 压缩保留最近条数（不压） |
| `maxSummaryChars` | 字符 | 压缩摘要总长上限（`0` = 不设上限） |
| `segmentMaxChars` | 字符 | 追加区段边界阈值（超出在新回合边界整块丢弃） |
| `effectElisionKeepRecent` | 条 | 已生效效果的折叠门槛（`0` = 不折叠） |
| `compactionHighPercent` | % | 压缩高水位，新会话默认 45。显式写入百分比且未指定模式时启用 fixed |
| `compactionLowPercent` | % | 压缩目标，默认 20（B 模式预设为 24），须大于 0 且小于高水位 |
| `maxRebasesPerTurn` | 次 | 每回合换基上限（未设 = 不限制，`0` = 禁止） |
| `maxRebasesPerSession` | 次 | 每会话换基上限（未设 = 不限制，`0` = 禁止） |
| `maxReentries` | 次 | 停滞上限的旧名，不限制有进展的命令续跑 |
| `stallReentries` | 次 | **零产出护栏**：连续"本步无产出"的重入上限（见 §5） |
| `maxParallelToolCalls` | 次 | 同批工具并行度 |
| `maxParallelBindings` | 次 | tf-code 绑定并行度（未设 = 跟随宿主 `maxParallelSubCalls`，宿主默认 10） |
| `codeMaxSubcalls` | 次 | tf-code 子调用次数上限（未设 = 交给宿主 `maxPendingCalls` 128） |
| `codeMaxOutputBytes` | 字节 | tf-code 输出字节上限（未设 = 交给宿主 64 MiB） |
| `codeMaxWallMs` | 毫秒 | tf-code 墙钟上限（未设 = 跟随 `runtime.timeout.maxMs`，宿主默认上限 600000） |

别名归一：`maxRequests→maxSteps`、`budgetTokens→observeBudgetTokens`、
`maxRebases→maxRebasesPerSession`、`peekBudget→peekBudgetChars`、
`maxSubcalls→codeMaxSubcalls`、`maxOutputBytes→codeMaxOutputBytes`、`maxWallMs→codeMaxWallMs`。

### 2.0 压缩水位（limits 标量键 + 装配 config）

默认窗口仍为 1,000,000 token。水位按配置与模型可用窗口中较小的值计算。设置 `maxInputTokens: 0` 可关闭按窗口压缩。

```ts
compaction?: {
  mode?: 'feedback' | 'fixed';  // 默认 feedback（不写高/低水位键时）
  highWater?: number;           // fixed 触发阈值，feedback 触发上限
  lowWater?: number;            // fixed = 压缩目标；feedback = 初始目标
};
```

### 触发与目标

| 默认模式 | 正常触发 | 持续高占用时触发 | 初始目标 |
| --- | ---: | ---: | ---: |
| A、C 或单独指定 `feedback` | 45% | 36% | 20% |
| B 预设 | 45% | 36% | 22.5% |
| `fixed` | 45% | 始终使用设定值 | 20% |

- 每次装配前，`feedback` 用最近一次可用的 `usage` 校准下一请求的输入估算。用量含输入和缓存读写。没有用量时使用本地估算，估算不会增加实测样本数。
- 连续 8 个请求的输入都达到配置高水位的 80% 后，动态触发点暂降至高水位的 80%。例如窗口 100 万、高水位 45%（45 万）时，连续 8 次输入达到 36 万后，下一请求预计仍有 36 万就提前尝试压缩；若下一请求预计只有 35 万，则放行。占用回落、完成压缩或切换窗口后重新计数。
- 动态模式的低水位根据压缩后首个成功请求的占用率调整，最多为设定目标或当前触发点的一半，取较小值。B 模式配置目标为 24%，默认触发点 45% 对应的实际初始目标为 22.5%。持续高占用时，三种模式在 36% 触发时的目标均不超过 18%。任务、最近消息和完整工具调用组可能让实际输入超过目标。没有可压缩内容或预计无收益时跳过。供应商明确报告上下文溢出时优先处理溢出。
- `fixed` 直接用本地输入估算与固定水位比较，不根据连续请求提前。两种模式都保留原生输入窗口。

### 覆盖设置

`config.compactionHighWater` 优先于 `limits.compactionHighPercent / 100`，其次是 `config.compaction.highWater`，最后采用模式预设。低水位的顺序相同。数值需满足 `0 < low < high ≤ 1`。同时写入冲突的两个值时会告警并回退到默认值。面板修改或清空百分比会同步到当前会话。

只写水位会启用 `fixed`。希望自定义动态上限时，可在插件的 `config` 下写入以下配置。窗口 100 万时，常规触发上限为 42 万，持续高占用的触发点为 33.6 万。

```yaml
compactionMode: feedback
compactionHighWater: 0.42
compactionLowWater: 0.18
```

桌面控制页通过 `GET /stream-agent/control` 读取会话状态。`status.runtime.compaction` 包含生效水位、连续大请求计数 `sustainedRequests`、实测样本与溢出记录。`status.runtime.governance.window.highWaterTokens` 给出对应的 token 数。独立 CLI 的 `dsh-stream-agent status --json` 读取本地设置，无法观测运行中的请求。

### 2.1 传输组（wire）与思考形态

传输五键（`maxTokens` / `thinkingBudget` / `streamUsage` / `maxRetries` / `retryBackoffMs`）
在**每个请求发送前**从生效 limits 组装进请求：

- `maxTokens > 0` → 请求携带 `max_tokens`；`0` = 委托给 provider（不发字段）。
- `thinkingBudget > 0` → 请求携带 `thinking.budget_tokens`（Anthropic 语义：≥1024 且 < max_tokens）。
- `streamUsage = 1` → 请求携带 `stream_options: {include_usage: true}`。
- `maxRetries` 控制传输层建连。驱动器的流恢复在每回合共用一次机会，不因中途成功而重置。HTTP 429、502、503、504 默认错开 8 至 12 秒再恢复一次，等待时间为 `retryBackoffMs` 的 8 至 12 倍，上限 120 秒。服务端指定的等待时间优先，超过 120 秒则记录并结束本轮。用户取消会中断等待。明确的 401、403 直接结束。
- 原生工具声明在面内 → 请求携带 `tools` + `tool_choice: 'auto'`；未声明 → 两者都不发。

配套的字符串设置（装配 config，不在数字 limits 里）：

- `thinkingMode`（默认 `disabled`）：`enabled` 或 provider 特定 type → 请求携带 `thinking`；
  `enabled` 且未显式给 effort 时取 `high`（thinkflow 默认）。
- `reasoningStrategy`：`provider-required`（默认，assistant 消息按宿主原样携带 source）/
  `drop-stale`（保留来源与工具结果，剥离推理及 replayState）。

> 传输字段经宿主 `llm.stream` 透传：宿主识别即落到 HTTP body，不识别则忽略。插件控制的是
> 请求装配与取值，不直连 HTTP。

---

## 3. 三层来源（低 → 高）

```
thinkflow 对齐默认层  →  control.json 的 limits  →  STREAM_AGENT_LIMITS 环境变量  →  装配 config.limits
```

再往上叠两个维度覆盖：

```
全局 limits  ←  limitsByChannel[channel]  ←  limitsByTier[tier]  ←  运行期 setLimits(patch)
```

- **thinkflow 对齐默认层**：唯一内置默认（见文首），不物化进 `control.json`
  （文件只存用户键，默认层随版本更新可传播）。
- **control.json**（`<stateRoot>/control.json`）：持久化，跨会话生效，改它不需要重装。
- **环境变量**：`STREAM_AGENT_LIMITS="maxSteps=40;maxInputTokens=48000"`（`;` / `,` / 换行分隔），
  适合一次性试跑，不写盘。
- **装配 config.limits**：随插件配置走，优先级最高。
- **`setLimits(patch)`**：运行期补丁，**只覆盖 patch 里出现的键**，其余沿用；`0` 也算覆盖。

非法键/值（负数、非整数、未知键）一律丢弃并告警，绝不静默采用。

---

## 4. 三种设置方式

```bash
# ① CLI（写 control.json，增量合并）
dsh-stream-agent limits                       # 列出全部键与当前值
dsh-stream-agent limits --json                # 机器可读
dsh-stream-agent limits --set maxTokens=8192,maxRetries=3
dsh-stream-agent limits --set codeMaxWallMs=120000 --replace   # 整体替换
dsh-stream-agent limits --reset               # 清空用户键（回到默认层）

# ② 装配配置
# config: { limits: { maxTokens: 8192, keepRecent: 50 } }

# ③ 环境变量（一次性）
STREAM_AGENT_LIMITS="maxTokens=8192;keepRecent=50" dsh ...
```

生效值会出现在：控制栏（`tier` 行 + `limits` 行）、控制页 `/status` 的
`runtimeStatus().limits`、台账 `plugin:tf-agent/request` 记录。

---

## 5. 请求、停滞与并发

`maxSteps` 限制请求总数，耗尽时不会额外申请一次收尾机会。`stallReentries` 只限制连续没有新增有效观测或修改的重入，进展会清零。两者未设或设为 0 时不限制。

同一响应可以包含多条命令。`maxParallelToolCalls` 和 `maxParallelBindings` 控制同时进行的操作数。工具结果大小、上下文和 PTC 沙箱各有独立设置。任务正文中类似配置的字符串不会修改这些数值。

---

## 6. 与档位（tier）的关系

`tier` 现在**只决定压缩强度与参考数值的展示**，不再隐式设定任何上限。
参考值对齐 thinkflow 对齐层——**轮数一律 0（不限制）**，保留/摘要取 thinkflow 数值：

| 档位 | 参考 maxSteps | 参考 keepRecent | 参考 maxSummaryChars | 压缩强度 |
|------|---------------|-----------------|----------------------|----------|
| light | 0（不限制） | 30 | 16000 | aggressive |
| standard | 0（不限制） | 30 | 16000 | balanced |
| deep | 0（不限制） | 30 | 16000 | conservative |

这些数字只出现在控制栏的"参考"位置与文档里，**永远不参与 resolve**（生效面 = thinkflow
对齐层 + 用户 limits）。想收紧就直接写 `limits`；`dsh-stream-agent limits --set ...` 一条命令即可。

### 控制栏怎么显示

| 位置 | 数据来源 | `0` 的显示 |
|------|----------|-----------|
| "生效参数"七项 | `runtimeStatus().effective`（运行时按 cfg 如实报账；含 thinkflow 默认层） | 「不限」 |
| 压缩水位 | `runtimeStatus().compaction`（mode / highWater / lowWater / sustainedRequests / samples / lastRatio / overflows / learned*） | 默认高水位 45%，无 usage 时按估算判断 |
| 档位卡数值行 | thinkflow 对齐默认层说明（轮数不设上限） | 「不限」 |
| 降级只读视图 | 生效投影 = thinkflow 对齐层 + 用户 `limits`（loop 未接管时无 cfg 可读） | 「不限」 |

`effective` 的 7 个键：`maxSteps` / `maxInputTokens` / `peekBudgetChars` / `keepRecent` /
`maxSummaryChars`（以上来自 limits，0 = 不限）+ `compactAggressiveness` / `surfacePolicy`
（来自档位与装配，非 limits）。

---

## 7. 正常完成和异常恢复

普通正文可以直接结束回合。执行命令且未明确结束时，驱动器继续请求，将结果返回模型。`tf-final` 是可选的显式结束。任务关键词、未完成的清单项、文件状态和测试结果都不决定是否结束。

流返回 `error` 或 `aborted` 时每回合共用一次恢复机会，主动取消不会重试。无法识别的 DSML/invoke 连续最多纠正三次，协议回显连续最多纠正四次。合法工具返回结果后重新计数，包括 Shell 非零退出和句柄取回。耗尽后记录具体故障，用户侧需要兜底时仅说明本回合已中止。

## 8. 上下文开关

| 开关 | 默认 | 行为 | 设置方式 |
|---|---|---|---|
| `contextFold` | 开 | 压缩 / 效果折叠 / 段边界全部停用：`surfaceCompaction=false`、`effectElisionKeepRecent=0`、`segmentMaxChars=0`（旧内容一律不移出请求） | 终端 `f` 键 · `dsh-stream-agent fold on\|off\|toggle` · `STREAM_AGENT_CONTEXT_FOLD` · 装配 `contextFold` |
| `contextRaw` | 关 | **开启后**上下文完全不处理：折叠强制关 + span 去重关 + 效果折叠关 + 读取/回灌/原生结果/tf-code 注入截断全部为 0（内容原样进请求）。预算类 limits 仍生效 | 终端 `x` 键 · `dsh-stream-agent raw on\|off\|toggle` · `STREAM_AGENT_CONTEXT_RAW` · 装配 `contextRaw` |

旧版 `finalCheck` 已移除。控制页、CLI 和预设不再提供交付检查开关。
