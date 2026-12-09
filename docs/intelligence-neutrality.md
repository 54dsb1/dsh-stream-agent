# 设计边界：不改变模型智力

> English abstract: **The plugin is intelligence-neutral.** It does not alter model weights,
> sampling parameters, thinking budget, or the reasoning channel. It changes only how context is
> represented and how commands are dispatched. Trimmed or handle-ized tool results remain
> retrievable; reasoning text is displayed verbatim and never parsed, rewritten, summarized or
> executed.

## 结论

`dsh-stream-agent` 优化的是**上下文与执行面的工程开销**，不是模型能力面。它不改变模型权重、
不改变采样参数、不注入“少思考/别思考/缩短推理”一类指令，也不读取、改写、截断或回写思考
通道。模型想什么、想多久，仍由模型与 provider 决定。

本文件把这条边界写成可审查的清单：哪些是插件确实改的，哪些是插件明确不碰的，以及用户
显式设置才会生效的项。

## 1. 明确不碰的六件事

| 面 | 事实 |
| --- | --- |
| 权重 | 不训练、不微调、不加载 LoRA/adapter；插件是纯运行时中间层 |
| 采样 | 不发送 `temperature` / `top_p` / `top_k` / `presence_penalty` / `frequency_penalty`；这些字段完全由宿主与 provider 决定 |
| 思考预算 | `thinkingBudget` 默认 `0`（不发字段）、`maxTokens` 默认 `0`（委托 provider）；只有用户显式设置 limits 才发送 |
| 思考通道 | `reasoning-delta` 只用于显示；插件不解析、不摘要、不改写、不回传思考正文；思考区里出现的命令不会被执行 |
| 提示词 | 不注入“think less”“be brief”“skip reasoning”“不要想太多”这类压制思考的指令；协议段只描述命令格式与交付规则 |
| 评分/惩罚 | 不按思考长度、步数或命令数打分；没有“想得久就催”的机制；轮数上限默认不设 |

## 2. 插件实际改的东西

| 面 | 机制 | 为什么不是智力影响 |
| --- | --- | --- |
| 协议面 | `tf-*` 命令格式、闭合即派发、独立命令并行 | 只改 I/O 形态；任务目标、约束与判断仍由模型完成 |
| 观测面 | 大结果句柄化、结果投影、`observationMaxChars` 头尾裁剪 | 改的是**工具输出**的注入体积；原文始终可按 `tf-peek` / `tf-read` 取回，裁剪有显式标注 |
| 上下文面 | span 账本去重、`[unchanged]`、确定性压缩、写正文回史 | 改的是**历史表示**；压缩只丢已投递的旧块，保留摘要与原文句柄；摘要由确定性规则生成，不是模型代写 |
| 交付面 | 产物未落地/空产物/收尾提醒、`read_required` 放行 | 事件触发、一次性、事实性、可忽略；不评价答案质量，不阻断命令，不要求“更少思考” |
| 通道隔离 | 思考通道与正文/命令通道分离 | 思考内容不会进入解析器，也不会被插件回写；显示层原样呈现 |
| 传输面 | 只透传用户显式设置的 `max_tokens` / `thinking` / `stream_options` | 默认不发；插件不做 provider 侧的隐藏改写 |

## 3. 三个容易混淆的点

**“压缩上下文”不是“压缩思考”。** 压缩作用在消息历史：旧的工具结果与旧回合被摘要/句柄化，
模型仍可重新取回。当前回合的思考、正文与未闭合命令不受影响；压缩也不会改写 assistant 的
推理文本。

**“协议最小化”不是“智力阉割”。** `modeA` 去掉的是 `tf-final` / `tf-plan` / 流末验收一类
**输出段与流程段**，不是思考规则。模型仍然完整看到任务、工具与上下文；它可以选择想多久、
写多少命令。

**“行为提醒”不是“提示词压制”。** 交付提醒只在事实条件成立时出现一次（例如点名产物尚未
落地），措辞是事实与出路，不含“你不需要思考”“直接给答案”之类指令；模型可以忽略并继续
原来的路径。`budgetDiscipline` 默认关闭，开启也只提示、不拦截。

## 4. 可审查的代码边界

- 思考通道只显示、不执行：`src/entry/loop.ts` 的 reasoning-channel 边界处理。
- 传输默认值：`src/kernel/limits.ts` 中 `maxTokens=0`、`thinkingBudget=0`、`thinkingMode=disabled`。
- 无采样字段：传输装配只组装 `max_tokens` / `thinking` / `stream_options` / 重试，不写
  `temperature` / `top_p`。
- `modeA` 的协议裁剪：只移除 `finalSummary` / `flow` 段并补一条“写后不要立刻自读”的格式
  规则，不改写思考规则。
- 观测裁剪：`observationMaxChars` 只作用于工具结果投影文本，不作用于 assistant 正文或思考。

## 5. 只有用户显式设置才生效

- `maxTokens` / `thinkingBudget` / `thinkingMode`（传输预算）
- `maxSteps` / 压缩水位 / `observationMaxChars` / 各类上限
- `budgetDiscipline`（默认关，只提示不拦截）
- `modeA` / `modeB` / `modeC`（模式是用户选择；默认仍是复核行为）

## 6. 诚实边界

- 插件保证“不主动干预思考”，但不能保证模型一定想得更多或更少；那是模型与 provider 的行为。
- provider 的隐藏推理、缓存与路由策略不受插件控制。
- 本文件是设计审查，不是 benchmark 成绩；成本与冒烟数据单独存放，不随包发布。
- 如果用户把 `thinkingBudget` 设为 0，是否产生思考由 provider 决定，插件不作任何声明。
