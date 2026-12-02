# 计划表：0.5.3 → 0.5.4「thinkflow 核心（连续思考 / 最少打断）」

> **本文件是唯一事实源**。上下文被压缩后，先读本文件的「§1 事实基线」「§2 不变量」「§5 状态表」，
> 再决定下一步；不要依赖对话记忆。
>
> 制定：2026-12-02。分支：`wip/0.5.3-hardening`（HEAD 由 §5 记录）。
> 目标版本：**0.5.4**（P1-P4 全部验收通过后升版本号并发布）。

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
  1. 一条消息 3 个独立 `tf-read` → **请求数 2**（1 次模型消息 + 1 次结果回灌）、3 次执行、
     并发证据（dispatchedAt 交错），且 `requestCount < 4`（不得退化为"每命令一次往返"）。
     *（2026-12-02 更正：原写"1 请求"是我的口径错误——工具结果必须靠下一次请求才能被模型看到，
     真正的指标是"请求数不随工具数线性增长"。）*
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

- **范围**
  - 指标落账：每请求 `prompt/cached/completion/reasoning` 四分量 + `RPT`，进 snapshot 与 ledger。
  - 推理连续性：`reasoningStrategy` 增加/校正 `continue` 语义——同一任务的多请求之间，按 provider
    要求保留或丢弃 thinking（不得"每次工具回环都重推"）；落盘 assistant 消息的 reasoning 块序稳定。
  - 前缀不因新增块而改写（delayed 回执延后追加时尤其注意）。
- **依赖**：P1、P2（注入面稳定后才有意义）。
- **交付物**：usage 采集、`snapshot()` 指标、reasoning 策略单测。
- **验收**
  1. snapshot 暴露 5 个指标，缺失记为 unknown（不得按 0）。
  2. reasoning 块在工具回环中保留/丢弃符合策略（两种策略各一测）。
  3. 前缀哈希仍单调；金样不变。
  4. 全量 0 fail。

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
| P2 | impl-p2 | **通过** | 6/6（1 项口径更正） | 0 | 批次台账 + 重叠证据 + 可选合并；验收 1 由"1 请求"更正为"请求数不随工具数线性增长" |
| P3 | impl-p3 | 待开始 | — | — | 依赖 P1 |
| P4 | impl-p4 | 待开始 | — | — | 依赖 P1/P2 |
| 审查 R1 | audit-1 | 待开始 | — | — | 全项目 |
| 审查 R2 | audit-2 | 待开始 | — | — | |
| 审查 R3 | audit-3 | 待开始 | — | — | |
| 审查 R4 | audit-4 | 待开始 | — | — | |
| 审查 R5 | audit-5 | 待开始 | — | — | |
| 发布 0.5.4 | — | 待开始 | — | — | R1-R5 全绿后 |

状态取值：`待开始 / 进行中 / 待验收 / 通过 / 退回重修 / 阻塞`。

### 5.1 变更记录（追加式，最新在下）

- 2026-12-02 P2：批次台账（派发波口径，实测 maxParallel）、重叠证据测试、`mergeBatchFeedback`
  （默认 false，逐字节等于 P1）。更正验收 1 的口径（工具结果必须靠下一次请求可见）。
- 2026-12-02 P1：新增 `src/kernel/tool-flow.ts`（17 条权威表）；`loop.ts` 三处守卫（观测注入 / 结果通道 / 升格）；
  `unfinished` 排除 delayed；开关 `toolFlow: auto|barrier-all`。主控返修：`discardInjection()` 修账本虚增。
  验收 677 用例 676 pass / 1 skip / 0 fail；check 7/7；gate 3/3。HEAD `待提交`。

### 5.2 范围修订记录

- 2026-12-02 **P2 修订**：原计划"delayed 不阻塞下一请求构造"被删除。理由：下一请求必须知道写是否失败
  （不变量 3），不等待就是竞态。改为"批次台账 + 重叠证据 + 可选合并"，收益口径从"少等"改为"可证明的
  生成/执行重叠"，避免用错误实现换纸面收益。

## 6. 五轮审查口径（R1-R5）

每轮**覆盖完整项目**，但侧重不同，避免重复：

| 轮 | 侧重 |
|---|---|
| R1 | 功能完整性：P1-P4 是否真的实现，开关是否有效，回退是否等价 |
| R2 | 边界条件：空/超大/失败/中断/并发竞态/跨任务/压缩交互 |
| R3 | 回归风险：前缀、账本、交付门、压缩、恢复、脱敏 |
| R4 | 代码质量：死代码、重复、命名、注释与实现一致、dist 同步 |
| R5 | 性能与 bug：请求数/token 口径、内存、无界增长、超时 |

每轮输出：`S1/S2/S3 清单 + 行号 + 可复现路径`；我修复后复验并更新 §5。

## 7. 终止条件

- P1-P4 验收全过 + R1-R5 全绿 + 全量用例 0 fail + `npm run check` 7/7 + `gate --offline` 3/3
  + win32/linux 仿真双跑一致 → 升 0.5.4，写 CHANGELOG，交付。
- 任一不变量被破坏且无法在当轮修复 → 停下报告，不硬推。
