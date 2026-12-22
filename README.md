# dsh-stream-agent

**v0.8.0** 支持直接用正文回答。模型可以自行安排任务阶段、决定何时停止，以及是否使用 `tf-final`。文件名、格式和验收要求保留在用户原文中，插件不会据此追加命令、运行脚本或拦截回答。

正常响应中有命令且未明确结束时，驱动器会把工具结果带入下一请求。命令续跑没有内置次数上限。原生输入窗口默认为 **1,000,000 tokens**。

**v0.8.0** 在 A 模式下为 DeepSeek V4 系列默认启用原生函数调用。`read_file`、`write_file`、`edit_file`、`shell`、`grep`、`peek` 统一通过既有 tf 命令执行。模型收到与调用 ID 匹配的工具结果。使用 `functionTools: false` 可恢复纯文本协议。显式自定义提示词、协议正文或分段、宿主原生工具面和 plan 装配保留原入口。详见[传输与上下文](./docs/limits.md)。

A 模式使用文本协议时，纯工具步骤用完整的原协议标签记录成功调用，每条都带 ID。只有能按原样解析的调用才会进入助手历史，长脚本和超长正文保留在独立的数据块中。工具执行结果单独返回。连续多次长推理并改写同一路径时，每回合最多提示一次，提示随正常工具结果返回。思考强度、输出上限和结束时机不受这条提示影响。

R3 在工具失败时优先保留标准错误和末尾异常。Python 辅助脚本建议使用 .tf-tmp/task_probe.py 这类名称，以免遮蔽标准库。A 模式遇到连续多组本机计时时，可在已有请求里汇总各组耗时范围。详见[触发条件](./docs/limits.md)。

![ci](https://github.com/54dsb1/dsh-stream-agent/actions/workflows/ci.yml/badge.svg)
![license](https://img.shields.io/badge/license-Apache--2.0-blue.svg)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/54dsb1/dsh-stream-agent)

简体中文 · [English](./README.en.md)

**DeepSeek Harness 的单流工具插件。** 一次请求可以包含多条命令。命令闭合后即可派发，独立命令可以并行。工具结果以原文、投影或句柄返回，模型可按需取回细节。压缩、切段和通道切换会显式重置缓存并记录原因。

| 项 | 值 |
| --- | --- |
| 当前版本 | `0.8.0`（协议规范 v1.8.0，见 [PROTOCOL-v1.md](./PROTOCOL-v1.md)） |
| npm | [`@hugesb/dsh-stream-agent`](https://www.npmjs.com/package/@hugesb/dsh-stream-agent) |
| 宿主 | DeepSeek Harness ≥ `0.2.2-rc.1`（含 `0.3.0-alpha.1` / `0.3.0-rc.2`；SessionData 架构与 Cordis 4.2 已适配） |
| 运行时 | Node ≥ 22.18（原生类型擦除，零 npm 依赖） |
| 许可 | Apache-2.0（第三方归属见 [NOTICE](./NOTICE)） |
| 构建产物 | `dist/` 57 个文件 |
| 单元测试 | 1357 用例 / 1357 通过（含定向复测，启用 DSH 0.2.2-rc.1 会话校验器） |

---

## 这个插件适合什么

上下文治理优先使用本地处理。超预算时先压缩尚未发出的观测，保留诊断和可回读的句柄。明确引用之前文件或诊断的请求可自动附上少量同会话归档证据。可使用 `tf-history` 按句柄和行号继续查看。

插件可以处理以下任务，也支持纯文字回答。

- 多文件读写与重构（配置、脚本、文档、表格）；
- Excel / CSV / Word / 文本批处理，要求写回指定文件或工作表；
- 代码修复、补全、跑测试并按失败修正；
- 仓库级检索、统计、跨文件一致性检查；
- 长文多步任务：先收集证据，再计算，最后把答案写到指定文件。

实际可用工具由宿主提供。涉及图形界面、浏览器或网络的操作取决于当前会话的工具和权限。

## 合适的工作面

| 面 | 建议 |
| --- | --- |
| 宿主 | DSH `headless` / `desktop` / `stream` profile；标准通道不依赖 PTC，代码通道需要宿主 PTC preset 或 bridge |
| 模式 | 日常任务可选 `modeA`，需要完整协议或任务清单可选 `modeB`，PTC 工作流可选 `modeC` |
| 工具 | 文件读写、shell、检索、批量执行；插件不接管 GUI、浏览器或外部网络 |
| Windows shell | `tf-bash` 默认走 `streambash`（自带原生 POSIX shell，零依赖、无登录壳；见 [docs/streambash.md](./docs/streambash.md)）；未实现语法自动回退 Git Bash |
| 任务粒度 | 可以只问一个问题，也可以在同一任务中组合查询、编辑和计算 |
| 上下文 | 长任务给仓库/目录边界和关键文件，不要把整库粘进提示词 |

## 建议的提示词写法

说明目标和范围即可。需要特定文件、格式或测试时，可以在任务中写明。插件将这些要求原样交给模型，不从任务文字推断命令、交付路径或结束条件。

```text
解释这段配置为什么会影响启动速度，只需要文字说明。
```

```text
在当前目录修复 solution.py，使 pytest 全绿。只改 solution.py，不要改测试文件；
完成后运行 pytest，并把失败输出贴出来。
```

```text
读取 input.xlsx 的 OUT CAS 工作表，按 B 列编号汇总 E 列金额，写入同表 K 列；
保留原格式，输出到 output.xlsx。
```

上述三种请求都可以直接以正文结束。工具调用和最终回答的形式由模型决定。

## 三种工作模式

控制面只暴露三种**工作模式**（底层仍由“执行通道 × 上下文档位”两轴实现，装配里可直接写两轴）：

| | `modeA` 精简 | `modeB` 复核 | `modeC` PTC兼容 |
| --- | --- | --- | --- |
| 模型侧入口 | DeepSeek V4 原生函数或 `tf-*` 精简文本协议 | `tf-*` 命令（完整协议） | 单一 `run_code` 程序（或受限 `tf-code`） |
| 清单与结束 | 可直接回答 | 可选 `tf-plan` 清单，正文和 `tf-final` 均可结束 | 按 PTC 接口调用工具，支持正文结束 |
| 上下文治理 | 句柄 / 去重 / 压缩 / 写正文回史全保留 | 同左，压缩更保守 | 同左 |
| 适用 | 成本敏感的日常任务 | 需要完整工具说明的复杂任务 | 多步数据处理 |

模式钉住 `channel` / `tier` / `review` / `protocolLevel` / `enablePlan` 这组结构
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
- **结果回灌**。读、写、执行以及重复命令的回执都能触发下一请求。显式结束后不会补发验证请求。插件不会代跑检查脚本、添加尾换行或执行计划里的验收表达式。

### 失败诊断与成本

- StreamBash 命令失败且输出过长时，可从被裁掉的中段保留完整诊断行。编辑多处匹配时，仅从校验一致的已读快照提示候选行号。
- 默认由供应商控制输出与思考额度。显式 `limits.maxTokens` 和 `limits.thinkingBudget` 仍然生效。`observeBudgetTokens` 用于观测，不拦截命令。
- 显著重复推理只产生提示。只有思考、没有动作或正文时，可收到通用续行提示。请求台账记录首段延时、流耗时和用量。

## 控制面

三个入口操作同一份 `<stateDir>/control.json`（原子写盘，坏文件告警回默认、绝不阻断装载）：

- **终端交互栏**：`dsh-stream-agent bar`——三模式快选、`u` 编辑上限、`f/x` 切开关、
  `l` 中英、`?` 指南、`r` 重置、`q` 退出。
- **CLI**：`mode a|b|c` / `channel` / `tier` / `fold` / `raw` / `lang` / `limits` /
  `intents` / `protocol` / `status --json` / `help`。
- **桌面控制页**：三模式卡片；参数与开关默认折叠；上限编辑区含压缩高/低水位、运行状态、
  宿主 preset 名册（只读）与中英切换。

**装配里显式写的配置永远压过面板选择。**

## 历史对比（110 题，v0.6.5）

下表保留早期版本的测量结果。v0.7.7 的模型表现需在原生 1,000,000 输入窗口下单独测量。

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
| `tf-plan` | 可选任务清单 | 记录条目和修订，不影响结束 |
| `tf-final` | 可选的显式结束 | 可用 `summary` 给出回答，省略时可使用正文 |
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
| `tf-yield` | 兼容旧调用 | 主动结束本回合，不触发额外请求 |

公共属性包括 `id`（可自动编号）和 `depends_on`（依赖成环会报错）。旧属性 `accepts` 不再触发验收。

## 配置与上限

默认 `maxInputTokens=1000000`、`keepRecent=30`、`maxSummaryChars=16000`、`maxReadChars=200000`。`maxSteps` 和 `stallReentries` 默认无限制，`maxReentries` 仅作为停滞上限的旧名。工具并发数独立于请求次数。

```bash
dsh-stream-agent limits                                   # 全部键 + 默认值 + 生效值
dsh-stream-agent limits --set maxTokens=8192,maxRetries=3
dsh-stream-agent limits --set compactionHighPercent=80,compactionLowPercent=30
dsh-stream-agent limits --reset
```

三级来源（低 → 高）：`control.json` < `STREAM_AGENT_LIMITS` < 装配 `config.limits`，
再叠 `limitsByChannel` / `limitsByTier`。**改上限不抹通道，改通道不抹上限。**

`contextFold` 默认开启，`contextRaw` 默认关闭。`review` 控制部分文件操作的检查和重复失败提示。详见[上限说明](./docs/limits.md)。

## 已知边界

| 面 | 事实 |
| --- | --- |
| 执行面 | PTC 的 `preset` 来源由宿主执行。文件沙箱和提权约束继续生效 |
| 传输面 | `max_tokens` / `stream_options` / `thinking` 经宿主 `llm.stream` 透传；插件不直连 HTTP |
| 水位面 | feedback 模式依赖模型侧 `usage`；适配器不上报且 `streamUsage=0` 时只有安全网压缩 |
| 语义面 | 正常结束只表示模型停止。插件不判断回答是否满足用户提出的文件、测试或格式要求 |
| 异常面 | 流错误或意外中断每回合共用一次恢复机会。错误的 DSML/invoke 调用连续最多纠正三次，工具返回结果后重新计数，包括 Shell 非零退出和句柄取回。耗尽后记录故障并停止，用户主动取消直接生效 |
| 显示面 | 实时帧只送思考过程，正文在该步落盘后一次性出现 |

## 设计边界：不改变模型智力

插件不改模型权重和采样参数。原生函数路径在本回合内可按宿主约定向同一模型续传完整的工具调用和推理块。`reasoningStrategy: drop-stale` 可关闭推理续传。思考通道可用于显示、统计和重复推理检测，其中的命令不会执行。详见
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
