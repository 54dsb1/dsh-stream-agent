# 单流协议

> **归档说明（0.5.0 起）**：本文是 0.3.x–0.4.x 的实现参考，逐命令的细节行为仍可对照本文；
> **语义权威已迁至 [PROTOCOL-v1.md](../PROTOCOL-v1.md)**，两者冲突时以 PROTOCOL-v1 为准。
> 本文不再跟随版本修订（只修正错字与失效链接）；新增能力与通道语义只写进 PROTOCOL-v1。
> 另：本文中出现的 `power` 模式 / `enableCode` 等旧开关为 0.4.x 口径，0.5.0 由控制栏的
> 执行通道与上下文档位替代（见 [docs/channel-matrix.md](channel-matrix.md)）。

## 命令语法

模型在一次流里连续输出 `tf-*` 命令。语法以 `src/kernel/parser.ts` 为唯一权威，下面只是等价描述。

| 命令 | 属性 | 语义 | 结果处理 |
|---|---|---|---|
| `tf-write` | `path`、`content`/`patch` | 写或改文件 | 成功只记 ledger，**绝不注入** |
| `tf-read` | `path`，可选 `offset`/`limit`（1 基行号）、`offset_chars`/`limit_chars`（字符位置）、`select_key`（JSON 点路径） | 读文件；长单行可用字符窗口续读 | 读**外部文件**完整反馈一次（≤8000 字符，超限留头尾）；读**本任务 `tf-write` 写过的路径**默认同样全文注入（0.5.2 起，对齐上游 `max_content_chars=0`）；装配 `selfReadFeedback: 'receipt'` 则回退为只注入回执（`[tf-stream:receipt]`，行数 + sha256 指纹，0.2.0 O7）；补充走 `tf-peek` |
| `tf-edit`（0.3.0 F1） | `path`，可选 `replace_all`、`mode="append"`/`anchor="eof"`；body = 标记块（替换）或追加正文 | 精确替换（映射宿主 `edit`）或 EOF 追加（`fs.appendFileSync`）；不做模糊匹配 | 成功只记 ledger；失败注结构化原因 |
| `tf-append`（0.3.0 F1） | `path`，可选 `anchor`（锚点原文或 `eof`）；body = 追加正文 | 只追加不改既有内容：有字面 anchor = 锚点后插入（宿主 `edit`）；无 anchor / `eof` = `fs.appendFileSync`（失败回退 read→write） | 成功只记 ledger |
| `tf-grep`（0.3.0 F2） | `pattern`，可选 `path`/`include` | 内容搜索（映射宿主 fs-search `grep`），只回匹配行（自带行号、按文件分组） | 首次/变化完整注入；超限句柄化 |
| `tf-glob`（0.3.0 F2） | `pattern`，可选 `path`、`recursive`、`max` | 文件名搜索；显式 `recursive="true|false"` 时由驱动器遍历并标注 `已显示 X/Y` | 同上 |
| `tf-bash` | `command`、`description` | 执行命令（Windows 宿主映射到 `pwsh`） | 失败注入，成功只记 ledger |
| `tf-peek` | `handle`、`from`/`to`、`offset`/`offset_chars`、`limit_chars` | 从句柄取回行段/字符窗口；同区间重复且未变化回 `[unchanged]` | 按需注入 |
| `tf-final` | `id`、`summary`、可选 `status="partial"` | 声明任务完成（`partial` = 让出，不收敛） | 触发收束判定；同 id 携带新 summary = 覆盖最终答案（last-wins）；**有未验证验收项时判过早（F5）** |
| `tf-code` | `description`，可选 `timeout`（毫秒）；body = async TS 函数体（可擦除语法） | 程序化工具调用（PTC 桥接）：绑定 `tools.read`（＋只读宿主工具面）与**受限写族**。0.5.4 起实际口径：①写族默认禁入（`tools.write/edit/append/apply_patch` 需 `codeLoop.allowWrite: true`）；②**shell 绑定（pwsh/bash/terminal…）默认 fail-closed**（`code-loop-shell-disabled`／台账 `code-loop-secret-shell`），需 `codeLoop.allowShell: true` 显式开启，开启后命令串仍按词元过 isSecretPath；③`-EncodedCommand/-enc`、数组顶层入参等不可审计形态一律拒绝。**0.3.0 K1：默认关闭**（协议段 0 字符），显式 `enableCode: true` 才启用；内环（codeLoop）另需 `codeLoop.enabled: true` | 成功：上限内值完整注入（F3，缺省 4000 字符；内环开启时只回 head 截断投影），超限骨架+句柄；失败：结构化 `[kind retry 结论]`（K3 八类 + quota-exceeded）。**K5 配额已废**：`DEFAULT_CODE_QUOTA` 三项均为 0 = 不限制（子调用数/输出字节/墙钟由用户 `limits.codeMax*` 显式恢复）；沙箱记账（mode/denied/enforcement，`partial` 显式可见）不变 |
| `tf-mv`（0.6.2） | `from`、`to`，可选 `overwrite` | 移动/重命名（驱动器 fs） | 成功只记 ledger；目标已存在时结构化失败 |
| `tf-rm`（0.6.2） | `path`，可选 `recursive`/`force` | 删除文件/目录（驱动器 fs） | 成功只记 ledger |
| `tf-mkdir`（0.6.2） | `path`，可选 `recursive` | 创建目录（驱动器 fs） | 成功只记 ledger |
| `tf-stat`（0.6.2） | `path` | 查询路径事实 | JSON 完整注入 |
| `tf-yield`（0.6.2） | 可选 `summary`/`reason` | 回合让出（结束当前回合但任务未完成） | 以 blocked/yielded 上报，不记 completed |
| `tf-call`（0.4.0 G2） | `name`（本会话工具面内的宿主工具名）；body = JSON 参数对象 | 透传 `ctx.tools.execute`（同一 guard/sandbox 管线）；结果按宿主工具分族（web/skill/agent/ask/job → high 候选，office/goal/todo → 回执）；unknown-tool 注入带前缀匹配建议（不回灌全表）；bad-json-arguments 结构化失败；`toolSurface: off` 或无宿主面时协议段 0 字符（回退点） |
| `tf-ask`（0.4.0 §6.4） | `q` 必填；`header`/`options`（逗号分隔标签）可选 | 映射宿主 ask_user_question；用户回答完整注入；`id` 作为问题 id 回显 |
| `tf-skill`（0.4.0 §6.4） | `name`（技能名） | 映射宿主 skill；技能说明完整注入（会话级行为变更） |
| `tf-plan`（0.3.0 F5） | 无；body = `- [id] 验收项描述` 行 | 声明/修订任务计划与验收项（状态放驱动器=宿主侧；请求只注**差分**） | 命令成功时在命令上加 `accepts="<id>"` 声明回执 → 验收项记已验证；缺项/未验证 → tf-final 判过早。`enablePlan: false` 关闭（回退点） |

tf-call 是通用调用通道（G2：命令表净增 1，上限 14）：对等矩阵见 [docs/capability-parity.md](docs/capability-parity.md)。命令可带 `depends_on` 声明依赖，`accepts` 声明验收关联（F5），驱动器据此决定派发时机与收敛判定。

## 驱动器闭环语义

光有命令集不够——单流能不能跑稳，取决于这几条边界行为。全部有单测与真连取证：

| 语义 | 规则 | 解决的问题 |
|---|---|---|
| **隐式写序** | 同流内后续命令自动等待先闭合的 `tf-write`（写族 FIFO，读批并行） | 同流 `write → read` 读到旧内容 |
| **重复 id 幂等** | 同 id 同内容 = 返回原回执不重执行；同 id 不同内容 = 拒绝并要求换新 id；被拒命令可用原 id 修正重发 | 模型 id 抖动伪造成功 |
| **乐观 peek 延迟重试** | 同流 peek 未就绪句柄 → 流末 drain 后重试一次，仍无才失败 | 同流内部依赖断链 |
| **`tf-final` last-wins** | final 无副作用，同 id 携带新 summary 视为更新答案 | 模型从不换 id 却想改答案 |
| **过早 final 检测** | final 带未满足依赖或未完成命令时，注入引导让模型重发 | 提前收工 |
| **错误取因** | 逐层解包 `ToolBatchExecutionError.cause` | 失败 detail 不可定位 |
| **tf-code 隔离执行（0.2.0；0.3.0 收口；0.5.4 收紧）** | 程序体闭合即派发到宿主 PTC runtime（resolve→run）；返回值无损 JSON 句柄化，中间结果不进上下文；绑定失败对齐 ToolCallError 语义。0.3.0：回合 signal 直通（K4）、cwd 透传与沙箱事实逐次记账（K2）、八类失败 kind + 可重试结论（K3）、默认关闭显式开启（K1）。**0.5.4 行为变更**：写族默认禁入（`codeLoop.allowWrite` 才放行）、shell 绑定默认 fail-closed（`codeLoop.allowShell` 才放行，且仍需通过密钥路径检测）、K5 三项配额默认 0 = 不限制（旧 64 子调用/256KiB/300s 已废） | 重型数据加工只回结论不回过程；取消/超限/沙箱拒绝都有具名失败与账本记录 |
| **自写回验（O7）** | `tf-read` 命中本任务 `tf-write` 已写过的路径（分隔符规范化后比对）：0.5.2 起默认回灌全文（`selfReadFeedback: 'full'`，对齐上游 `max_content_chars=0`）；`selfReadFeedback: 'receipt'` 为 0.4.x 回退点，命中时注入 `[tf-stream:receipt]`（行数 + sha256） | 写批任务"写 → 读回验"循环：默认让模型看见自己写的原文，需省 token 时切回回执 |
| **code 结果可见性（F3，0.3.0）** | 仅 tf-code 显式开启时：首成功/变化值 ≤4000 字符完整注入（省一次 tf-peek 往返），超限骨架 + 句柄 | 值可见 ≥95% 而 peek ≤10%；不恢复全量回灌 |
| **原生通道上限（F4，0.3.0）** | 仅声明 `nativeToolSchemas` 时：原生 tool_call 结果单块 >6000 字符 → 骨架 + 句柄（obs 登记，可 tf-peek） | 原生通道不成为全量回灌后门 |
| **计划与验收（F5，0.3.0）** | 计划状态在驱动器侧，请求只注差分（新计划全量一次，此后只注变化）；`accepts` 命令回执是唯一验证来源，模型自述不算；有未验证验收项时 tf-final 判过早 | 复合任务"声称完成但无回执"被结构性拦截 |
| **恢复意图（F6，0.3.0）** | 变更类命令派发前意图 fsync 落盘、落定即回执；resume 发现"有意图无回执"→ 停机核对（零注入，不自动重放）；`dsh-stream-agent intents` 核对/--ack 闭合 | 强杀后写入状态三态可判定；不重放、不重复写 |
| **段边界（F7，0.3.0，ADR-001）** | 追加区超 `segmentMaxChars`（0.5.2 起未设 = 不切段；显式设置后在新回合开始处整块丢弃旧段，原文句柄化可回取） | 长会话体积有界；边界只落完整回合，显式记录缓存重置点；前缀违约默认接受继续，仅 `prefixPolicy: 'fail'` 保留 fail-closed |

## 上下文装配

一次请求的 messages 分三段：**稳定前缀**（系统提示 + 任务 + 冻结的动态段）→ **追加区**（持久历史与观测）→ **易变尾**（本轮新增内容）。装配规则：

- **默认只追加，不改写**。只有显式计划性换基（确定性压缩、段边界、通道切换）可以改写追加区；换基必须记账并向模型注入 `[tf-stream:context-rebased]`。
- **压缩保留低水位**。0.5.2 起，`maxInputTokens` 触顶后只丢弃回到 `shouldCompact().targetTokens` 所需的最少旧块，不再一次丢光全部可压缩历史，以减少冷请求与重复 cacheWrite。
- **O3 目录差分**：句柄目录不整段重注，只注自上次请求以来的增量（added / changed / stale 三列）。
- **O4 动态冻结**：时间戳、目录快照等逐请求变化的内容一律移到易变尾，稳定前缀里不允许出现。
- **O6 前提断言**：每次发请求前对上一请求承诺前缀做逐字节断言。违约默认接受为缓存重置点并照常发送同一份请求；仅显式 `prefixPolicy: 'fail'` 拒绝发送（fail-closed）。

### 协议文本组件化（v0.4.1-beta.1）

稳定前缀里的协议文本由 `src/kernel/protocol.ts` 组装，7 个具名段按 canonical 段序以
空行连接：`syntax → plan → results → selfread → timing → finalSummary → rules`。

- **缺省 = 0.4.0-beta.1 原文逐字节**（`composeProtocolText()`，金样
  `test/golden/v040-protocol.txt` 钉死）——不配置就是老行为，缓存零回归。
- **档位** `protocolLevel`：`full`（缺省）/ `lean`（全段压缩说明文字，2,324 字符）/
  `minimal`（只留 syntax/plan/results/finalSummary/rules，1,446 字符）。语法行逐字保留。
- **段级增删** `protocolSections`：`false` 落选、`true` 加回；未知段 id 抛错（fail-fast）；
  某段在某档没有专属文本时回退 full 文本。
- **enablePlan 硬联动**：`enablePlan: false` 时 plan 段整段落选——协议不再声明一个会被
  驱动器拒绝的命令（`sections.plan: true` 不能复活；命令级失败兜底仍在）。
- **自定义**：`protocolAppend` 追加在协议末尾（call 段之后）进稳定前缀；`invariants: false`
  不注入不变量段。优先级：显式 `protocolText` > 档位/段配置 > 缺省 full。
- 全部档位/段配置**构造期冻结**（O4：会话内不突变）；实测字符数由
  `test/v041-protocol.test.ts` 钉死；CLI `dsh-stream-agent protocol` 可逐段预览复算。

## 预算分级（O5）

任务级 token 预算执行三档降级：

| 用量 | 行为 |
|---|---|
| < 70% | 正常：按 `info_gain` 注入 |
| 70–90% | 只注 high 与失败，low / none 一律句柄化 |
| > 90% | 停止一切注入，只收 `tf-final`，输出降级交付（已完成 / 未完成 / 已排除 / 下一步） |

预算在每步请求前的 preflight 校验，不是事后统计。

## 动作准入（gate）

四级可逆性：

| 级别 | 行为 |
|---|---|
| `read` | 直接放行 |
| `spec` | 只写暂存区 + 产 diff，不碰真实工作区；产出绑定内容 hash 的一次性凭据 |
| `commit` | 必须携带有效凭据（`already_used` / `expired` / `hash_mismatch` / `unknown` 四种结构化拒绝） |
| `fatal` | 无人工批准通道时直接拒绝 |

缺 `reversibility` 声明不会静默通过——`registry.freeze()` 在装配期就抛 `MissingReversibilityError`。把"忘记声明"变成启动期失败，而不是运行时的意外放行。

## DSML 噪声与桌面显示（0.3.1）

真机取证：模型偶尔把 DeepSeek 原生调用格式 `<｜｜DSML｜｜ …>`（U+FF5C 全角竖线）混进文本流
（`<｜｜DSML｜｜ calls>` 包装行、`<｜｜DSML｜｜ invoke name="tf-plan" id="p1">` 调用行）。
协议里没有任何合法形式以 `<｜` 开头，parser（`src/kernel/parser.ts`，唯一权威）一律不作为
prose 透传：

| 形态 | 处理 |
|---|---|
| `<｜…DSML… invoke name="tf-xxx" 属性…/>` 或配对打开 | 改写回等价 `tf-*` 头部，交 `parseHeader` 统一 schema 校验——**命令不丢** |
| 其余包装行（`calls` 等）与属性段残缺的调用行 | `malformed(dsml-wrapper)` 记账后丢弃：只进驱动器台账与 `plugin:tf-agent/fault`，不注入、不打断流 |
| 尾部未闭合的 DSML 片段（流终止） | 同上，不进 prose |

配套两条（桌面端思考过程显示修复，取证链见 CHANGELOG 0.3.1）：

- **落盘正文纯 prose 化**：assistant/message 的 text 块只含解析器 prose 事件；tf-* 标记与
  DSML 噪声留在台账（`plugin:tf-agent/*`），不进会话表面。resume 重放读台账，不受影响。
- **`agent/assistant-stream` 实时帧**：start → 逐 reasoning-delta chunk → end。契约对齐宿主
  两端 fold（服务端 `SessionAssistantStreamAccumulator.accept`：revision 逐帧 +1、chunk
  index 逐块 +1；客户端 `ClientAssistantStream.acceptFrame`）。正文不逐帧透传（协议标记不
  闪现）。**流中工具派发**（0.6.2 第四轮起）：派发前把本段 attempt 以 **committed** 收束到
  工具广告消息（同一条 `assistant/message` 承载「本段思考 + 正文 + tool-call」，v4 生命周期
  不变）；后续 reasoning delta 到达时惰性开新 attempt，流末消息只带未落盘的尾部。于是
  思考链按发生顺序完整可见、每段只出现一次（旧实现收束为 abandoned 后不再开 attempt：
  工具之后的思考被丢弃，流末又整段重发）。无 `emitHostEvent` 的 headless 路径不做分段，
  思考仍整段随流末消息落盘。思考过程以 `{type:'reasoning'}` 内容块随 assistant/message
  落盘（块序镜像内建：思考先于正文），重放/历史加载同样可见。

## 思考通道与协议恢复（0.5.1）

`reasoning-delta` 只进入思考显示，不进入 parser、不执行命令。思考区出现字面量 `<tf-` 时，
驱动器记录一次 `protocol-error:reasoning-channel`，并在下一请求注入一次纠正说明；该 fault
是可恢复协议违规，不是插件崩溃或 Linux/Harbor 兼容性失败。外部评测监控应继续观察后续请求，
不要因为单次 `plugin:tf-agent/fault` 就发送 SIGTERM。
