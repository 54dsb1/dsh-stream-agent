# dsh-stream-agent

**v0.7.5**　修正单流提示词的阶段边界与 `tf-yield` 让出语义；推理/续写进行中暂缓主动压缩；桌面控制页补全 TPS、TTFT、上下文窗口与累计用量；空 tool-call id 自动回退唯一 id；插件回执/写正文回史模板不再作为 assistant 正文落盘或闪现于实时帧。

**v0.7.3** 修复桌面端接管后 agent 作用域缺少 `systemPrompt` 授权（issue #2），并修复续写既有会话时 turn 编号未接续导致的会话日志损坏。默认工作预算为 1,000,000 输入 token（1M 上下文窗口）。显式设置 `maxInputTokens: 0` 可关闭预算压缩。工具投影使用 `resultProjection`，原样档关闭投影。保留最近结果、任务原文和可回查的证据摘录。避免与独立压缩插件同时接管一个会话。安装包自带编译产物。Node 22.18+ 可用 `npm run build` 重建本次修改的模块，`npm test` 运行离线回归，`node scripts/replay.mjs` 运行合成请求回放。

**v0.7.4**　更新内置 Streambash 2.1.1，修正文本筛选、原地编辑、子进程路径、超时与截断行为；改进单流系统提示词与续跑协议，抑制重复推理，不新增思考预算或截断。详见 [2.1.1 说明](./docs/streambash.md)。

**本版新增**　模式 A 按证据、验证、停滞和修复阶段分配下一次请求的预算。任务首次生成和失败修复保留完整额度。明确的通过摘要只用于提示收尾，工具仍照常执行。可用 `adaptiveProgress: false` 关闭。压缩摘要可附带最多五条已观察文件之间的引用线索，使用 `dependencyRecall: false` 关闭。Windows 自带 [Streambash 2.1.1](./docs/streambash.md)。

![ci](https://github.com/54dsb1/dsh-stream-agent/actions/workflows/ci.yml/badge.svg)
![license](https://img.shields.io/badge/license-Apache--2.0-blue.svg)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/54dsb1/dsh-stream-agent)

简体中文 · [English](./README.en.md)

**把 DeepSeek Harness 的回合制执行换成分发式的单流。** 模型在一次请求里写完全部命令、命令闭合
即派发、独立命令并行；工具结果默认只回句柄或投影，要细节再按行段取回；上下文在计划性换基前
只追加，压缩、切段与通道切换显式重置缓存并记账。

| 项 | 值 |
| --- | --- |
| 当前版本 | `0.7.5`（协议规范 v1.7.0，见 [PROTOCOL-v1.md](./PROTOCOL-v1.md)） |
| npm | [`@hugesb/dsh-stream-agent`](https://www.npmjs.com/package/@hugesb/dsh-stream-agent) |
| 宿主 | DeepSeek Harness ≥ `0.2.2-rc.1`（含 `0.3.0-alpha.1` / `0.3.0-rc.2`；SessionData 架构与 Cordis 4.2 已适配） |
| 运行时 | Node ≥ 22.18（原生类型擦除，零 npm 依赖） |
| 许可 | Apache-2.0（第三方归属见 [NOTICE](./NOTICE)） |
| 构建产物 | `dist/` 60 个文件 |
| 单元测试 | 1470 用例 / 1469 通过（1 项环境跳过：宿主校验） |

---

## 这个插件适合什么

上下文治理优先使用本地处理。超预算时先压缩尚未发出的观测，保留诊断和可回读的句柄。明确引用之前文件或诊断的请求可自动附上少量同会话归档证据。可使用 `tf-history` 按句柄和行号继续查看。

**适合**：任务需要“看文件 → 改文件 → 跑命令 → 验证 → 交付”的闭环，而且产物和验收标准
可以说清楚——

- 多文件读写与重构（配置、脚本、文档、表格）；
- Excel / CSV / Word / 文本批处理，要求写回指定文件或工作表；
- 代码修复、补全、跑测试并按失败修正；
- 仓库级检索、统计、跨文件一致性检查；
- 长文多步任务：先收集证据，再计算，最后把答案写到指定文件。

**不适合**：单轮知识问答、纯聊天、只需一段解释的请求；需要浏览器 GUI、外部网络或宿主没有
提供工具的任务；以及“不要执行命令、只凭推理给结论”的对话——这类任务用普通对话更便宜。

一句话：**当任务的价值来自“动手做完并交付”，而不是“说一段话”，这个插件才划算。**

## 合适的工作面

| 面 | 建议 |
| --- | --- |
| 宿主 | DSH `headless` / `desktop` / `stream` profile；标准通道不依赖 PTC，代码通道需要宿主 PTC preset 或 bridge |
| 模式 | 成本敏感、产物明确 → `modeA`；复杂、需要逐步核验 → `modeB`；多步数据加工/批处理 → `modeC` |
| 工具 | 文件读写、shell、检索、批量执行；插件不接管 GUI、浏览器或外部网络 |
| Windows shell | `tf-bash` 默认走 `streambash`（自带原生 POSIX shell，零依赖、无登录壳；见 [docs/streambash.md](./docs/streambash.md)）；未实现语法自动回退 Git Bash |
| 任务粒度 | 一个任务一个明确产物；不要把五个互不相关的目标塞进一轮 |
| 上下文 | 长任务给仓库/目录边界和关键文件，不要把整库粘进提示词 |

## 建议的提示词写法

1. **一次给全**：目标、输入文件、输出文件（精确路径/格式）、约束、验收标准。单流擅长一次
   规划完，边做边猜反而多烧请求。
2. **点名产物**：明确“改哪个文件、输出到哪、保留什么格式”。插件会据此判断交付是否落地。
3. **给边界**：只改 `X`，不要动 `Y`；允许运行测试/自检；需要保留原格式就写清楚。
4. **允许自检**：代码任务直接说“跑测试并根据失败修正”，不要要求“只思考、不执行”。
5. **不要逐步微操**：避免“先读 A，再读 B，然后……”把模型当成手；给目标和约束，让它自己排命令。
6. **长文任务给范围**：例如“只统计 `src/` 下所有 `.py`”，比“看看这个仓库”更省 token。

示例：

```text
在当前目录修复 solution.py，使 pytest 全绿。只改 solution.py，不要改测试文件；
完成后运行 pytest，并把失败输出贴出来。
```

```text
读取 input.xlsx 的 OUT CAS 工作表，按 B 列编号汇总 E 列金额，写入同表 K 列；
保留原格式，输出到 output.xlsx。
```

反例：只写“帮我处理一下这个表”（没有产物、没有验收标准）；或“不要运行任何命令，只凭推理
告诉我结果”（插件和工具都用不上）。

## 三种工作模式

控制面只暴露三种**工作模式**（底层仍由“执行通道 × 上下文档位”两轴实现，装配里可直接写两轴）：

| | `modeA` 精简 | `modeB` 复核 | `modeC` PTC兼容 |
| --- | --- | --- | --- |
| 模型侧入口 | `tf-*` 命令（`minimal` 协议） | `tf-*` 命令（完整协议） | 单一 `run_code` 程序（或受限 `tf-code`） |
| 复核/验收 | 关闭（不要求 `tf-final`、不催跑） | 保留 v0.6.3 行为（`tf-plan` + `accepts` + 流末验收） | 无验收闸 |
| 上下文治理 | 句柄 / 去重 / 压缩 / 写正文回史全保留 | 同左，压缩更保守 | 同左 |
| 适用 | 成本敏感、交付物明确的日常任务 | 需要逐步核验的复杂任务 | 多步数据加工、批处理 |

模式钉住 `channel` / `tier` / `finalCheck` / `review` / `protocolLevel` / `enablePlan` 这组结构
语义；数值项仍可覆盖——`compactionHighPercent` / `compactionLowPercent` 优先于模式默认水位。
`modeA` 的 `review:false` 是模式语义本身。

## 它如何省 token

- **观测句柄化**：大结果只回句柄 + 摘要；`tf-peek` 按行段/符号/查询取回，未命中给候选。
- **span 账本去重**：已投递的行区间不重复注入（`[unchanged]`），新读段只回增量。
- **确定性压缩**：压缩水位由 `usage` 反馈驱动或固定；只丢到低水位所需的最少旧块，摘要 +
  原文句柄化 + planned-rebase；投影不变时跳过并记 `compaction-no-progress`。
- **写正文回史**：模型自己写入的文件正文与内联脚本会原样回史，避免下一步“忘记自己写过
  什么”而读回/重写。
- **单次观察上限**：`observationMaxChars` 给每次工具结果设硬上限，超限头尾裁剪，原文仍可
  按句柄取回。
- **只读检查脚本自动代跑**：本步写了 `check*/test*/verify*` 脚本却没运行时，插件代跑一次，
  把真实输出注入下一请求；脚本含写/删/子进程迹象则跳过（默认开启，`autoRunCheckScript`）。
- **交付守卫**：`modeA` 在“点名产物尚未落地、本步只有写入”时保留一条最简续接，不要求
  `tf-final`；产物落地后写测试不再被“赶紧结束”的提醒打断。

### 失败诊断与成本

- StreamBash 命令失败且输出过长时，可从被裁掉的中段保留完整诊断行。编辑多处匹配时，仅从校验一致的已读快照提示候选行号。
- Mode A 使用 deepseek-v4.1-flash 时默认单次输出上限为 24,576 tokens。显式上限优先，limits.maxTokens 设为 0 可委托供应商。设有正 thinkingBudget 时不加这层默认值。
- 默认路由下，普通取证只给推理建议。准备验证交付脚本时输出上限可降到 5,120，运行辅助脚本或处理空转时可降到 8,192。明确通过后的收尾可降到 4,096，同一检查连续通过后可降到 3,072。降档只影响下一请求。输出触顶后本任务保留完整上限。
- 显式 `limits.maxTokens` 或 `limits.thinkingBudget`（含 0）优先。`reasoningTarget` 是提示中的建议值，`requestedMaxTokens` 是发给供应商的总输出上限。台账的 `budgetPhase`、`budgetReason`、`budgetReduced` 分别说明阶段、决策依据和是否降档。原样上下文、非模式 A 和其他模型不启用动态上限。
- 请求台账新增首段内容延时、流耗时和请求用量。回合台账另列任务级用量。仅推理触顶时提示下一步行动，后续正常响应无需重复续写。

## 控制面

三个入口操作同一份 `<stateDir>/control.json`（原子写盘，坏文件告警回默认、绝不阻断装载）：

- **终端交互栏**：`dsh-stream-agent bar`——三模式快选、`u` 编辑上限、`f/v/x` 切开关、
  `l` 中英、`?` 指南、`r` 重置、`q` 退出。
- **CLI**：`mode a|b|c` / `channel` / `tier` / `fold` / `final` / `raw` / `lang` / `limits` /
  `intents` / `protocol` / `status --json` / `help`。
- **桌面控制页**：三模式卡片；参数与开关默认折叠；上限编辑区含压缩高/低水位、运行状态、
  宿主 preset 名册（只读）与中英切换。

**装配里显式写的配置永远压过面板选择。**

## 全量测试结果（110 题）

同一套 110 题、5 分片并发、`deepseek-v4.1-flash`（high）、opencode-go 路由；成本按峰值价
折算（命中 0.04 / 未命中 2 / 输出 8 元每百万 token），取自 bench 记账代理的逐请求 usage；
baseline 为无插件同题、同 5 并发口径。

| 臂 | 通过 | 总成本 | 单题均价 | 请求 | 输出 token |
| --- | ---: | ---: | ---: | ---: | ---: |
| baseline（无插件） | 92/110（83.6%） | ¥12.7338 | ¥0.1158 | 1263 | 952,367 |
| v0.6.5（modeA） | **88/110（80.0%）** | **¥8.8004** | **¥0.0800** | **619** | **878,326** |

v0.6.5 相对 baseline：成本 **−30.9%**，请求 **−51.0%**，输出 −7.8%，通过率 −4 题，
每题解出成本 ¥0.1000（baseline ¥0.1384）。`modeA` 的取舍是“更省请求与输出，少数代码题
缺少自检”；v0.6.5 补了纯写/脚本续接、只读检查脚本代跑、`read_required` 旁路、inline python
的 `sys.path`、伪工具调用纠错、回执模板识别与空步续接。

> 上表为同一 build、同一 5 分片、同一模型与路由的一轮完整 110 题测试；全部结果如实计入，
> 未做结果替换。单轮冒烟的方差较大，不单独引用。

## 安装与快速开始

```bash
# 1) 从 npm 安装（目标 profile 需已存在）
dsh plugin add @hugesb/dsh-stream-agent --profile stream

# 2) 启动自证：stderr 出现 TAKEOVER-ACTIVE … profile=stream
dsh --profile stream

# 3) 运行中调整：三模式 / 上限 / 开关
dsh-stream-agent bar
```

仓库内还提供 `profiles/stream`（含 preset bundle）与 `profiles/stream-headless` 模板；
开发机可按 [profiles/stream/README.md](./profiles/stream/README.md) 用 `file:` 方式引入。

接管说明：`stream-agent` entry 的 `inject` 与宿主内建 `agent-loop` 的必需服务对齐（含
`systemPrompt` / `sessionProjections`）；0.3.0+ 的 `sessionData` 由 loop 内部在服务可用时通过
`ctx.inject(['sessionData'], …)` 建授权子作用域，0.2.x 缺失该服务时不阻塞加载。

零安装试跑（`--patch` 临时叠加，不改 profile）：

```bash
export DEEPSEEK_API_KEY=sk-...
cd <本包根目录>
dsh --profile headless --patch ./patches/takeover.yml headless "在当前目录建 hello.txt，写一行 hello，再读回来确认"
```

## 命令参考（25 条）

语法权威是 `src/kernel/parser.ts`；闭环语义见 [docs/protocol.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/protocol.md)。

| 命令 | 作用 | 结果去向 |
| --- | --- | --- |
| `tf-write` | 写文件（body = 正文原文） | 成功只记台账；失败注入 `[tf-stream:error]` |
| `tf-read` | 读文件（可 `offset`/`limit`；投影属性 `select`/`head`/`count`） | 首次/变化完整注入；有投影属性时只注入声明形状 |
| `tf-edit` | 精确替换（`OLD`/`NEW` 三段式） | 成功只记台账；匹配失败结构化报错 |
| `tf-append` | 只追加（可选 `anchor`） | 成功只记台账 |
| `tf-grep` | 内容搜索，只回匹配行（带行号） | 首次/变化完整注入；超限句柄化 |
| `tf-glob` | 文件名搜索，只回路径 | 同上 |
| `tf-bash` | 执行命令（Windows → `streambash` 原生 POSIX shell；POSIX → `bash`） | 输出完整回灌（未变化时去重一行） |
| `tf-peek` | 按句柄取回（行段 / 符号 / `offset` / `query`） | 按需注入；未命中给候选 |
| `tf-history` | 回查已压缩/退役区间的归档原文（BM25F；`queries` 多关键词，或 `handle` + `from_line/to_line` 按 `[L#]` 行号读） | 命中注入 `[tf-history hits=N]`；零模型、确定性 |
| `tf-plan` | 声明/修订计划与验收项 | 状态在驱动器侧，请求只注差分 |
| `tf-final` | 收尾（`summary` 含答案原文） | 有未验证验收项时判过早；流末正文可同轮交付 |
| `tf-code` | 程序化工具调用（标准通道默认关闭；`modeC` 主要入口） | 上限内完整注入；超限骨架 + 句柄 |
| `tf-ask` | 阻塞式提问 | 回答完整注入 |
| `tf-skill` | 装载技能 | 技能说明完整注入 |
| `tf-call` | 通用调用通道：`name` = 宿主工具名，body = JSON 参数 | 按宿主工具分族 |
| `tf-changes` | 变更回执目录（可加 `path` 过滤） | 结果完整注入 |
| `tf-diff` | 某次回执的快照 diff | 结果完整注入 |
| `tf-revert` | 守卫式回滚（`change` + `expected` 双重校验） | 恢复 before 内容；冲突结构化失败 |
| `tf-batch` | 声明式批量执行（N 个只读操作合成 1 次调用） | 逐操作投影合成一个观测块 |
| `tf-verify` | 内容寻址校验（`path` 与 `sha` 比对，需 `contentIdentity`） | 只回一行匹配/失配结果 |
| `tf-mv` | 移动/重命名 | 成功只记台账 |
| `tf-rm` | 删除文件/目录 | 成功只记台账 |
| `tf-mkdir` | 创建目录 | 成功只记台账 |
| `tf-stat` | 查询路径事实 | 完整注入 JSON |
| `tf-yield` | 让出当前回合但任务未完成 | 以 blocked 上报，不记 completed |

公共属性：`id`（缺省自动编号）、`depends_on`（成环具名失败）、`accepts`（验收关联）。
两条协议纪律：**不要读自己刚写过的文件**、**不要用 `tf-bash` 做搜索**。

## 配置与上限

默认数值面 = thinkflow 对齐层：`keepRecent=30` / `maxSummaryChars=16000` /
`maxReadChars=200000` / `maxReentries=8`，加传输五键。**轮数上限（maxSteps）一律不预设**。

```bash
dsh-stream-agent limits                                   # 全部键 + 默认值 + 生效值
dsh-stream-agent limits --set maxTokens=8192,maxRetries=3
dsh-stream-agent limits --set compactionHighPercent=80,compactionLowPercent=30
dsh-stream-agent limits --reset
```

三级来源（低 → 高）：`control.json` < `STREAM_AGENT_LIMITS` < 装配 `config.limits`，
再叠 `limitsByChannel` / `limitsByTier`。**改上限不抹通道，改通道不抹上限。**

行为开关：`contextFold`（默认开）/ `finalCheck`（默认开；modeA/`modeC` 关闭）/
`contextRaw`（默认关）/ `review`（modeA 固定关）/ `autoRunCheckScript`（默认开）。

## 已知边界

| 面 | 事实 |
| --- | --- |
| 执行面 | 代码通道 `preset` 来源下插件完全不执行代码；代码通道无验收闸；单次提权只在可选段；沙箱只覆盖文件效果 |
| 传输面 | `max_tokens` / `stream_options` / `thinking` 经宿主 `llm.stream` 透传；插件不直连 HTTP |
| 水位面 | feedback 模式依赖模型侧 `usage`；适配器不上报且 `streamUsage=0` 时只有安全网压缩 |
| 语义面 | `tf-plan` 验收项只存内存（resume 要重新声明）；协议档位构造期冻结 |
| 交付面 | Mode A 对缺少点名产物的任务提醒一次，遇到仅推理停止时可再利用一次任务级恢复。仍缺失时可进入 blocked。 |
| 显示面 | 实时帧只送思考过程，正文在该步落盘后一次性出现 |

## 设计边界：不改变模型智力

插件不改权重、不改采样参数、不设思考预算（默认 `0` = 委托 provider），不注入“少想/别想”
类指令，也不读取、改写或回写思考通道；`reasoning-delta` 只用于显示。完整清单见
[docs/intelligence-neutrality.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/intelligence-neutrality.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [PROTOCOL-v1.md](./PROTOCOL-v1.md) | 协议规范（命令 / 属性 / 增强段） |
| [docs/protocol.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/protocol.md) | 协议语法与闭环语义 |
| [docs/limits.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/limits.md) | 上限全表、三级来源、压缩水位 |
| [docs/architecture.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/architecture.md) | 分层与装配 |
| [docs/channel-matrix.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/channel-matrix.md) | 通道 × 档位能力矩阵 |
| [docs/intelligence-neutrality.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/intelligence-neutrality.md) | 设计边界：不改变模型智力 |
| [docs/limitations.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/limitations.md) | 已知限制长清单 |
| [docs/testing-playbook.md](./docs/testing-playbook.md) | 测试规范与接手手册（本地用例 / Bench / 口径 / 红线 / SOP） |

## License

Apache-2.0。第三方归属与派生声明见 [NOTICE](./NOTICE)。

## 致谢

本插件自 [xuxiang/thinkflow](https://github.com/xuxiang/thinkflow) 派生而来（MIT，
Copyright (c) 2026 沐雪清泽）：`tf-*` 命令族语义基、解析器、压缩与取回策略、单流
“前缀单调 + 命令闭包即派发”骨架均移植自 thinkflow（Python → TypeScript 语义重写）。
双通道化、控制面、模型反馈水位与上下文治理增强为本插件自有工作。

全量评测的 110 道题来自 **larrye135 的 dsh-bench**，感谢其整理与公开；本文所有通过率与
成本数字均在该题集上测得。
