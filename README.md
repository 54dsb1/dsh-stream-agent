# dsh-stream-agent

![ci](https://github.com/54dsb1/dsh-stream-agent/actions/workflows/ci.yml/badge.svg)
![license](https://img.shields.io/badge/license-Apache--2.0-blue.svg)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/54dsb1/dsh-stream-agent)

简体中文 · [English](./README.en.md)

**给 DeepSeek Harness 换一颗单流的心。** 把“模型看到什么、何时被打断”从回合制改成单流协议：
一次请求内写完全部命令、闭合即派发、独立命令并行；工具结果默认只回句柄，要细节按行段取回；
上下文在计划性换基前只追加，压缩、切段与通道切换会显式重置缓存并记账。

| 项 | 值 |
| --- | --- |
| 当前版本 | `0.6.4`（协议规范 v1.6.0，见 [PROTOCOL-v1.md](./PROTOCOL-v1.md)） |
| npm | [`@hugesb/dsh-stream-agent`](https://www.npmjs.com/package/@hugesb/dsh-stream-agent) |
| 宿主 | DeepSeek Harness ≥ `0.2.2-rc.1` |
| 运行时 | Node ≥ 22.18（原生类型擦除，零 npm 依赖） |
| 许可 | Apache-2.0（第三方归属见 [NOTICE](./NOTICE)） |
| 构建产物 | `dist/` 52 个文件 |
| 单元测试 | 1217 用例 / 1216 通过 |

---

## 快速开始

**正式形态：装进专用 profile**（本插件只允许装进 `stream` / `stream-headless`，误装 `web` / `desktop`
会被前置校验拒绝，绕过则以 `E_DOUBLE_LOOP` 具名失败——不静默共存）：

```bash
# 1) 从 npm 安装（目标 profile 需已存在）
dsh plugin add @hugesb/dsh-stream-agent --profile stream

# 2) 启动自证：stderr 出现 TAKEOVER-ACTIVE … profile=stream
dsh --profile stream

# 3) 卸载：bundle 整层消失，宿主 loop 原子恢复
dsh plugin remove @hugesb/dsh-stream-agent --profile stream
```

仓库内还提供 `profiles/stream`（含 preset bundle）与 `profiles/stream-headless` 模板；
开发机可按 [profiles/stream/README.md](./profiles/stream/README.md) 用 `file:` 方式引入。
装卸回归演练（可选）：`node scripts/install-cycle.mjs --dsh dsh --profile stream --rounds 10`。

**零安装试跑**（`--patch` 临时叠加，不改 profile、命令结束即失效；只验“接管 + 协议 + 单流执行”）：

```bash
export DEEPSEEK_API_KEY=sk-...
cd <本包根目录>
dsh --profile headless --patch ./patches/takeover.yml headless "在当前目录建 hello.txt，写一行 hello，再读回来确认"
dsh-stream-agent bar          # 想先调上限再跑任务：按 u 进入上限编辑
```

---

## 工作原理

控制面只暴露三种**工作模式**（底层仍由“执行通道 × 上下文档位”两轴实现，装配里可直接写两轴做高级配置）：

| | `modeA` 精简 | `modeB` 复核 | `modeC` PTC兼容 |
| --- | --- | --- | --- |
| 模型侧入口 | `tf-*` 命令（`minimal` 协议） | `tf-*` 命令（完整协议） | 单一 `run_code` 程序（或受限 `tf-code`） |
| 复核/验收 | 关闭（不要求 `tf-final`、不催跑、不回执续接） | 保留 v0.6.3 行为（`tf-plan` + `accepts` + 流末验收） | 无验收闸 |
| 上下文治理 | 句柄 / 去重 / 压缩 / 写正文回史全保留 | 同左，压缩更保守 | 同左 |
| 适用 | 成本敏感、交付物明确的日常任务 | 需要逐步核验的复杂任务 | 多步数据加工、批处理 |

模式钉住 `channel` / `tier` / `finalCheck` / `review` / `protocolLevel` / `enablePlan` 这组结构
语义；数值项仍可覆盖——limits 的 `compactionHighPercent` / `compactionLowPercent` 优先于模式默认
水位，其余 limits 照常生效。`modeA` 的 `review:false` 是模式语义本身（面板不可单独关）。

**代码通道（`modeC`）来源判定是显式优先**：`codeChannelSource: 'preset' | 'bridge'` 直接钉死；`'auto'` 时先探测
宿主 PTC preset 工具面、再探测 `ctx.ptcRuntime`。探测是**惰性实时**的——会话创建与切换通道时
现取宿主服务重新判定，PTC preset 按窗口/会话后挂载也能进入；两种来源都没有 → **拒绝进入代码
通道并回退标准通道**（不静默降级）。`bridge` 来源支持 `sandbox_permissions` **单次提权**（与 `justification` 成对，
经宿主审批，只覆盖本次执行）。

**上下文治理**（两条通道共用）：

- **观测句柄化**：大结果只回句柄 + 摘要；`tf-peek` 按行段/符号/查询取回，未命中给候选。
- **span 账本去重**：已投递的行区间不重复注入（`[unchanged]` 一行），新读段只回增量。
- **确定性压缩**：压缩水位由模型侧 `usage` 反馈驱动（`feedback`，默认）或显式固定（`fixed`）；
  压缩仍走“只丢到低水位所需的最少旧块 + 摘要 + 原文句柄化 + planned-rebase”。投影不变小时
  跳过并记 `compaction-no-progress`，不做无收益 rebase。
- **写正文回史**：模型自己写入的文件正文与内联脚本代码会以原样回史，避免下一步“忘记自己写过
  什么”而读回/重写；单文件与单步都有上限，超限显式标注可用 `tf-read` 取全文。
- **单次观察上限**：可选 `observationMaxChars` 给每次工具结果的注入体积设硬上限（对投影后的
  文本同样生效），超限头尾裁剪，原文仍可按句柄/落盘文件取回。
- **结构化步骤摘要**：每步命令与结果只落一行式事实；空正文步落一条中性 ACK，不回放可供模仿
  的系统回执模板。
- **交付与验证**：`tf-plan` 验收项、过早 `tf-final` 拦截、写后未交付续跑、产物文件提醒、
  `taskState`（硬约束/验收项/文件版本/失败证据）。本步写了 `check*/test*/verify*` 一类只读
  检查脚本却未运行时，插件可代为执行一次并把真实输出注入下一请求；脚本正文含写/删/子进程
  迹象则跳过，回退到“去跑吧”回执。
- **结果投影**：bash/code 的测试失败只投影失败断言/关键栈，grep/glob 只投影匹配行，原文按
  句柄取回；是否投影由自适应规则决定，不划算时退回既有裁剪。
- **前缀断言**：wire 边界逐字节校验承诺前缀；合法换基点显式记账并重置缓存。

**压缩水位**：

| 模式 | 触发 | 高水位 | 低水位 |
| --- | --- | --- | --- |
| `feedback`（默认） | `usage` 实际占用 ≥ 学习高水位，或供应商报告上下文溢出 | 实测占用率 + 10 个百分点（上限 95%）；溢出后回退到溢出点之下 | 压缩后首个请求的实际占用率 |
| `fixed`（显式水位键） | 输入估算 ≥ `highWater × maxInputTokens` | 用户配置 | 用户配置 |

无 `usage` 反馈时（如 `streamUsage=0`）feedback 模式只在估算到 95% 安全网时压缩，避免硬溢出。
以上水位判定都要求 `maxInputTokens > 0`（占用率分母）；未设置时不做预算压缩。

**wire 传输面**（请求装配语义，数值默认即 thinkflow 出厂预设，随时可改）：

| 设置 | limits 键 | 默认 | 行为 |
| --- | --- | --- | --- |
| 输出预算 | `maxTokens` | `0` | `>0` 时请求携带 `max_tokens`；`0` = 委托给 provider |
| 思考预算 | `thinkingBudget` | `0` | `>0` 时携带 `thinking.budget_tokens`（≥1024 生效） |
| 思考形态 | `thinkingMode` | `disabled` | `enabled` 或 provider 特定 type → 携带 `thinking`；`enabled` 且未给 effort 时取 `high` |
| 流式用量 | `streamUsage` | `0` | `1` → 携带 `stream_options.include_usage`；也是 feedback 水位的数据源 |
| 建连重试 | `maxRetries` / `retryBackoffMs` | `2` / `1000` | 只覆盖建连失败；流中途错误不重试 |

原生工具声明在面内 → 请求携带 `tools` + `tool_choice: 'auto'`；未声明 → 两者都不发。传输设置在
每个请求发送前从生效 limits 逐项组装，控制面板 / `limits --set` / 装配 config 改完即生效。

**推理回传策略**（`reasoningStrategy`）：

- `provider-required`（默认）：assistant 消息按宿主原样携带 source（含 provider 会话续传状态）。
- `drop-stale`：保留 source 壳、剥离 replayState——推理/回放状态绝不回传，每请求无状态。

**思考通道边界**：`reasoning-delta` 只用于显示思考，不参与 `tf-*` 解析或执行。思考区出现真实
命令时，插件记录一次可恢复的 `protocol-error:reasoning-channel` 并向下一请求注入一次纠正；
命令不会在思考通道执行。

---

## 配置面

**默认数值面 = thinkflow 对齐层**：`keepRecent=30` / `maxSummaryChars=16000` /
`maxReadChars=200000` / `maxReentries=8`，加传输五键。**轮数上限（maxSteps）一律不预设**——
插件永不替你决定“干到多少轮算够”；未设 = 不限制，用户显式定义的键逐项覆盖默认层。

### 行为开关

`contextFold`（上下文折叠，默认开）/ `finalCheck`（流末验收，默认开；PTC兼容模式置灰）/
`contextRaw`（完全不处理，默认关；开启时强制停用压缩/折叠/去重/截断）。入口：终端 `f` / `v` / `x`，
`dsh-stream-agent fold|final|raw on|off|toggle`，装配 config，桌面页。

### 常用治理开关

- `requireDeliveryFileMutation`：只有真实文件修改才能满足交付门槛（只读 final 不算完成）。
- `writeReceiptReentry`：只写未交付时注入回执并续跑（默认开）。
- `taskState`：每次重入携带结构化任务状态（默认 `finalCheck:false` 时开启）。
- `resultProjection`：结果投影（默认 `finalCheck:false` 时开启）。
- `observationMaxChars`：单次观察注入硬上限（默认 0 = 不设）。
- `budgetDiscipline`：可选的预算提醒（默认关；只提示、不拦截命令）。

### 实验开关（默认关，按需开启）

`contentIdentity` / `speculativePrefetch` / `resultLifecycle` / `toolIndexing` /
`branchPrewrite` / `codeLoop` / `propheticFinal` / `verifyScript` / `mergeBatchFeedback`；
`noteLog` 默认 `auto`（首次压缩后自动开启 durable 笔记块）。

### 用户上限

```bash
dsh-stream-agent limits                                   # 列出全部键 + 默认值 + 生效值
dsh-stream-agent limits --set maxTokens=8192,maxRetries=3
dsh-stream-agent limits --replace codeMaxWallMs=120000    # 整组替换
dsh-stream-agent limits --reset
STREAM_AGENT_LIMITS="maxTokens=8192;keepRecent=50" dsh ...   # 一次性试跑，不写盘
```

按组：预算（`maxSteps` / `maxInputTokens` / `observeBudgetTokens`）、取回（`peekBudgetChars` /
`maxReadChars` / `readFeedbackLimit` / `toolResultChars` / `nativeResultLimit` …）、压缩
（`keepRecent` / `maxSummaryChars` / `segmentMaxChars` …）、换基/重入（`maxRebasesPerTurn` /
`maxReentries` / `stallReentries` …）、执行（`maxParallelToolCalls` …）、传输（`maxTokens` /
`thinkingBudget` / `streamUsage` / `maxRetries` / `retryBackoffMs`）、代码（`codeMaxSubcalls` /
`codeMaxOutputBytes` / `codeMaxWallMs`）。三级来源（低 → 高）：`control.json` <
`STREAM_AGENT_LIMITS` < 装配 `config.limits`，再叠 `limitsByChannel` / `limitsByTier`。
**改上限不抹通道，改通道不抹上限。**

“不设上限”不会无限打转——收敛靠**信息面判据**：同一拒绝事由已提示过且此后零新增 ok 命令 →
不再重复注入，本步收场 `blocked`；做了新工作则照常重新提示。

---

## 命令参考

语法权威是 `src/kernel/parser.ts`（`COMMAND_NAMES`）；闭环语义见 [docs/protocol.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/protocol.md)。

| 命令 | 作用 | 结果去向 |
| --- | --- | --- |
| `tf-write` | 写文件（body = 正文原文） | 成功只记台账；失败注入 `[tf-stream:error]` |
| `tf-read` | 读文件（可 `offset`/`limit`；投影属性 `select`/`head`/`count`） | 首次/变化完整注入；有投影属性时只注入声明形状；自写路径默认同样全文注入 |
| `tf-edit` | 精确替换（`OLD`/`NEW` 三段式） | 成功只记台账；匹配失败结构化报错，不模糊匹配 |
| `tf-append` | 只追加（可选 `anchor`） | 成功只记台账 |
| `tf-grep` | 内容搜索，只回匹配行（带行号） | 首次/变化完整注入；超限句柄化 |
| `tf-glob` | 文件名搜索，只回路径 | 同上 |
| `tf-bash` | 执行命令（Windows → `pwsh`；POSIX 环境 → `bash`） | 输出完整回灌（未变化时去重一行） |
| `tf-peek` | 按句柄取回（行段 / 符号 / `offset` / `query`） | 按需注入；未命中给候选 |
| `tf-plan` | 声明/修订计划与验收项 | 状态在驱动器侧，请求只注差分 |
| `tf-final` | 收尾（`summary` 含答案原文） | 有未验证验收项时判过早；流末正文即可同轮交付 |
| `tf-code` | 程序化工具调用（标准通道默认关闭；`modeC` 的主要入口） | 上限内完整注入；超限骨架 + 句柄 |
| `tf-ask` | 阻塞式提问 | 回答完整注入 |
| `tf-skill` | 装载技能 | 技能说明完整注入 |
| `tf-call` | 通用调用通道：`name` = 宿主工具名，body = JSON 参数 | 按宿主工具分族（读类注入、写类回执） |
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
`tf-write` / `tf-edit` / `tf-append` 成功后自动登记可回滚的变更回执。

协议档位 `full` / `lean` / `minimal` 可在装配或命令行切换；预览与逐段统计：

```bash
dsh-stream-agent protocol --stats-only
dsh-stream-agent protocol --level minimal --no-plan
```

---

## 控制面

三个入口操作同一份 `<stateDir>/control.json`（原子写盘，坏文件告警回默认、绝不阻断装载）：

- **终端交互栏**：`dsh-stream-agent bar`——三模式快选、`u` 编辑上限、
  `f`/`v`/`x` 切开关、`l` 中英、`?` 指南、`r` 重置、`q` 退出。
- **CLI 子命令**：`mode a|b|c` / `channel` / `tier` / `fold` / `final` / `raw` / `lang` /
  `limits` / `intents` / `protocol` / `status --json` / `help`。
- **桌面控制页**：三模式卡片；参数与开关默认折叠，说明文字收进“说明”链接（点击展开）；
  上限编辑区含压缩高/低水位与运行状态、宿主 preset 名册只读展示、中英切换。

**装配里显式写的配置永远压过面板选择。**

**Windows shell**：`shellTool: auto`（默认）只在宿主 `bash` 的工具定义明确是 POSIX 实现
（Git Bash 等）时才路由到 `bash`，否则一律 `pwsh`——宿主可能把 `bash` 这个名字映射到 pwsh
执行器。真实方言由工具输出识别，方言错误每回合首次纠正一次。`shellTool: 'bash' | 'pwsh'`
可强制；显式 `toolMapping` 时不做任何改写。

**安全**：默认密钥保护拒读 `.env` / `*.pem` / `*.key` 等敏感文件（结构化失败）；模型可见输出
在登记前脱敏（密钥类赋值 → `[REDACTED]`）；变更类命令写前落意图（fsync），强杀后 resume
发现“有意图无回执” → 回合 `blocked`，人工 `intents --ack` 闭合。`tf-code` 的 shell 绑定默认
**fail-closed**，需显式放行；放行后命令串仍按词元过密钥路径检测。

---

## 设计边界：不改变模型智力

插件不改权重、不改采样参数、不设思考预算（`maxTokens` / `thinkingBudget` 默认 `0` = 委托
provider），不注入“少想/别想/缩短推理”类指令，也不读取、改写或回写思考通道——
`reasoning-delta` 只用于显示，思考区里的命令不会执行。它改的只是上下文表示与命令派发：
被裁剪或句柄化的工具结果可按 `tf-peek` / `tf-read` 取回，压缩只作用于旧消息历史，交付提醒
是事件触发的一次性事实提示、可忽略且不阻断命令。

完整清单（含可审查的代码边界与“只有用户显式设置才生效”的项）见
[docs/intelligence-neutrality.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/intelligence-neutrality.md)。

---

## 已知边界

| 面 | 事实 |
| --- | --- |
| 执行面 | 代码通道 `preset` 来源下插件完全不执行代码；代码通道无验收闸；单次提权只在可选段（默认不注入）；沙箱只覆盖文件效果，Windows 档 `partial` |
| 传输面 | `max_tokens` / `stream_options` / `thinking` 等字段经宿主 `llm.stream` 透传——宿主识别即落到 HTTP body，不识别则忽略；插件不直连 HTTP |
| 水位面 | feedback 模式依赖模型侧 `usage`；适配器不上报且 `streamUsage=0` 时只有安全网压缩。要完整反馈请设 `streamUsage=1`，并保持 `maxInputTokens > 0` |
| 语义面 | `tf-plan` 验收项只存内存（resume 要重新声明）；协议档位构造期冻结（改了要新会话）；不提供 diff 统计（用 `tf-bash git diff --stat`） |
| 显示面 | 实时帧只送思考过程，正文在该步落盘后一次性出现 |

收敛、恢复、长会话语义详见 [docs/limitations.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/limitations.md)。

---

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [PROTOCOL-v1.md](./PROTOCOL-v1.md) | 协议规范（命令 / 属性 / 增强段） |
| [docs/protocol.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/protocol.md) | 协议语法与闭环语义 |
| [docs/limits.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/limits.md) | 上限全表、三级来源、压缩水位、结构性收敛 |
| [docs/architecture.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/architecture.md) | 分层与装配（kernel 零 IO / sidecar 顺序） |
| [docs/channel-matrix.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/channel-matrix.md) | 通道 × 档位能力矩阵 |
| [docs/intelligence-neutrality.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/intelligence-neutrality.md) | 设计边界：不改变模型智力的机制清单 |
| [docs/limitations.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/limitations.md) | 已知限制长清单 |
| [profiles/stream/README.md](./profiles/stream/README.md) | 专用 profile 安装 / 卸载 / 回退 |
| [CONTRIBUTING.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/CONTRIBUTING.md) | 提交纪律 |

## License

Apache-2.0。第三方归属与派生声明见 [NOTICE](./NOTICE)。

## 致谢

本插件自 [xuxiang/thinkflow](https://github.com/xuxiang/thinkflow) 派生而来（MIT，
Copyright (c) 2026 沐雪清泽）：`tf-*` 命令族语义基、解析器、压缩与取回策略、单流
“前缀单调 + 命令闭包即派发”骨架均移植自 thinkflow（Python → TypeScript 语义重写，
逐模块清单见 [docs/porting-matrix.md](https://github.com/54dsb1/dsh-stream-agent/blob/main/docs/porting-matrix.md)）。
thinkflow 的出厂预设是本插件默认数值面与 wire 传输面的直接来源；双通道化、控制面、
模型反馈水位与上下文治理增强为本插件自有工作，与上游无关。完整归属见 [NOTICE](./NOTICE)。
