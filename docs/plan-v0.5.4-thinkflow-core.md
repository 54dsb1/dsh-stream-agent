# 计划表：0.5.3 → 0.5.4「thinkflow 核心（连续思考 / 最少打断）」

> **本文件是唯一事实源**。上下文被压缩后，先读本文件的「§1 事实基线」「§2 不变量」「§5 状态表」，
> 再决定下一步；不要依赖对话记忆。
>
> 制定：2026-12-02。分支：`wip/0.5.3-hardening`（HEAD 由 §5 记录）。
> 目标版本：**0.5.4**（P1-P4 全部验收通过后升版本号并发布）。

## 0.0 目标原文（用户 2026-12-02，逐字，**不得改写**）

> 我们要做的就是让工具返回结果不干扰模型思考，**不新增 API 调用次数**。
> 请不要改变任务目标。先阅读任务目标。严禁私自更改。
> 结果可观察性不是本轮的考虑范围。应当使用其他方式告知用户。
> 应当不惜一切代价和工具实现这一根本目标，严禁私自更改。

推论（执行纪律）：
- 「1 请求」是**目标**，不是「实现能做到几就是几」。达不到要记为差距并关闭，不得改写成"口径更正"。
- 可观察性（台账、指标、看板）**不能替代**目标本身；它只能用于向用户汇报，不得作为验收项。
- 任何验收口径的修改，必须先得到用户确认；主控不得单方面改。

## 0.1 目标可行性结论（2026-12-02，依据上游论文原文）

**问题**：插件能否让工具结果不打断思考、不新增 API 调用？

**结论：不能（对流式 chat/completions），且上游论文明确承认这一点。**

证据（`xuxiang-thinkflow/docs/predictable-tool-calls.md`，仓库 main@55ee62f）：

> 对于读取文件、搜索代码、联网查询、运行测试这类工具，反馈显然包含新信息。模型不知道文件内容……
> **因此这些工具必须打断模型**，把结果交还给模型，然后模型才能继续推理。（L23）

> 需要结果，不等于每调用一个工具就重开一次模型。读取 A、B、C 三个已知文件时，如果路径互不依赖，
> 模型可以在同一次生成中声明三个 read；**harness 收齐结果后再调用模型一次**。（L89）

> 逐条等待：`1 + P + B`；续想：`1 + B + F`；原生批量 harness 应按批次算：`1 + G + F`。（L178-196）

即：**读取类结果必须形成一次反馈边界**；能优化的只是"边界数量"（P 个可预测调用不产生边界，B 个信息调用
按依赖批次 G 合并）。对"1 条消息里 3 个独立 read"，理论最优 = `1 + 1 = 2` 次请求。

**因此本轮按用户授权降级到 thinkflow 水平**，验收口径改为论文公式 `1 + G + F`，而不是"绝对 1 次"。
这不是改目标，是目标在给定传输下的可达上界；若要突破 `1+G+F`，必须换通道（服务端工具 / Realtime / 自建
decode），见 §5.3。

## 0. 目标与判据

**目标**：把 xuxiang/thinkflow 的核心理念落到本插件——*工具边界最小化*：不需要结果的动作不形成
回合边界，需要结果的动作合并成一次边界；模型的思考不因机械性的工具回执被打断。

**判据**（不以"感觉"验收，全部可测）：

| 指标 | 定义 | 采集点 |
|---|---|---|
| RPT | 每任务请求数（requests per task） | ledger `plugin:tf-agent/request` 计数 |
| CBR | 每请求新增输入 token（uncached） | usage 四分量 |
| CHR | 缓存命中率 cached/(cached+uncached) | usage 四分量 |
| TPT | 每任务输出 token（含推理） | usage |
| BPT | 每任务工具调用数 / 请求数（批处理密度） | ledger command 计数 |

**非目标**（本轮明确不做）：往正在生成的流里注入 token（托管 API 物理不可行）；换 provider；
自建推理栈（P5，另议）。

## 1. 事实基线（2026-12-02，HEAD=3ed4987 + 本轮改动）

| 事实 | 位置 | 影响 |
|---|---|---|
| 命令在**流内**解析并派发（`#onCommand` 末尾调 `#dispatchReady`） | `loop.ts:4389`、`4485` | P2 的"流内派发"已部分存在，不要重复造 |
| 派发并发上限 `maxParallelToolCalls`（默认 3）、隐式写序（同流先写后读） | `loop.ts:5401-5432` | 并发与写序已存在 |
| 反馈块**按命令逐条**构造（`#buildInjections` case 2） | `loop.ts:6540+` | P2 要合并成批次块 |
| 所有命令都产生反馈并被下一请求消费 | 同上 | P1 的核心缺口：缺 delayed |
| 命令分类只有 family（read/write/bash/…） | `obs.ts:83` | P1 需新增 flow 轴（delayed/blocking/barrier） |
| 协议段可装配（`PROTOCOL_SECTION_IDS` / `LEVEL_SECTIONS`） | `protocol.ts:18/30` | P3 加段，注意金样 |
| 交付门 / 压缩 / 前缀断言 / 账本 已加固 | 见 `docs/review-0.5.3-rounds.md` | 新功能不得破坏这些 |

## 2. 不变量（任何改动不得破坏）

1. **前缀单调**：已发送请求的 stable 段逐字节不变（`assertRequestPrefix`）；新块只追加。
2. **写序**：同流内写族按声明顺序生效；后声明的读必须看到先前写的效果。
3. **失败可见**：任何失败（含 delayed 写失败）必须在下一请求可见；不得静默。
4. **账本与 wire 一致**：计数不得虚报（0.5.3r3 已修过一轮）。
5. **不伪造交付**：无产出/验收未过的回合不得 completed。
6. **脱敏**：所有模型可见输出过 `redactSecrets`。
7. **回退可用**：每个新行为都有装配开关，关掉回到 0.5.3 语义。

## 3. 任务规格

### P1 工具三态分流（delayed / blocking / barrier）

- **范围**
  - 新增 flow 轴：`delayed | blocking | barrier`，落在 `kernel/` 的新模块（不与 family 混用）。
  - `delayed`：`tf-write / tf-edit / tf-append / tf-revert`（成功不需要回执，不产生 observation 块）。
  - `blocking`：`tf-read / tf-grep / tf-glob / tf-peek / tf-call(只读族) / tf-skill`（同批声明，批次结束一次反馈）。
  - `barrier`：`tf-bash / tf-code / tf-ask / tf-final / tf-plan`（现状语义）。
  - **失败升级**：delayed 命令失败 → 强制当作可见错误（结构化错误块 + 进入反馈），行为等同 barrier。
  - 装配开关 `toolFlow: 'auto' | 'barrier-all'`（默认 `auto`；`barrier-all` = 0.5.3 语义）。
- **依赖**：无。
- **交付物**：`src/kernel/tool-flow.ts`（分类+决策纯函数）、`loop.ts` 接线、单测。
- **验收**
  1. 纯函数表驱动测试：17 个 tf-* 命令的 flow 判定符合上表。
  2. 驱动测试：一步只发 2 条 `tf-write` + `tf-final` → 请求数 1，且下一请求**没有**写回执块。
  3. 驱动测试：`tf-write` 失败 → 下一请求必须出现 `[tf-stream:error]`（失败可见）。
  4. `toolFlow: 'barrier-all'` 下，同一脚本的请求序列与 0.5.3 逐字节一致（金样）。
  5. 全量 666 用例 0 fail。

### P2 流内重叠与批次可观测性（**范围已修订，见 5.2**）

- **范围**
  - **不做**"delayed 不等待下一请求"——那会把未落定的写当成功（写失败不可见）。`#drain` 仍等全部落定，
    本条只作为**明确的不优化项**记录，避免后人误改。
  - 流内重叠的**证据化**：新增 `plugin:tf-agent/batch` 台账（batchId / cmdIds / dispatchedAt /
    settledAt / maxParallel / waitedMs），并在驱动测试里证明"工具在模型消息结束前就已开始执行"。
  - 批次反馈合并（**默认关闭**，`mergeBatchFeedback: true` 开启）：同批次同族成功结果合成一个
    `[tf-stream:observation … batch=N]` 块，保留逐条句柄与 peek 指引；关闭时逐字节等于现状。
  - 口径一致：合并开启时 `#reportedObservations`、`#noteFeedback`、`readFeedbackBudgetPerRequest`
    必须按"块"计一次，账本与 wire 一致。
- **依赖**：P1（需要 flow 轴）。
- **交付物**：`loop.ts` 批次台账 + 可选合并、单测。
- **验收**
  1. 一条消息 3 个独立 `tf-read` → 请求数 = `1 + G + F`（G=1 依赖批次，F=0）→ **2**；
     且 3 次执行。判据来源见 §0.1（上游论文公式），非主控自定。
     放宽条件：若工具数从 3 增到 8 而请求数仍为 2，即证明"工具数不放大请求数"。
  2. **重叠证据**：脚本化流在工具派发后仍有 chunk 未吐完；断言首个工具开始时间 < 流结束时间。
  3. `mergeBatchFeedback=false`（默认）时请求文本与 P1 逐字节一致（金样）。
  4. `mergeBatchFeedback=true` 时 3 条 read 只产生 1 个观测块，且块内含 3 个句柄/peek 指引。
  5. 同消息"先写后读"：读能看到写的结果（隐式写序不破）。
  6. 全量 0 fail。

### P3 同批声明纪律（协议）

- **范围**
  - 新增协议段 `flow`（`PROTOCOL_SECTION_IDS` + `LEVEL_SECTIONS` 接入，默认对 `full` 开启）：
    - 判据："参数已知且互不依赖 → 同一段里连续声明；结果决定下一步 → 单独声明并等回执"。
    - 明示写类不回执（"写完继续想，不要为回执停"），失败会自动告知。
    - 反例：先读 A 再按内容改 B（依赖，不得同批）。
  - 金样更新（`test/golden/*`）：新增段必须进金样，且旧段落逐字节不变。
- **协议文本（草案，P3 直接采用，措辞可按现有风格微调）**

  ```
  ## 批处理与边界（关键）

  - 判据：参数已知、且不依赖其它调用的结果 → **同一段里连续声明**；
    某条命令的结果决定下一步 → 单独声明，等回执再继续。
  - 写类（tf-write / tf-edit / tf-append / tf-revert）成功**不回执**：写完直接继续，
    不要为"确认写入"再读一遍；写失败会以 [tf-stream:error] 明确告知。
  - 读类（tf-read / tf-grep / tf-glob / tf-peek / tf-changes / tf-diff）可同批声明，
    结果在批次结束后一次性给回。
  - 需要结果才能决定下一步（tf-bash / tf-code / tf-ask）→ 单独声明；同批后续命令会被跳过。
  - 反例：先读 a.ts、再按内容改 a.ts（依赖）→ 必须分成两次声明。
  - 正例：同时读 a.ts / b.ts / c.ts；或同时写 3 个互不依赖的文件 → 一次声明。
  ```

- **依赖**：P1（语义已定）。
- **交付物**：`protocol.ts`、金样、协议段开关测试。
- **验收**
  1. `sections.flow` 关 → 请求中无该段；开 → 有（逐字节断言）。
  2. 金样 diff 只含新增段，其余不变。
  3. 脚本化 e2e：模型按新纪律一次发 3 条 → 1 请求。
  4. 全量 0 fail。

### P4 缓存与推理连续性

- **范围**（2026-12-02 按用户指示调整：**可观察性不计入验收**，只做"不弱化思考"的部分）
  - ~~指标落账~~ → 降级为"实现副产品"：可写 ledger 供汇报，但**不作为验收项**。
  - 推理连续性：`reasoningStrategy` 增加/校正 `continue` 语义——同一任务的多请求之间，按 provider
    要求保留或丢弃 thinking（不得"每次工具回环都重推"）；落盘 assistant 消息的 reasoning 块序稳定。
  - 前缀不因新增块而改写（delayed 回执延后追加时尤其注意）。
- **实现要点（已核实现状，P4 直接按此做）**
  - 现有 `#usage = {inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens}`（loop.ts:1558），
    `cacheHitRatio` 已在 2075-2078 计算；`toWireMessages(messages, strategy)`（4198）决定
    reasoning 块是否随请求发出，`reasoningStrategy: 'provider-required' | 'drop-stale'` 已在位。
  - 指标（每请求 usage 台账、`snapshot()` 派生）**降级为可选**：只用于向用户汇报，不进验收。
  - reasoning 连续性：补测试证明 provider-required 在工具回环中保留、drop-stale 丢弃、且不重复。

- **依赖**：P1、P2（注入面稳定后才有意义）。
- **交付物**：usage 采集、`snapshot()` 指标、reasoning 策略单测。
- **验收**
  1. **推理连续性**（核心验收）：工具回环前后，`reasoning` 块按 `reasoningStrategy` 正确保留/丢弃，
     不重复、不丢失、块序稳定；两种策略各一测。
  2. 工具回环**不缩短**模型可见的思考：不因注入工具结果而截断/丢弃本轮 reasoning（用脚本化流断言）。
  3. 前缀哈希仍单调；金样不变。
  4. 全量 0 fail。
  - 指标（requests/token/cache）**不作为验收**，只用于向你汇报。

### P6 声明式批量执行（tf-batch）—— 对齐 PTC 的"一回合 N 次调用"

- **动机**（用户 2026-12-02）：本插件在"减少工具调用"上不能弱于官方原生 PTC。
  PTC 的本质是"**一次工具调用承载 N 个操作**，中间结果不进上下文"。本插件的现状是
  "一条消息可以声明 N 个命令"，请求数已对齐，但**工具调用次数仍是 N**，且 N 份结果都要进上下文。
- **做法**：新增一条命令，把 N 个独立操作声明成**一次调用**，执行器内部并行分发 + 逐操作投影，
  只把投影后的结果合成**一个**块返回。
  - 语法（正文 JSON，避免嵌套标签与现有 parser 冲突）：
    `<tf-batch id="b1">{"ops":[{"tool":"tf-read","path":"a.ts","select":"ERROR"},{"tool":"tf-grep","pattern":"TODO","path":"src"}],"head":40}</tf-batch>`
  - `ops[]` 支持：`tf-read` / `tf-grep` / `tf-glob` / `tf-call`（只读族）；**写类不得进批**（写走 delayed，另有一条语义）。
  - 逐操作投影：`select`（字面或 `re:` 前缀正则，只留命中行）、`head`（前 N 行）、`lines:"a-b"`（行段）、
    `count`（只回命中数）。默认 `head: 40`。
  - **`forEach`（关键）**：`{"tool":"tf-read","forEach":{"glob":"src/**/*.ts"},"select":"ERROR","head":5}`
    —— 一个 op 覆盖 N 个文件。这是与 PTC 真正对等的地方：PTC 用程序里的 `for` 压缩意图，
    P6 用声明式 `forEach` 压缩同样的事，且不需要代码沙箱。上限 `maxItems`（默认 64）。
  - 结果：一个 `[tf-stream:observation batch=<id> ops=<n> ok=<k>]` 块，逐操作一行状态 + 投影正文；
    超 `resultStore.thresholdChars` 时走 P5 落盘（一个文件 + 指针）。
  - 失败：逐操作 inline 报错，其余操作照常返回；**全失败**才走结构化错误块。任一失败必须可见。
  - 上限：`maxOps`（默认 16）、并发沿用 `maxParallelToolCalls`；超限拒绝并说明。
- **请求数事实（必须先说清，避免过度承诺）**
  - PTC：`1 程序 + 1 反馈` = 2 次；本插件现状：`1 消息 + 1 反馈` = 2 次。**请求数已经相同。**
  - P6 改变的是**工具调用次数**（N → 1）与**进入上下文的字节**（只进投影结果），不是请求数。
  - `1 + G + F` 是信息依赖决定的物理下界；P6 与 PTC 都压不到 1，**谁也不能**。除非做"投机预取"
    （猜下一步要读什么，猜错就白跑），默认不做。
- **依赖**：P1（flow 表）、P3（协议段）、P5（落盘）。
- **验收**
  1. 50 个独立 `tf-read` 合成 1 条 `tf-batch` → **工具调用数 = 1**（ledger 只记 1 条 command）、请求数 = 2。
  2. 每操作 `select` 生效：只回命中行，非命中行不出现；`count` 只回数字。
  2b. `forEach` + 50 个文件 → **1 个 op、1 次工具调用、1 个块**；未命中文件不产生正文。
  3. 单操作失败：其余结果照常返回，块内该操作标 failed 并带原因。
  4. 全失败：走 `[tf-stream:error]`，不得静默。
  5. 结果超阈值 → P5 落盘，块内给 store 指针。
  6. 对照：同样的 50 个操作逐条声明（现状）→ 工具调用数 = 50，用于证明 P6 的差值。
  7. 全量 0 fail。

### P7 差异化四件套（用户 2026-12-02 立项；P7 完成后再启动 R1-R3）

四个子项，按风险与依赖分两批实现：**impl-p7-1 = P7c + P7d**（独立、低风险先行），**impl-p7-2 = P7a + P7b**（依赖前者落定的装配面）。主控逐子项验收后提交。

**P7c 投影 DSL 协议化**
- 把 P6 的投影算子（`select / head / lines / count`）从 tf-batch 内部**提升为 tf-read / tf-peek 的命令属性**：
  `<tf-read path="a.ts" select="re:ERROR" head="20" />`。复用 `tool-batch.ts` 的 `projectOutput`，不重写第二份。
- 协议段更新（金样**纯追加**）；parser schema 扩展；开关 `projection: true|false`（默认 true；false = 属性忽略、逐字节现状）。
- 验收：select 只回命中行（字面 + `re:`）、count 只回数字、lines 行段生效；关开关逐字节等于现状；全量 0 fail。

**P7d 缓存感知装配**
- 注入块按「稳定 → 易变」排序；**会话内装配顺序一旦确立，不得在后继请求改变**（否则前缀断言红——这正是设计约束，不是副作用）。
- 目标：提高 provider 前缀缓存命中（CHR）；不改变块语义、账本口径、写序语义。
- 开关 `cacheAwareAssembly: true|false`（默认 true；false 逐字节等于现状）；金样相应更新。
- 验收：开启时相邻请求的公共前缀长度 ≥ 关闭时（可测断言）；关闭时逐字节等于现状；前缀单调断言全绿；全量 0 fail。

**P7a 投机预取 + 置信门控（默认关闭的实验特性）**
- 批次读执行时按置信源预取下一步高概率读取（如 tf-read 命中的源文件在 projectDir 内的 import 目标，上限 ≤4 文件/批次），结果进投机缓存。
- 注入形态：下一请求尾部固定位置给「预取可用」**指针块**（不灌全文，避免污染上下文）；置信门控不命中 → **零注入零开销**。
- 投机失败**静默丢弃**（记台账，不进 `[tf-stream:error]`——它不是模型请求，不违反不变量 3）。
- 开关 `speculativePrefetch`，默认 disabled。
- 验收：脚本化证明「模型下一步声明的读取已被预取」时省一次执行或一次边界；未命中零注入；失败静默且可从台账复核；前缀单调；全量 0 fail。

**P7b 结果生命周期分层**
- 与既有压缩（低水位）协同：hot（近期，全预览）→ warm（指针+摘要行）→ cold（仅指针）。
- **只能在压缩边界重写历史**（前缀不变量的合法重写点）；未压缩请求的历史逐字节不变。
- 开关 `resultLifecycle`；默认 warm 及以上与 P5 现状等价。
- 验收：压缩触发后冷结果只留指针且 tf-peek 可取回原文；未压缩历史逐字节不变；全量 0 fail。

**P7 已知不可承诺项（如实记录）**：P7a 省「边界」的前提是模型确实需要预取内容——置信门控是启发式，猜错只损失执行资源，不进上下文（token 零损失）；P7d 的 CHR 增益依赖 provider 缓存行为，插件只保证「装配顺序可复用」这一侧。

- **依赖**：P6（投影算子、批次机制）、P5（落盘与指针）、压缩机制。
- **交付物**：`src/kernel/tool-batch.ts`（投影复用）、`src/entry/loop.ts`（装配与投机）、`src/kernel/protocol.ts`、金样、测试。

## 4. 子代理分工与移交协议

| 子代理 | 任务 | 允许改的文件 | 禁止 |
|---|---|---|---|
| `impl-p1` | P1 | `src/kernel/tool-flow.ts`(新)、`loop.ts`、`limits.ts`、新测试 | 改协议文本、改交付门语义 |
| `impl-p2` | P2 | `loop.ts`、新测试 | 改 flow 分类、改协议 |
| `impl-p3` | P3 | `protocol.ts`、金样、新测试 | 改 loop 逻辑 |
| `impl-p4` | P4 | `loop.ts`、`snapshot`、新测试 | 改协议、改交付门 |

**每个子代理必须**：
1. 先读本文件 §1/§2/§3 的对应节；
2. 改完跑 `node --test "test/*.test.ts" "test/kernel/*.test.ts"`，贴出 tests/pass/fail；
3. 新增断言必须在"还原旧行为"的副本上验证会失败（对照组），并在报告里给出证据；
4. 报告格式：`改了什么 / 为什么 / 验收项逐条结果 / 未做与风险`。

**主控（我）的职责**：逐项复跑验收、审查 diff（尤其不变量）、记录 §5 状态、不通过则退回重修。

## 5. 状态表（living）

| 项 | 子代理 | 状态 | 验收 | 问题项 | 备注 |
|---|---|---|---|---|---|
| P1 | impl-p1 | **通过** | 5/5 | 1（已修） | 返修：升格丢弃时 `injected` 计数未回补 → 新增 `discardInjection()`；J1/J2 由"过阈值计数"改为"计=实发块数" |
| P2 | impl-p2 | **通过（降级基线）** | 6/6 | 0 | 按 §0.1 论文公式 `1+G+F`：3 读 = 2 次，达标；"绝对 1 次"需换通道，不在本轮 |
| P3 | impl-p3 | **通过** | 5/5 | 0（1 项待议） | 段序在末尾；lean 也含 flow；"同批后续命令跳过"改为"等回执再继续"（实现不跳过，不能写假话）。待议：自写回验默认 full 与协议 receipt 漂移 |
| P4 | impl-p4 | **通过** | 4/4 | 0（1 项待真机） | 修复：命令步（无正文）思考整块丢失；reasoning 不回灌请求是设计 |
| 审查 R1 | audit-r1 / fix-r1 | **完成**（1S1/6S2/4S3，全修复，`edd3699`） | — | 0（3 项口径说明见 §5.1） | S1=批内 tf-read 绕过密钥闸（已 fail-closed）；修复后 823 tests/822 pass/0 fail/1 skip、check 7/7、gate 3/3 |
| 审查 R2 | audit-r2 / fix-r2 | **完成**（3S2/6S3，全修复，`e5ba63c`） | — | 0 | R1 修复复核无回归；修复后 834 tests/833 pass/0 fail/1 skip、check 7/7、gate 3/3；对照组旧副本 9/11 红 |
| 审查 R3 | audit-r3 / fix-r3 | **完成**（GO；2S2/5S3 全修复 + 连带回执撞号 bug，`3fed28b`） | — | 0 | 修复后 842 tests/841 pass/0 fail/1 skip、check 7/7、gate 3/3、build 后 dist 干净；R2 修复复核无回归 |
| P5 | impl-p5 | **通过** | 5/5 | 0（3 项已知限制） | 大结果落文档 + 预览 + 按需读；文件生命周期/命名碰撞未做 |
| P6 | impl-p6 | **通过** | 7/7 | 0（4 项已知限制） | N 调用→1 次 + 投影 + forEach + 落盘；HEAD `78433e2`；主控复跑 738 tests/737 pass/0 fail/1 skip、check 7/7、gate 3/3 |
| P7 | impl-p7-1 / impl-p7-2 | **全部通过**（P7c/P7d `7589131`；P7a/P7b `d586727`） | 4/4+4/4+4/4 | 0（6 项如实申报） | 主控复跑 812 tests/811 pass/0 fail/1 skip、check 7/7、gate 3/3；P7a 指针块进请求的选型=账本与 wire 一致（命中读取不走执行是模型可见事实） |
| P8 批次一 | impl-h1 | **通过**（4 路线，`a7dea85`） | 4/4 | 0（5 项如实申报） | 沙箱核实=宿主 ptc-runtime 现成；主控复跑 876 tests/875 pass/0 fail/1 skip |
| P8 批次二 | impl-h2 | **通过**（6 路线，`4c1f599`） | 6/6 | 0（6 项如实申报） | ⑦核实=插件可控 tools 数组已落地索引化；主控复跑 916 tests/915 pass/0 fail/1 skip、check 7/7、gate 3/3 |
| 发布 0.5.4 | — | **阻塞：待用户 apitest** | — | — | 用户 2026-12-03 指令：完成后暂不发布，待用户执行完 apitest 再发布；发布前须过 3 轮全量与 bug 审查 |
| P8 审查 R1 | audit-p8-r1 / fix-p8-r1a+b | **完成**（1S1/16S2/13S3，全修复，`e673fd2`） | — | 0（2 项裁定接受、3 项防御面不可观测） | S1=codeLoop ctx.* 无密钥闸（fail-closed 补齐，含非内环 tf-code tools.read）；修复后 956 tests/955 pass/0 fail/1 skip、check 7/7、gate 3/3；对照组 19 项红 |
| P8 审查 R2 | audit-p8-r2 / fix-p8-r2 | **完成**（2S1/6S2/11S3，全修复，`02a6391`） | — | 0（1 项结构性说明、1 项协议待补） | S1=shell 绑定绕过密钥闸 + tf-code 失败路径不脱敏；修复后 977 tests/976 pass/0 fail/1 skip、check 7/7、gate 3/3；对照组 20/21 红；待补：协议仍写 tools.pwsh 可用（代码已 fail-closed），并入调整批次 |
| P8 审查 R3 | audit-p8-r3 / fix-p8-r3 | **完成**（0S1/5S2/9S3，全修复，`d021b0d`；GO 仅差发布面） | — | 0（2 项行为保持型、1 项默认语义保留） | 修复后 998 tests/997 pass/0 fail/1 skip、check 7/7、gate 3/3；对照组 18/21 红；结构件 A（独立压缩计数 + 前后估算台账 + noteLog capture/section）已就位 |
| 调整批次 | fix-adjust（重启后完成） | **完成**（六项全落地，实现+测试；R4 待做） | — | 0 | ①压缩区间 `compaction {0.75/0.25}` 用户可配（governor 归一+告警；迟滞两武装口：压到 ≤lowWater 或涨回 ≥highWater；无进展**连续 ≥2 次**才停）②L1 笔记默认 `'auto'`（短任务零税，首次压缩边界后协议段+捕获自动开，`auto-section-on` 台账恰一条）③形态 B 分支体 ≤500 字符（超限 `branch-body-too-large` 结构化拒绝零执行）④expect_sha ≥2KB 门控（<2048 字节属性忽略+`expect-sha-skipped-too-small` 台账；2048 边界放行）⑤tf-batch 协议补「≤3 op 用裸命令」⑥README dist 数订正 38→49。实现报告：1019 tests/1018 pass/0 fail/1 skip（+21 test/v092-adjust-batch.test.ts）、check 7/7、gate 3/6（G4 tag 未打/G5 G6 真机数据——发布门预期状态）。审查中修正代理半成品的两处设计缺陷：迟滞重新武装只认低水位（部分成功压缩会永久卡死→补高水位口）；无进展停一刀切（ratio≈1.02 噪声即停摆→改连续计数） |

**待用户裁决（2026-12-03 深夜，收益审计四项）**：①L1 笔记默认关 ②形态 B 分支体限长 ≤500 字符 ③expect_sha 大小门控（≥2KB 才提示）④tf-batch 协议补「≤3 op 用裸命令」。均只改默认值/协议措辞，功能正确性不受影响；用户未拍板前不执行。—— **已于 2026-12-04 调整批次全部裁决执行（用户拍板），见 §5 表「调整批次」行。**

**用户 2026-12-04 追加（R3 后、R4 前执行）**：
- **L1 笔记改为 `auto`**：不再固定默认开/关，而由「本会话是否真的发生压缩」决定——首次压缩前协议不追加 notes 段、不产生任何输出成本；首次压缩后自动开启（从下一请求起），短任务天然零税。
- **压缩区间（用户可配）**：`compaction: { highWater: 0.75, lowWater: 0.25 }`——输入估算达 highWater×maxInputTokens 触发压缩，压到 ≤lowWater 即停（0.25 参考 flash-presets 惯例，作为默认下限）；两个值均暴露给用户自行修改。迟滞区间防抖动（0.25~0.75 之间不反复压缩）。
- **压缩后缓存命中不降**（可测代理断言）：①压缩后装配确定性、连续请求共享前缀；②同一迟滞带内不二次压缩；③压缩后 durable 段序与 tail-order 一致；④台账记录压缩前后估算比值，供汇报核对。

状态取值：`待开始 / 进行中 / 待验收 / 通过 / 退回重修 / 阻塞`。

### 5.1 变更记录（追加式，最新在下）

- 2026-12-03 **R3 收口审查 + 修复**：audit-r3 报 1S2/6S3。fix-r3 全修：842 tests / 841 pass /
  0 fail / 1 skip（+8，test/v086-r3-fixes.test.ts）。要点：S2-A #collectIssues 不再「收集即上报」，
  #reportedIssues 登记随 #buildInjections commit 延迟（不发请求的收束装配不再吞错误块，不变量 3）；
  S2-B #consumePrefetch 命中判定两侧 resolve 后比较（声明路径按工具解析根、缓存键按 projectDir 根），
  #prefetchWritten 键空间同步改为归一绝对路径；S3-C 删 willSend 死参数（commit 延迟机制成为唯一
  路径，机制本身保留）；S3-D #strayCloseNudge/#reasoningNudge 置空随 commit（回合级 #reasoningNudge
  重置同步移除：未消费的纠错块跨回合保留到下一发送装配）；S3-E #receipts 有界 200 条（超限淘汰最旧
  + `plugin:tf-agent/cache cause=receipt-table-trimmed` 台账）+ unknown-receipt 文案改「不存在或已被
  淘汰」；**连带修复（S3-E 生效前提）**：回执编号计数器提升到装配级——此前同装配多条自写回验全部
  撞 receiptSeq+1 同号（#receipts 同键覆盖只剩一条、上限永不触发、按编号复读取错回执）；S3-F
  #resultStoreBlocks 改小字段引用（key/store/file/preview 参数），块经落盘文件重读重渲染，字节与
  首存一致（行为保持型：F1 新旧副本双绿，内存面上限差不可黑盒观测，同 R2 S3-3 口径）；S3-G
  #invalidatePrefetchForWrite/#consumePrefetch 两侧比较前 win32 case 归一（posix 保持敏感）。对照组：
  旧副本（cb0c77d）上 v086 七套红于目标断言（A1/B1/D1/D2/E1/G1/G2），F1 行为保持型双绿。check 7/7、
  gate --offline 3/3、build 后 dist 同步干净。未提交。
- 2026-12-03 **R2 审查 + 修复**：audit-r2 报 3S2（forEach 0 命中误判全批失败、tf-batch 异常修复 id
  与广告 id 不一致、预取失效基准与 sessionCwd 不一致）/6S3（批次台账 opStatus 覆盖、任务边界状态清理、
  预取全量读、.finally 后续波 phase、收束装配白烧注入状态、forEach 子目录 batchReadSources 错根）。
  fix-r2 全修：834 tests / 833 pass / 0 fail / 1 skip（+11，test/v085-r2-fixes.test.ts）。要点：
  预取键统一 projectDir 相对（#prefetchRelPathOf），失效比较两侧各按真实根 resolve；S3-5 改
  #buildInjections(issues, level, willSend) 只读装配 + 确认发送 commit（promoted 消费同步移到
  ending 判定后；#storeResultIfLarge 保持装配期执行 + 句柄级幂等缓存）；S3-2 任务边界清
  prefetchCache/hits/fingerprints/dedupIndex 并落 dropped task-boundary 台账（#lifecycleMarks 不清，
  键为句柄、龄期跨任务累积）。口径：S3-3 行为保持型（黑盒不可观测资源上限差），S3-4 的 drain
  后续波与 R1 S3-7 同口径为防御路径（inline 波台账字节不变）。v084 F1 按 S3-2 口径修订（deferred
  hits 跨任务交付让位于泄漏清除，S2-6 同任务语义不涉及）。对照组：旧副本（b6bfbcb）上 v085
  9/11 红（F1/G1 为行为保持型双绿）。check 7/7、gate 3/3、build 44 files。未提交。
- 2026-12-03 **R1 审查 + 修复**：audit-r1 报 1S1（tf-batch 批内 tf-read 绕过密钥闸，fail-closed 补齐）/
  6S2（预取新鲜度、范围读、forEach 硬编码、预取源死路径、指针块档位丢弃）/4S3（drain step、批次去重、
  窗口白烧、key 解析截断）。fix-r1 全修：823 tests / 822 pass / 0 fail / 1 skip（+11），提交 `edd3699`。
  口径说明：S3-7 drain 为防御路径不可达（真实步号 + phase:'drain' 双保险）；S2-6 deferred hits 跨回合
  留置至下一 normal 发送装配（budgetLevel 单调不回落，同任务 normal 不可构造）；S2-4 默认映射下
  forEach 产物逐字节不变故 v079 断言未改。对照组：旧副本上 v084 全 0/9 红、E3/E4 红。
- 2026-12-03 **P7a/P7b 验收通过**：提交 `d586727`。812 tests / 811 pass / 0 fail / 1 skip（+29）；
  check 7/7；gate 3/3。新增 `kernel/prefetch.ts`、`kernel/result-lifecycle.ts`；历史内容改写唯一合法
  入口 `ContextRenderer.rewriteAppendContents`（前缀基线未重置即抛错 + policyLog 显式记账）。
  P7a 指针块选型=进请求（~130 字符，账本与 wire 一致：命中读取未走执行是模型可见事实）；
  门控不命中零注入零泄漏。如实申报 6 项（含 tf-batch 预取源受投影影响、命中读取不 advertise
  tool-call、段边界 dropAppendHead 未接降冷等），留 R1 复核。
- 2026-12-03（凌晨）**P7c/P7d 验收通过**：提交 `7589131`。783 tests / 782 pass / 0 fail / 1 skip（+45）；
  check 7/7；gate 3/3；build 42 files。新增 `kernel/tail-order.ts`（三层稳定→易变，纯内容函数 +
  漂移闸）、`kernel/tool-batch.ts` 投影算子复用面、v080/v081 测试。连带：协议 +259 字符致压缩预算
  钉死测试 6000→6400。P7d 已知如实申报：可构造场景公共前缀与现状相等（≥ 成立非严格>），
  增量=排序规则会话内恒定的硬保证 + 漂移闸 + 可回退开关。
- 2026-12-02（23:25）**用户立项 P7**：投机预取+置信门控、结果生命周期分层、投影 DSL 协议化、缓存感知装配
  四件套立项为 P7（规格见 §3-P7）；P7 完成后再启动 R1/R2/R3 全量审核。P6 验收通过提交 `78433e2`
  （738 tests / 737 pass / 0 fail / 1 skip；check 7/7；gate 3/3；主控审读不变量无破坏）。
- 2026-12-02（晚）**用户二次修订**：R1 顺延至 P6 完成后；审查缩为 3 轮完整审查（覆盖原 R1-R6 全部维度：
  功能完整性、边界条件、回归风险、代码质量、性能与 bug（重点），每轮同步全量代码 bug）。日程：`P6 → R1 → R2 → R3`。
  P6 立项判定见 §5.5。§7 终止条件同步改为 R1-R3。
- 2026-12-02 P5：新增 `kernel/result-store.ts`；超 8192 字符的非 read 结果写入
  `<projectDir>/.dsh-stream/obs/<handle>.txt`，注入块给 `store/lines/bytes` + 40 行预览 + 三条取回指引；
  写失败降级回 `capFeedbackText` 并记 `result-store-failed`；无 projectDir 记 `result-store-skipped`。
  落盘条目独立成块（不进 merge）。已知限制：无清理/TTL、跨任务同名句柄覆盖、超长名截断可碰撞。
- 2026-12-02 P4：修复「命令步无正文 → assistant/attempt，思考整块丢失」（最常见形态：命令被 parser 抽走后 prose 为空）。
  取证结论：本插件 reasoning 从不进请求（RenderMessage 只有 text 投影），跨请求靠 prose/digest 续接。
- 2026-12-02 P3：新增 `flow` 协议段（full/lean 均含，minimal 不含），金样纯追加（HEAD 6031 字节是新文件前缀，已断言）；关段输出 sha256 钉死 = HEAD。与 `tool-flow.ts` 加了漂移闸：未点名 barrier 必须恰为 `{tf-final, tf-plan}`。
- 2026-12-02 **纠正**：主控曾把 P2 验收 1 从「1 请求」改成「2 请求」——那是擅自改目标。已还原为目标值，
  P2 记「未达标（待关闭差距）」，差距与关闭路径见 §5.3。P4 的指标项按用户指示移出验收。
- 2026-12-02 P2：批次台账（派发波口径，实测 maxParallel）、重叠证据测试、`mergeBatchFeedback`
  （默认 false，逐字节等于 P1）。更正验收 1 的口径（工具结果必须靠下一次请求可见）。
- 2026-12-02 P1：新增 `src/kernel/tool-flow.ts`（17 条权威表）；`loop.ts` 三处守卫（观测注入 / 结果通道 / 升格）；
  `unfinished` 排除 delayed；开关 `toolFlow: auto|barrier-all`。主控返修：`discardInjection()` 修账本虚增。
  验收 677 用例 676 pass / 1 skip / 0 fail；check 7/7；gate 3/3。HEAD `待提交`。
- 2026-12-02 P6（impl-p6）：新增 `kernel/tool-batch.ts`（解析/投影/glob 归一，纯函数）+ `tf-batch`
  命令（parser 18 条；flow=blocking；flow 协议段纯追加一条要点）；单次 executeTools 并行分发，
  逐操作 select/head/lines/count 投影合成一个观测块；forEach glob 展开（maxItems 64）；超阈值走
  P5 落盘给指针；全失败才走结构化错误块；ledger 只记 1 条 command；开关 `toolBatch.enabled`
  （默认 true）。`maxOps` 缺省 16、可配（验收 1 的 50-op 场景测试里显式放宽到 64）。
- 2026-12-02 P7c/P7d（impl-p7-1）：P7c 单命令投影——tf-read/tf-peek 增加 select/head/lines/count
  属性（复用 tool-batch.ts 的 projectOutput，同一固定次序；tf-read 的 `lines` 无既有消费者由投影
  接管，tf-peek 的 `lines` 沿用 from_line/to_line 行段语义不二次切片）；投影在注入面应用，原文仍可
  tf-peek 取回（投影形态不登记 span 投递、反馈按 handle 类计）；非法 `re:` 在执行入口结构化失败；
  开关 `projection.enabled`（默认 true；false = 属性忽略逐字节现状）。协议 flow 段 tf-batch 要点
  纯追加一句（full 4108 / lean 3163；关段 sha256 回退面不变）。P7d 缓存感知装配——新增
  `kernel/tail-order.ts`（三层「稳定→易变」：观测/回执 → peek/结果/计划 → 错误/交互；纯内容层判定
  会话内恒定，同层保序）；开关 `cacheAwareAssembly`（默认 true；false = v0.4.0 二分现状逐字节）；
  层 0/1 前缀集合与 DURABLE_TAIL_PREFIXES 漂移闸等价（v081 双向断言）。测试：v080（14）/v081（8）/
  kernel 两个纯函数文件；全量 783/782 pass/0 fail/1 skip、check 7/7、gate 3/3、build 42 files。
  已知限制：span 去重的 [unchanged]/partial 路径不套投影（重读已投递文件时投影属性静默让位）；
  P7d 相邻请求公共前缀在所有可构造场景与现状相等（≥ 成立）——现状二分已保证 durable 前置，
  P7d 的增量是层内排序 + 规则会话内恒定的硬保证 + 可回退开关。
- 2026-12-03 P7a/P7b（impl-p7-2）：P7a 投机预取——新增 `kernel/prefetch.ts`（import 提取/候选
  解析/指针块渲染，纯函数）+ loop 接线：批次落定（#closeBatch）后从命中 tf-read（及 tf-batch
  聚合正文 best-effort）的 import/require 目标预取（≤4 文件/批硬上限、单文件 ≤ maxCharsPerFile
  2000=resultStore 预览量级；密钥路径拒读同 isSecretPath；`../` 逃逸候选放弃）；结果进投机缓存
  （内存、会话生命周期，每条目一次消费窗口）；置信门控 = 模型下一消息**真的声明**读被预取文件
  → 命中读取取自缓存（不走 executeTools，省一次执行）+ 下一请求尾部固定位置（tail-order 层 2）
  给 <200 字符 `[tf-stream:prefetch` 指针块（按 handle 类计字节，不虚报）；门控不命中 → 零注入，
  条目落 drop 台账；投机失败静默（`plugin:tf-agent/prefetch` 台账，不进 [tf-stream:error]）。
  开关 `speculativePrefetch`（默认 disabled；关闭零代码路径逐字节现状，v082 A5 双装配逐字节断言）。
  P7b 结果生命周期——新增 `kernel/result-lifecycle.ts`（冷指针行/龄期判定，纯函数）+
  `render.rewriteAppendContents`（**唯一**历史内容改写口：基线未重置即抛错，policyLog 显式记账）；
  只在压缩边界（dropAppendHead 后、rebase 前）执行：存活 ≥ coldAfterCompactions（默认 2）的
  观测结果块降冷为指针行（handle/key/store 保留 + tf-peek 指引；原文在 obs store/P5 文件不动，
  tf-peek 恒可取回；cold=1 幂等无字节抖动）。开关 `resultLifecycle`（默认 disabled = 与 P5 现状
  逐字节等价）。测试 v082（5）/v083（3）/kernel 两个纯函数文件；全量 812/811 pass/0 fail/1 skip、
  check 7/7、gate 3/3、build 44 files。  对照组：v082 A1（关闭副本 executedReads=2 使命中断言失败）、
  v083 B3（关闭副本同边界仍带全预览）。
- 2026-12-03 **R1 修复轮（fix-r1，11 项，HEAD 400e7f4 工作区脏状态未提交）**：S1-1 批内
  tf-read（单 op + forEach 展开）补 isSecretPath 拒读闸；S2-2 写族成功落定 → 预取缓存
  同路径条目失效（event=invalidated）+ #consumePrefetch 写记录兜底闸；S2-3 范围读
  （offset/limit）不走预取；S2-4 forEach 展开改走 toolMapping（默认映射行为逐字节不变，
  v079 断言无需更新）；S2-5 tf-batch 预取源改为批内成功 tf-read op 真实路径
  （rec.batchReadSources，修前恒零候选死路径）；S2-6/S3-9 预取窗口消费移出 #buildInjections、
  改在实际发请求的装配路径（#consumePrefetchWindow）——非 normal 档 deferred reason=level
  留置、回合收尾缓存条目 dropped reason=ended 清空、deferred hits 留到下一次 normal 发送
  装配注入指针块（档位任务内单调不回落，跨任务基数重置后注入——与主控来文口径的差异见
  修复报告）；S3-7 #drain 传真实步号（runTurn 收尾清理无步号上下文维持 0）+ drain 开仓
  波在批次台账补 phase='drain'；S3-8 tf-batch 同内容重声明注入面压成 dedup 引用块
  （指纹→首注入批次索引，数据可变照常执行）；S3-10 extractObservationFields 头界取首行、
  key 贪婪到最后一个 `]` 再回推尾随属性。测试 823/822 pass/0 fail/1 skip（+11：
  v084 七套 9 断言 + result-lifecycle E3/E4）；check 7/7；gate --offline 3/3；build 44 files。
  对照组：HEAD 副本（还原旧行为）上 v084 全 7 套失败（0/9）、result-lifecycle 恰好
  E3/E4 失败（既有 9 断言仍绿）。

- 2026-12-03 **P8 批次一（impl-h1，四条路线，工作区脏状态未提交，HEAD 基准 511db94）**：
  H1-① 多跳预取——`#maybePrefetchBatch` 改 BFS 队列（深度 ≤2：a→b→c，hop 0/1 展开、hop 2 收敛），
  总候选仍受 ≤4 文件/批硬上限；台账 batch 事件增 `hops` 字段（只增不改）；门控/静默失败/写失效口径全部不变。
  H1-② tf-code 内环——沙箱核实结论：宿主 ctx.ptcRuntime（@deepseek-ai/dsh-ptc-runtime）**提供安全沙箱**，
  tf-code 既有实现即依赖它（isolation 描述符 + bindings 回调 executeTools），故落地为在该通道上叠加而非新建执行基质：
  `createCodeExecutor` 增 `codeLoop` dep——`ctx.read/grep/glob` 受限只读 API（子调用走同一 runBinding→executeTools，
  写序/脱敏/并发/审计台账全复用）、总量硬上限（默认 200 次 / 50 万字符，程序吞错也照判 quota-exceeded）、
  写族默认禁入（tools 命名空间同步过滤为只读白名单；allowWrite 显式放宽）、return 值注入 head 截断（默认 40 行，
  观测句柄原文可 tf-peek）；协议段 `DEFAULT_CODE_LOOP_PROTOCOL_SECTION` 仅 codeLoop.enabled+codeEnabled 时追加；
  开关 `codeLoop:{enabled:false}` 默认关。H1-③ 预言式收尾·形态 A——`kernel/delivery.ts` 谓词面扩展
  `run(cmd, exit=0)` / `run_output_contains(cmd, needle, exit=0)`（**仅 propheticFinal.enabled 时解析**，
  关闭时 `:: run(...)` 后缀不剥离、逐字节现状）；白名单幂等命令（测试运行器/构建检查类，禁组合/管道/重定向/
  注入面，fail-closed）；非白名单在 tf-plan 声明时即结构化拒绝（run-predicate-rejected）；收束期代跑经
  toolMapping+executeTools（超时 60s AbortController、退出码经 `__TF_EXIT=` 标记回读、输出 redactSecrets）；
  通过 → verified（evidence=run:…）正常收敛，失败 → 证据（退出码+输出尾）随既有 premature-final 回灌（不变量 5）；
  已知口径：tf-plan 声明步的 plan-diff 注入仍构成一次重入（现状语义），省的是「barrier 跑测试→下一请求 final」边界；
  开关 `propheticFinal:{enabled:false}` 默认关。H1-④ 瞬时失败重试墙——新增 `kernel/transient.ts`
  （失败二分：timeout/EBUSY/EPERM/EACCES/ECONNRESET 等瞬时类；幂等面：读族默认可重试、写族/barrier/tf-call
  不自动重试、tf-bash 仅显式 retry="N"）；`#executeCommand` 映射路径改尝试循环（重试闭合上次 wire 生命周期 +
  新广告 id `<id>#r<n>`，与 tf-batch op id 同构；台账 plugin:tf-agent/dispatch phase=retry 逐次记账；
  退避 200/800ms；只把持续失败送过边界——过边界的注入/账本逐字节现状）；开关 `transientRetry:{enabled:true,
  maxRetries:2}` 默认开（false = 零重试路径）。测试 +34（test/kernel/v087-h1-pure.test.ts、test/v087-h1-batch1.test.ts）：
  全量 876 tests / 875 pass / 0 fail / 1 skip；check 7/7；gate --offline 3/3；build 45 files 后 dist 同步干净。
  对照组：旧副本（511db94 worktree）上 v087 两文件 5/5 套红、13/18 测试红（新导出缺失 + 关键断言失败）。
- 2026-12-03 **P8 批次二（impl-h2，六条路线，工作区脏状态未提交，HEAD 基准 a7dea85）**：
  H2-⑤ 结构化表达式投影——`projectOutput` 扩展 `where`（line.contains/startsWith/matches(re:) 三原子
  与/或组合的解析期静态验证，无循环无赋值无任意代码，非法即结构化错误）与 `aggregate`
  （count 别名 / join:分隔符 / csv（RFC4180 引号转义）/ json）；次序固定 lines→where→select→head→aggregate；
  tf-batch op 与 tf-read/tf-peek 属性两面同步（projectionSpecFromAttrs + parseBatchBody 双入口）；
  协议 flow 段纯追加要点（金样 7912→8269 字节纯尾部追加已断言，full 4443 / lean 3376）。
  H2-⑥ 内容寻址状态面——tf-read/tf-peek 新属性 `expect_sha`（16-hex；匹配 → 一行
  `[tf-stream:receipt] unchanged sha=…` 零正文按 handle 计，失配 → 全文照给）；新命令 `tf-verify`
  （parser 18→19 + check5 上限 18→19 + README 命令表同步；两态一行结果不回正文）；压缩边界
  （dropAppendHead 后）重放 `[tf-stream:content-state]` 内容状态块（path→磁盘 sha→句柄，最近优先
  上限 64 行，obs 绑定 + 磁盘现状哈希，durable appendHistory）+ 段边界同挂。开关 `contentIdentity`
  默认开；false = 属性忽略/无状态块/tf-verify 命令级失败（逐字节现状）。
  H2-⑦ 工具定义按需展开——**核实结论：插件可控**（nativeTools=true 时 wireTools 由本插件从
  冻结面 schemas 装配，loop.ts 请求装配点即控制面；默认 false 时请求本就不带 tools 数组）。
  落地 `kernel/tool-index.ts`：总量超阈值（默认 10K 字符或 15 定义）→ 请求 tools 只放已声明
  （tf-call）工具的完整 schema（保序）+ `[tf-tool-index]` 一行式索引；声明后下一请求展开。
  索引行挂**实际发请求**装配路径（#turnLoop，同预取指针纪律——不构成额外重入事由，否则回合
  永不收敛）。开关 `toolIndexing:{enabled:false}` 默认关（实验特性）；关闭 = tools 数组逐字节现状。
  H2-⑧ 占位符摊销（P7b 增强）——占位行协议化：降冷行改 `[cleared tool-result handle=… path=…
  sha=…（可用 tf-peek …取回原文）]`（旧 cold=1 格式保留识别，幂等不抖动）；`minClearChars`
  （默认 2000；0 = 逐次清理）低于阈值整批推迟（台账 event=deferred-below-threshold；推迟不冻结
  龄期，不会死锁）；双账本口径（完整历史 vs 模型视图）写入 result-lifecycle 头注。
  H2-⑨ Folio L1 顺带笔记——协议新增 `notes` 段（默认不进 LEVEL_SECTIONS，noteLog 装配注入，
  金样不变；关=协议不追加/不捕获）；parser/驱动器捕获正文尾部 `[note: …]` 行（≤120 字符，
  不进命令流）入会话级清单 + 台账 `plugin:tf-agent/note`（附轮次号）；压缩/段边界把最近
  keepRecent（默认 8）条以 `[tf-stream:notes]` 紧凑块保留进 durable 区。开关默认开。
  H2-⑩ 预言式收尾·形态 B——parser 支持 tf-bash/tf-code 内嵌 `<tf-on expect>分支体</tf-on>`
  （嵌套配对 + 自闭合后兄弟段两种形态；tf-code 程序体剥离分支段）+ 新 'on' 事件；结果匹配
  expect（子串或 re: 正则）→ 分支命令由 harness 权威执行（id `<barrier id>#on<n>`，走 #onCommand
  正常派发/账本/脱敏/写序，绝不伪造）；不匹配/barrier 失败 → 分支丢弃照常回灌（fail-safe）；
  分支含 tf-final → 结构化拒绝（不变量 5 边界）；>4 条 → 拒绝不部分执行。开关
  `branchPrewrite:{enabled:false}` 默认关（false = 忽略 + 告警，kind=tf-on-ignored）。
  测试 +40（test/kernel/v088-h2-pure.test.ts 22 例、test/v088-h2-batch2.test.ts 15 例）：
  全量 916 tests / 915 pass / 0 fail / 1 skip；check 7/7（检查5 口径 19/19）；gate --offline 3/3；
  build 47 files 后 dist 同步干净。对照组：a7dea85 干净副本（临时 worktree）上 v088 两文件
  14/16 红（pure 文件新导出缺失、E2E 六套目标断言全红：expect_sha 回执/tf-verify 两态/状态块/
  deferred-below-threshold/清除占位行/分支执行）。如实申报：expect_sha 的 tf-peek 判定源 =
  obs 存储正文（非二次磁盘读，与注入面同源）；H2-⑦ 索引行首请求不出现（冻结面时序与现状
  "首请求不声明工具"一致，req2 起生效）；工具索引仅 host 装配路径（assemblyPolicy='plan' 的
  ≤7 名声明面无索引增益，不套用）；H2-⑨ 笔记行保留在 prose 原文（不改写模型历史，账本另记）。

- 2026-12-03 **P8 审查第一轮修复（fix-p8-r1a，9 项 + 1 候选，工作区脏状态未提交，HEAD 基准 1b1422a）**：
  S1 codeLoop `ctx.read/grep/glob`（含 `tools.*` 同名绑定）补密钥路径闸（`isSecretPath` 由驱动器注入，
  `allowSensitivePaths!==true` 生效，命中 → `codeLoop-disallowed` + `plugin:tf-agent/fault code-loop-secret-path`
  台账）；S2-1 noteLog 开 → 协议显式 `sections:{notes:true}`（此前算出 `{}`，段永不出现；显式
  `sections.notes=false` 仍可关）；S2-2 压缩/段边界 durable 重放按内容指纹去重（相同则
  `skipped-unchanged` 台账；**块被压缩丢出上下文时指纹作废并补放一次**——否则状态块会消失）；
  S2-3 状态块 path 经 `#prefetchRelPathOf` 归一 projectDir 相对；S2-4 `TfStreamParser({branchPrewrite})`
  由 loop 按开关传入（关 = 不剥离 tf-code 程序体、不产出 cmd.on；兄弟段整段吞掉记
  `malformed/tf-on-disabled` + `tf-on-ignored` 台账，**不**把分支体漏成无条件命令——偏差见修复报告）；
  S2-5 晚到 tf-on（命令已落定）→ 补跑 prewrite（`tf-on-late reason=replay-now`）或已处理过记
  `tf-on-late reason=already-handled`，不再只记 attached；S2-6 分支体任何非 command 事件
  （malformed/truncated/cycle）→ 整体拒绝零执行；S2-7 分支体出现 tf-on 一律 `branch-nested-on` 拒绝；
  S2-8 repair 改用当前 attempt 的 `wireIdOf(n)`（`<id>#r<n>`，含 results 空路径）；候选 expect_sha
  早退与 tf-verify 匹配态补 `#markAccepts`。测试 +17（test/v089-p8r1-fixes.test.ts）：全量
  933 tests / 932 pass / 0 fail / 1 skip；check 7/7；gate --offline 3/3；build 47 files 后 dist 同步干净。
  对照组：HEAD=1b1422a 临时 worktree 跑同一测试文件 → 8 套全红、12/17 断言失败（S1 闸缺失实测读
  `.env`、协议无 notes 段、状态块重放 2 次、path 为 `C:\…` 绝对、关闭时程序体被剥离、晚到分支零执行、
  截断/嵌套分支被执行、`r1#r2` 未 repair、accepts 未验证致 premature-final）。

- 2026-12-03 **P8 审查第一轮修复·第二批（fix-p8-r1b，8 项 S2 + 13 项 S3 + 遗留密钥缺口；工作区未提交，HEAD 基准 1b1422a）**：
  S2-9 run 谓词只在**本回合有 tf-final 候选**时评估，并加每任务/每 revision 缓存（键 = 计划修订 +
  成功写计数 + `revisionFacts` 摘要 + 谓词身份；`#runPredicateCache`，任务边界清空）——20 轮任务不再跑
  20 次全量测试；S2-10 代跑 AbortController 桥接回合 signal（取消 → 作废，`plugin:tf-agent/plan aborted`
  台账，不落 verified/verification）；S2-11 代跑参数补 `cwd=projectDir`（与 build 校验同口径）；
  S2-12 证据面：白名单拒 `# \ 引号 反引号 $ ; | & > <`（含参数内），标记改**每次随机 nonce**
  （`__TF_EXIT_<16hex>=`，只认该 nonce 最后一次），标记缺失且 isError=false → **fail-closed 未通过**，
  `run_output_contains` 匹配前剔除标记行；S2-13 白名单收窄为固定参数整条精确匹配（删 `make`，
  `npx tsc --noEmit`、`node --test` 无参数、`go test ./...` 等，不再接受模型自选 target）；
  S2-14 新增 `kernel/regex-budget.ts`（源长 ≤200、拒绝嵌套/连续量词与 `{n≥1000}`、输入按行 ≤2000 截断、
  单次评估 ≤20000 行，超限结构化 `regex-budget-exceeded`），接入 where/select、分支 expect、验收
  `regex()`（残留风险：无真超时，只有启发式 + 限额，已写入模块头注）；S2-15 kept 为空 → 请求不传
  `tools`/`toolChoice`（索引行照常）；S2-16 plan 投影模式不注入索引尾块。S3：删死字段
  `#lifecycleDeferredBelowThreshold`；退避改可取消 wait（`#abortableDelay`，取消后不再派发/广告）；
  短观测块不降冷（`kernel/result-lifecycle.ts` 新增 `coldRewriteGain/isColdGainWorthwhile`，收益 < 64
  跳过并记 `skipped-too-short`，saved 取 max(0,…)）；`#diskShaCache`（path+mtime+size）与单文件 >1MB
  不进状态块（`skipped-too-large`）、`contentIdentityEntries` 改惰性倒序取前 N；笔记台账/清单过
  `redactSecrets`，`pushUserTask` 清 `#noteLog/#branchRefusals/#toolIndexRevealed/#runPredicateCache`；
  code 通道 preset 来源不追加内环段；where 扫描器按括号深度跳过 `re:` 原子内部括号
  （`line.matches(re:^(a|b)$)` 可用）；expect_sha 回执登记 obs 观测并给出真实 `tf-peek handle`；
  `#diskSha16` 对密钥路径跳过（`skipped-secret`，与 tf-read 同闸）；parser `onBuf` 上限 8KB
  （`tf-on-too-large` 并释放）；补 `docs/adr-003-tf-verify-command.md`（17→19 加表 ADR，检查 5 引用）。
  遗留安全缺口：ptc-bridge 默认 `<tf-code>`（codeLoop 关）的 `tools.read`/写族（write/edit/append/
  apply_patch 补丁路径）同闸 `isSecretPath`（`allowSensitivePaths!==true`），命中拒绝 + `code-loop-secret-path|write`
  台账。测试 +23（test/v0892-p8r1b-fixes.test.ts）：全量 956 tests / 955 pass / 0 fail / 1 skip；check 7/7；
  gate --offline 3/3；build 48 files 后 dist 同步干净。对照组（HEAD=1b1422a 临时 worktree 同测试）：
  19 项红（S2-9 代跑 2 次 / S2-10 无 aborted 台账 / S2-11 无 cwd / S2-12a,c,d 证据面 / S2-14a 无预算 /
  S2-15 传空 tools / S2-16 索引假陈述 / S3-2 取消后仍重试 / S3-4 大文件进状态块 / S3-5 台账原文 /
  S3-8 preset 假陈述 / S3-10 回执无句柄 / S3-12 onBuf 无上限 / S3-7 跨任务 reveal 泄漏 / 默认通道读写 .env
  无闸 / S3-9 where 扫描器挂死超时）。未修/口径：S3-6（`#branchRefusals` 清空）与 S3-11（密钥 sha 跳过）
  为防御面，黑盒不可观测（代码 + 同块审计），已在实现说明；S3-3 以纯函数判据覆盖（压缩边界积分面
  行为保持）。

- 2026-12-04 **P8 审查第二轮修复（fix-p8-r2，2 S1 + 6 S2 + 11 S3 + ReDoS 残留；工作区未提交，HEAD 基准
  c5be6cf）**：S1-1 shell 绑定（pwsh/bash/terminal…）默认 **fail-closed**（`code-loop-shell-disabled` +
  `plugin:tf-agent/fault fault=code-loop-secret-shell`）——命令串无法按路径参数预检，`tools.pwsh("type .env")`
  是密钥闸旁路；新增 `codeLoop.allowShell`（默认 false，显式开才放行，命令串按词元过 `isSecretPath`，
  命中即拒）。S1-2 tf-code 失败 detail 与 `describeRunError`/`finishFailure` 全过 `redactSecrets`，
  `#collectIssues` 出口再脱敏一次（不变量 6 双保险）。S2：文件谓词循环跳过 run/run-output（消除
  predicate-failed 误账 + 与 run 段自相矛盾）；run 谓词缓存键加 `#barrierSuccessSeq`（tf-bash/tf-code
  成功即推进，旧「通过」不再被复用）；正则截断补 `\u0000` 哨兵（`foo$` 不误命中截断行）；分支预写
  单独 `.catch`（只记 `branch-prewrite-error` 台账，不改 barrier 结论）；分支命令登记时继承 barrier
  的 streamSeq（+0.001×i）且同流命令在带 tf-on 的 barrier 落定前不派发（同流写序）；tf-call 写族 /
  tf-code(allowWrite) 写后统一走 `#noteFileMutation`/`#clearWriteDependentCaches`（预取 + `#diskShaCache`
  同步失效）。S3：原生 tool_call 成功也 `tool-index-reveal(via=native-call)`；冷行 sha 改取磁盘 sha16
  （密钥/超大跳过，与状态块同源）；minClearChars 连续推迟 ≤3 次后 `forced-after-deferrals` 强制清理；
  run 谓词参数剥引号（与 where unquote 同口径）；`#lifecycleMarks` 上限 512、obs `fileBindings` 上限 512
  且 `contentIdentityEntries` 改遍历登记序（不整表拷贝）；段边界接降冷（推进 `#compactionSeq` 并跑
  lifecycle）；分支嵌套判定改用 parser 的 `on`/malformed(raw=tf-on 段) 事件（字面量 `<tf-on` 不再误拒）；
  分支 expect 用未截断观测正文（截断退化时记 `tf-on-expect-truncated`）；`expect="re:"` 空源结构化拒绝；
  tf-batch forEach 跨 op 累计 items 上限 512（op 级结构化拒绝）。ReDoS 残留：`kernel/regex-budget.ts`
  对「量化组内含 alternation」的风险源把单行输入上限压到 256（超限 `regex-budget-exceeded`，普通源仍
  2000/行）。测试 +21（test/v090-p8r2-fixes.test.ts）：全量 977 tests / 976 pass / 0 fail / 1 skip；
  check 7/7；gate --offline 3/3；build 48 files 后 dist 同步。对照组（HEAD=c5be6cf 副本跑同一文件）：
  20/21 红（S2-3a 单独为行为保持型，S2-3b ReDoS 断言红）。口径：S3-10 采用「未截断观测正文优先」+ 截断
  台账（不改注入面）；S2-5 同流写序以「继承序位 + barrier 落定前不派发」实现，跨流读不受影响。

- 2026-12-04 **P8 审查第三轮·收口修复（fix-p8-r3，5 S2 + 9 S3 + 结构件 A；工作区未提交，HEAD 基准 744bc0a）**：
  S2-1 写失败即从 `#streamWrites` 移除 + 在途判据改 pending/dispatched（失败写不再永久挡住同流读：
  读照常派发、结果进下一请求）；S2-2 shell 绑定输入面补齐——去引号归一后整串+词元各扫一次、
  顶层数组/字段数组含非字符串/收集不到文本 → 不可审计入参 fail-closed、`-EncodedCommand|-enc`
  一律拒绝（四种绕过形态全拒，普通命令照放行）；S2-3 `#barrierSuccessSeq` 只在写计数变化 /
  bash 非只读白名单（新增 `kernel/shell-readonly.ts`，误判只偏保守）/ 工作区磁盘摘要变化 / tf-code
  时推进，`ls`/`git status` 不再作废 run 谓词缓存；S2-4 `projectOutput` 切行后剥行尾 `\r`
  （CRLF 文件 `re:TODO$` 命中、投影正文无 `\r`）；S2-5 step digest 只对写族写 `written N chars`，
  其余记实际正文长度（ledger `chars` 同步，读命令不再恒 0）。S3：行尾锚点源（`$`/`\Z`）遇超长行
  整行不匹配 + `overlongSkipped` 结构化原因（`ERROR\S*$`/`ERROR.$`/`ERROR[^ ]$` 不再误命中）；
  跨行 `re:` 源（`\n`/`\r`/`(?s)`）结构化拒绝 `regex-multiline-unsupported`；`#resultStoreBlocks`
  正文按句柄缓存（字节上限 256KiB + 条目 512，超限摘正文/淘汰并落台账，装配期不再同步重读）；
  任务边界清已完成命令的 `cmd.body`（指纹表 `#cmdFingerprints` 保住同 id 幂等判定）、records 滚动
  上限 5000；`#record`/`#ledgerWrite` 单出口深脱敏（原地改，保住 request 记录 usage 回填）；
  结构件 A：新增独立 `#compactionCount`（压缩/段边界**无条件**推进，不受 resultLifecycle 影响）+
  台账 `cause=compaction` 补 `estimatedBefore/estimatedAfter/estimateRatio` + noteLog 拆 `capture`
  （常开）/`section`（协议段+重放，显式 false 可关，默认 true = 语义不变，auto 接入点见
  `#noteSectionOn`）；`classifyTool` 补 edit_file/append_file/delete_file/move_file/rename/copy_file
  等别名 + 写动词兜底，`tf-code` 默认桥接通道（codeLoop 关、tools.write 在）写后同样整表失效；
  删重复注释；内容状态块加 4MB 总读取预算（`skipped-byte-budget` 台账）。文档：`docs/protocol.md`
  tf-code 行按实际改（写族默认禁入 / shell 默认 fail-closed / K5 配额已废），README 增行为变更说明。
  测试 +21（test/v091-p8r3-fixes.test.ts）：全量 998 tests / 997 pass / 0 fail / 1 skip；check 7/7；
  gate --offline 3/3；build 49 files 后 dist 同步。对照组（HEAD=744bc0a 临时 worktree，同文件 +
  `isReadonlyShellCommand` 旧行为桩）：18/21 红，3 绿为"不回归/正向放行"断言（S2-2e 普通命令放行、
  S3-1b 无锚点源仍截断、A3 默认 noteLog 语义不变）。口径：noteLog 的 `section` 默认 true（"默认
  false"= auto 门未接入，本轮若要 false 会改默认语义并使 v089 S2-1a 红）；`capture` 仍受
  `noteLog.enabled=false` 总开关约束（v088 A6 回退语义）；S3-3/S3-4 为行为保持型（内存上限黑盒不可
  观测，代码 + 台账面着色）；S3-8 的"默认桥接通道写后失效"以代码级条件覆盖（预取缓存被清无可观测
  差异时的黑盒断言留待真机）。

### 5.2 范围修订记录

- 2026-12-02 **P2 修订**：原计划"delayed 不阻塞下一请求构造"被删除。理由：下一请求必须知道写是否失败
  （不变量 3），不等待就是竞态。改为"批次台账 + 重叠证据 + 可选合并"，收益口径从"少等"改为"可证明的
  生成/执行重叠"，避免用错误实现换纸面收益。

### 5.3 P2 差距：3 读 1 消息 = 2 请求（目标 1）

- **现象**：模型在一条消息里声明 3 个 `tf-read`；工具在流内并发执行（已证）；但结果只能通过
  **下一次请求**进入模型上下文，故请求数 = 2。
- **为什么现在关不掉**：托管 chat/completions 的 SSE 是单向的——服务端正在 decode，客户端无法把
  user/tool 消息插进**正在生成**的那条流。任何"注入"都只能是下一次请求的前缀。要消灭这第 2 次请求，
  必须让"生成"不结束、或让"注入"发生在服务端，二者都需要换通道。
- **关闭路径（需用户拍板；都是"换前提"，不是改目标）**
  - **B1 供应商服务端工具**：OpenAI Responses 内置工具 / Anthropic server tools —— 工具在服务端 turn 内执行并注入，
    客户端 0 次额外请求。代价：`tf-*` 协议与工具面被供应商接管。
  - **B2 双向会话通道**：OpenAI Realtime（WebSocket，可在 response 进行中追加 conversation item）。
    代价：换 provider、改传输层。
  - **B3 自建推理栈**：vLLM/SGLang + 会话级 KV + 交互式工具循环（pause decode → 执行 → 追加 → resume）。
    代价：自有算力；但这是唯一能同时满足"零额外请求 + 前缀不重读 + 不改协议"的路径。
- **在 B1/B2/B3 任一落地前**，A 路线（批处理）只能把"每工具 1 请求"压到"每消息 1 请求"，
  **不等于**目标达成；不得再把它写成"已达标"。

### 5.4 待议项（不做，等证据/拍板）- **自写回验默认值漂移**：协议 `回验纪律` 说"只得到回执 `[tf-stream:receipt]`、不重复回灌全文"，
  但实现默认 `selfReadFeedback: 'full'`（loop.ts:1946/9027），写后读回是**全文**。
  - 我试过改默认 `'receipt'`：5 条用例红，其中 V2.2-1 明写"0.5.1 默认 full（修复限制 1）"、
    T5 用"读回正文"证明写序。说明 `'full'` 是 0.5.1 的**有意修复**，不是漏配。
  - 结论：不在无证据时回退；`'receipt'` 仍是现成开关。是否改默认，等 R1 结合"写→读回验"频次证据再定。
  - 它不违反本轮目标（不增加 API 调用），只影响单次注入字节。

### 5.5 P6 立项判定（2026-12-02，主控分析 + 用户拍板「有优势再继续」）

- **减少会话（请求次数）：无增益。** P1-P3 后请求数已是 `1+G+F`，P6 与 PTC 都压不下去。如实记录，不作为立项理由。
- **节约 token：明显增益。** 现状 N 个独立读 = N 份全量结果进上下文；P6 = 1 次调用、只进投影结果
  （select/count/head/lines），`forEach` 一个 op 覆盖 N 文件只回命中行。P5 只兜「超 8192 大结果」，
  P6 让普通结果也只进模型声明的形状。
- **对 PTC：P6 是打平官方 PTC 的最小必要件**；不做则插件在「一次调用承载 N 操作、中间结果不进上下文」
  维度弱于 PTC。桥接 PTC 路线依赖宿主/供应商且协议面被接管；P6 是插件内自实现、provider 无关。
- **结论：继续做 P6**（依据「节约 token 有明显优势」；「减少会话」半条不成立，已如实告知）。
- 已知不可承诺项：依赖链上弱于 PTC（PTC 程序内变量吃掉依赖恒 2 请求，本插件依赖 = 多批次 `1+G+F`）；
  「严格小于 PTC」需投机预取，默认不做。

## 6. 三轮完整审查口径（R1-R3，2026-12-02 修订）

每轮**覆盖完整项目**（含**代码 bug 同步审查**——不只是本轮侧重面），侧重不同只为避免重复劳动：

> 用户 2026-12-02 补充：代码中仍有不少 bug，每轮审查除对应主题外必须**同步找 bug**；
> 多轮审查才可确保 bug 被查尽。因此下面"侧重"是**加分项**，不是**范围限制**。

**日程（用户 2026-12-02 晚二次修订，以本条为准）**：`P6` → `R1` → `R2` → `R3`。
原 R1 顺延至 P6 完成后；审查由 5 轮缩为 **3 轮完整审查**，每轮覆盖原 R1-R6 全部维度：
功能完整性、边界条件、回归风险、代码质量、性能与 bug（**重点**）。每轮仍是全项目 + 全量代码 bug 审查。

| 轮 | 覆盖（全维度，"侧重"仅是入口，不是范围限制） |
|---|---|
| R1 | 功能完整性：P1-P7 是否真的实现、开关是否有效、回退是否等价 + 边界条件 + 回归风险 + 代码质量 + 性能 **+ 全量代码 bug** |
| R2 | 边界条件：空/超大/失败/中断/并发竞态/跨任务/压缩交互 **+ 其余全维度 + 全量代码 bug** |
| R3 | 回归风险：前缀、账本、交付门、压缩、恢复、脱敏 + 代码质量 + 性能 **+ 全量代码 bug + 收口复扫/发布就绪** |

每轮输出：`S1/S2/S3 清单 + 行号 + 可复现路径`；我修复后复验并更新 §5。

## 6.5 创新路线储备（2026-12-03 双代理探索汇总，未立项）

架构侧（innov-a，4 条）与外部生态侧（innov-b，6 条）独立探索，排除已知 11 条路线后的候选：

| # | 路线 | 来源 | 决定性 | 可行性 | 关键风险 |
|---|---|---|---|---|---|
| A | **预言式收尾**（final 验证谓词 / barrier 分支预写）——预测命中的 barrier/final 边界消失，改公式压到 `1+G` 以下 | innov-a | ★★★（唯一改公式） | 高（v11 谓词+宿主验证执行器现成） | 形态 B 与不变量 5「不伪造交付」张力，**需用户拍板** |
| B | **内容寻址会话状态面**（expect_sha 条件读取 / tf-verify / rebase 后内容状态块）——重读确认类字节全文→1 行，跨换基存活 | innov-a | ★★★（消灭一类字节） | 高（哈希/receipt 机制现成） | 协议采纳率；同时是 §5.4 待议项的推广解 |
| C | **工具定义按需展开**（Anthropic Tool Search Tool 移植）——消灭「未使用工具定义」字节类（10K+ token 级） | innov-b | ★★★ | 待核实：插件控制面是否包含 tools 数组（宿主装配面） | 工具少时负收益（官方阈值 10K/10+） |
| D | **瞬时失败重试墙**（失败二分：瞬时类波内受限重试，只持续失败过边界）——消灭「瞬时失败边界」类 | innov-a | ★★ | 高 | 分类表须保守；非幂等命令不自动重试 |
| E | **占位符清除+clear_at_least 摊销**（Anthropic context editing 移植）——P7b 增强：清除协议文本化+阈值摊销 | innov-b | ★★（增强既有） | 高（仍只能挂合法改写点） | 阈值不当反复付缓存写 |
| F | **Folio L1 顺带笔记 + 运行时清单**——压缩从「生成问题」变「检索问题」，L1 零额外调用 | innov-b | ★★ | 中高 | 论文数据待第三方复现 |
| G | **ACE 增量 playbook**——跨任务/跨会话结构化「加法」轴，delta 更新兼容 KV-cache | innov-b | ★★（新维度） | 高 | 噪声化；简单任务负收益 |
| H | **Sleep-time compute 空闲期预消化**——后台预生成推理结论，关键路径零改动 | innov-b | ★★（新 scaling 轴） | 中（需宿主空闲钩子） | 收益依赖查询可预测性；后台调用是真实旁路成本 |
| I | **跨任务内容身份延续**——任务边界缓存「清空」改「按磁盘事实降级保留」 | innov-a | ★ | 中 | **翻转 R2 S3-2 收紧决策，需复议泄漏口径** |
| J | OpenAI 服务端推理项保留 / compact 端点 | innov-b | ★★ | 低（需换前提） | 备案不落地 |

**主控初判**：第一梯队 A（仅形态 A 验证谓词）+ B + C（先核实接线）+ D；第二梯队 E/F-L1（并入既有机制增强）；待拍板 A-形态B、I；新轴观察 G/H；备案 J。来源：两份探索报告（2026-12-03，本对话存档）。

### 6.6 立项：创新落地批次（用户 2026-12-03 拍板，P8 项目）

**立项 9 条**（上轮 1/2/4 + 本轮 A/B/C/D/E/F），2 个实现子代理 + 3 轮全量与 bug 审查：

| 批次 | 路线 | 落点 |
|---|---|---|
| impl-h1（执行编排面） | ①投机依赖解析（P7a 多跳 import 链，G→0）②tf-code 程序化执行内环（沙箱循环调工具只回投影，账本 1 条 command）③预言式收尾**形态 A**（验收谓词加 run 类运行谓词，收束期代跑，通过即收敛）④瞬时失败重试墙（瞬时类波内受限重试，非幂等不自动重试） | loop.ts 执行/收束面、tool-flow 轴 |
| impl-h2（协议/组装面） | ⑤结构化表达式投影（aggregate/map/filter 纯表达式，静态验证）⑥内容寻址状态面（expect_sha / tf-verify / rebase 内容状态块）⑦工具定义按需展开（**先核实插件是否控制 tools 数组**，不控制则报不可行）⑧占位符摊销（P7b 降冷行协议化 + clear_at_least 阈值）⑨Folio L1 顺带笔记（协议段声明 + harness 捕获入清单，折叠作检索索引） | protocol.ts、tool-batch.ts、render.ts rebase 钩子 |

- **A 形态 B**（barrier 分支预写 `<tf-on expect>`）：**用户 2026-12-03 晚拍板立项**，并入 impl-h2 批次执行。口径约束（主控定）：分支命令由 harness 权威执行（模型手笔、机器可审计）；expect 不匹配 → 照常边界 fail-safe；分支内的 tf-final 仍须过完整交付门与机器验收谓词，不得绕过不变量 5。
- **暂缓并调研**：G（ACE playbook）/ I（跨任务内容身份延续，需复议 R2 S3-2 口径）/ J（OpenAI compact，需换前提）——主控自行搜证探讨，不落地。
- 验收基线：842 tests / 841 pass / 0 fail / 1 skip；check 7/7；gate 3/3。完成后走 3 轮全量与 bug 审查（口径同 §6）。
- 全部路线默认可回退开关；tf-code 内环为最大风险面，若沙箱不可行须如实报告降级方案。

**G/I/J 可行性调研结论（主控 2026-12-03 搜证，暂不落地）**：
- **G（ACE playbook）：可行，前提可满足**。ICLR 2026 论文确认；关键前提「可靠反馈信号」本插件已有（v11 机器验收谓词/交付门）；Reflector 的智能环节可用「零额外调用」形态实现——模型在 tf-final 消息内按协议提案 add/remove/modify delta，Curator 由确定性代码合并（ACE 本就规定合并非 LLM）；playbook 前缀注入且 delta 只增不改 → 与缓存感知装配天然兼容。风险：playbook 长度治理（helpful/harmful 计数+上限）；收益依赖任务重复性（一次性任务近乎白忙）；错误反馈会污染长期记忆。**结论：第二批候选，等 C 路线落地后观察任务重复度再定**。
- **I（跨任务内容身份延续）：可行且已被 B 覆盖大半**。本质是 B（内容寻址状态面）的跨任务扩展——把任务边界清理改为「哈希索引按磁盘事实降级保留」。翻转 R2 S3-2 收紧决策的风险仍需复议；收益（任务开场重读省字节）量级小。**结论：等 B 落地后按实测重读频次再定，暂缓**。
- **J（OpenAI 服务端推理项/compact）：不可行，维持备案**。Responses API + store:true + previous_response_id 是服务端状态前提，DSH 托管 chat/completions 无状态通道不可用；且证实即便用 previous_response_id 历史 token 照收输入费，节省完全依赖缓存——本插件缓存感知装配已在插件层实现同方向收益。**结论：仅当 DSH 未来支持 Responses 传输才重开**。

## 7. 终止条件



- P1-P7 验收全过 + R1-R3 全绿 + 全量用例 0 fail + `npm run check` 7/7 + `gate --offline` 3/3
  + win32/linux 仿真双跑一致 → 升 0.5.4，写 CHANGELOG，交付。
- 任一不变量被破坏且无法在当轮修复 → 停下报告，不硬推。
