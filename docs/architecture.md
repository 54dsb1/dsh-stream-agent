# 架构

## 一个包，两层

```
                  ┌──────────────────────────────────────────────┐
                  │            @hugesb/dsh-stream-agent          │
  DSH 宿主        │  ┌──── 内核层（零框架依赖，纯函数 + 内存态）──┐ │
  ┌────────┐      │  │  kernel/state.ts    内容寻址状态树 + 句柄  │ │
  │ Cordis │ 注入 │  │  kernel/obs.ts      info_gain 分类 + 账本  │ │
  │Runtime │◄────►│  │  kernel/parser.ts   tf-* 单流协议解析器    │ │
  └────────┘      │  │  kernel/gate.ts     可逆性判定 + 一次性凭据│ │
                  │  │  kernel/render.ts   三段式装配 + prefix 断言│ │
  llm.stream()    │  └──────────────────┬─────────────────────────┘ │
  tools.execute() │  ┌──────────────────▼─────────────────────────┐ │
  session 事件流   │  │        适配层（薄壳 entry，只做翻译）        │ │
                  │  │  loop.ts  state-handle.ts  obs-broker.ts   │ │
                  │  │  action-gate.ts  context-render.ts         │ │
                  │  │  control-bar.ts（v0.2.1）                   │ │
                  │  │  ui/index.js + ui/client.js（桌面页，独立子包）│ │
                  │  │  mock-provider.ts  eval-probe.ts           │ │
                  │  └────────────────────────────────────────────┘ │
                  └──────────────────────────────────────────────┘
```

**这条边界是第一纪律**：`src/kernel/` 不 import 任何 `@deepseek-ai/*`（`obs.ts` / `parser.ts` 连 import 语句都没有），把这个目录单独拷出去就能跑单测。上游 API 漂移只打在 entry 薄壳上，内核资产不受损。

## 内核七个模块

| 模块 | 职责 | 关键不变量 |
|---|---|---|
| `state.ts` | 内容寻址的状态树、句柄分配、blob 寻址 | 同一内容必然得到同一 hash，句柄稳定可重算 |
| `obs.ts` | 工具观测归类（`info_gain` = full / dedup / handle）、行骨架、目录差分 | 分类是纯函数，输入相同结果必相同 |
| `parser.ts` | `tf-*` 命令的逐 chunk 解析 | 协议语法的唯一权威；命令闭合才派发，不等流结束 |
| `gate.ts` | 动作准入：read / spec / commit / fatal 四级 + 一次性凭据 | 缺 reversibility 声明在 `registry.freeze()` 就抛错（启动期失败，不是运行期惊喜） |
| `render.ts` | 上下文三段式装配 + 前缀单调断言 | 动态内容不得进入稳定前缀；hash 不单调默认接受为缓存重置点，显式 `prefixPolicy: 'fail'` 才 fail-closed |
| `modes.ts` | 四个运行模式目录（balanced / lean / compat / power）：只映射既有配置项，附中英双语说明 | 模式是默认值来源，装配里的显式配置永远压过它 |
| `control-bar.ts` | 控制栏的纯渲染与按键状态机：文案表、宽度计算、面板/引导/帮助/JSON、按键意图 | 中英文案成对存在；结构字符只用 ASCII，CJK 记 2 列 |

## 适配层：十个 entry + 六个库

| entry | 挂载方式 | 作用 |
|---|---|---|
| `loop.ts` | `insert`，最后装载 | AgentFactory + 单流驱动器（唯一"改地基"的部件） |
| `state-handle.ts` | `insert`，最先装载 | 提供 `ctx.state`：句柄、blob 落 storage、resume 重建 |
| `obs-broker.ts` | `insert` | 工具结果出口登记 + `llm/stream` 泄漏扫描（依赖 `state`） |
| `action-gate.ts` | `insert` | `ToolsService` guard：spec 暂存、凭据签发与吊销、deny 层 |
| `context-render.ts` | `insert` | O6 preflight 前缀断言（第二见证） |
| `control-bar.ts` | `insert`，排在 loop 前 | 装载横幅（读接管事实）+ `ctx.streamAgentControl` 服务；模式/语言状态与 loop 共用 control.json |
| `ui/index.js` | `insert`，排在 loop 前 | 桌面控制页宿主半边：同源路由 `/stream-agent/control`、`connection.admit` 鉴权、`streamAgentRuntime` 读写、无 loop 时降级；**独立子包**，不声明在主包 |
| `ui/client.js` | `dsh.client` 浏览器半边（不单独挂载） | `__ModuleLoader__` bundle：`main` 整页 + `sidebar.panellist` 滑杆图标；四模式、中英切换、409 并发栅栏 |
| `control-bar-cli.ts` | `bin`（不挂载） | `dsh-stream-agent` 命令：交互栏 / status / mode / lang / help / --json |
| `mock-provider.ts` | **仅** `patches/test-preset.yml` | 离线假模型，绝不进生产组合 |
| `eval-probe.ts` | **仅** `patches/eval-*.yml` | 评测探针，只读透传 |
| `json-persistence.ts` | 被 state-handle / loop 引用的本地持久化兜底库（不单独挂载） | 本地 JSON KvUnit + JSONL 会话日志 + 文件台账（0.2.0，修复限制 3/4） |
| `cordis-compat.ts` | 被五个 entry 引用的适配纪律库（不单独挂载） | 可选服务只走 ctx.get（裸读会撞 inject 守卫）；句柄经 asPluginEffect 包成合法 effect（0.2.1 装载修复） |
| `control-session.ts` | 被 CLI 引用的会话状态机（不单独挂载） | 按键 → 状态 → 画面 → 落盘，与终端 IO 解耦；l 键中英往返可单测（无需 pty） |
| `control-state.ts` | 被 loop / control-bar / CLI 引用的状态库（不单独挂载） | control.json 读写与优先级：装配 config > env > 文件 > 默认；坏文件 fail-open |
| `takeover-registry.ts` | 被 loop / control-bar 引用的进程内登记（不单独挂载） | 接管事实 + onTakeover 订阅：横幅按事件打印，不靠时序猜 |
| `ptc-bridge.ts` | 被 loop 引用的 PTC 桥接库（不单独挂载） | `ctx.ptcRuntime` duck-type 镜像 + tf-code 执行器（0.2.0）：bindings 走宿主同一条 executeTools 守卫管线 |

## 装配顺序

profile 启动时按层叠加，后者覆盖前者（同 id 整行替换，`config` 不深合并）：

```
@deepseek-ai/dsh-base → 各 bundle patch（本包在这一层）→ profile 自己的 cordis.patch.yml
  → $DSH_HOME/cordis.patch.yml → 命令行 --patch（优先级最高）
```

`dsh --profile <name> --dump-config` 可以看到每一层的来源与最终结果。

**装载顺序有讲究**：四个 sidecar 先，`control-bar` / `ui` 其后，`loop` 最后。loop 接管后如果单流很快终止，进程退出会截断尚未挂载 entry 的激活。控制栏因此排在 loop 之前挂载，但横幅由 `takeover-registry.onTakeover()` 事件触发——**不靠装载时序猜**：loop 先挂载则立即打印，控制栏先挂载则等 `setFactory` 成功后再打印；1.5s 内没有任何接管时兜底打印一次"未接管"，便于定位半装载。

`ui` 必须是独立子包（`ui/package.json` 声明 `dsh.client`）：`dsh-client-modules` 以包为单位扫描，主包已被六个 entry 引用，若主包再声明 `dsh.client` 会抛
`resolves from multiple active Loader sources`，整个客户端 boot 失败。`scripts/build.mjs` 与
`test/desktop-ui.test.ts` 都钉住了这条约束。

## 结构化任务状态与结果投影（0.6.2 第二轮）

三段式装配之外，驱动器维护一份**任务级结构化状态**（`src/kernel/task-state.ts`）：用户硬约束、
待完成验收项、文件版本（路径 + sha + 句柄）、变更回执（路径/操作/diffstat/回执 id）、未修复
失败证据。`taskState: auto`（默认 `finalCheck:false` 时开启）会把 `[tf-stream:task-state]`
放进每个重入请求的易变尾——它每请求重建、不转正，详细历史仍在结果库/句柄里按需 `tf-peek`；
写入后文件版本与 PE-3 stale 守卫共同使过期片段失效。

工具结果在**返回时**做确定性投影（`src/kernel/projection.ts`）：测试/命令保留失败断言与关键栈，
搜索保留匹配行；原文句柄始终有效。是否投影由自适应规则决定——预计少发送的量
`(S−P)×reuse` 必须覆盖索引开销 `P`、一次取回 `S` 与可能的额外请求成本；不划算时退回既有
cap（逐字节旧行为）。两项均可用 `taskState` / `resultProjection` 显式关闭或逐项覆盖。

## 接管与卸载

`AgentRegistry.setFactory` 是全局唯一的工厂槽位。插件 init 时注册，卸载时该层消失——**不挂 patch 就回到内建回合制 loop，零残留**。这也是"不改上游源码"红线的落地方式。

## 桌面端 / web 组合的适配面

桌面端（Electron 套壳 web 应用，profile `desktop`）与 headless 的组合差异显著，以下都已在真机验证：

| 差异点 | 本包做法 |
|---|---|
| setup 回调需要 agent 自己的 scoped context | 经宿主 loader 取同源 `dsh-scope`，为每个 agent 铸造真实作用域上下文；不可达时降级 ownerCtx 并告警（headless 不受影响） |
| 客户端模型选择器硬依赖 `modelSelection` 会话投影 | 注册宿主同源投影定义；服务或模块不可达则告警跳过（fail-open） |
| resume 时 seed 会补一个占位事件，导致 seq 错位 | 进入公告前立即 `appendUnstoredSuffix` 落盘对齐 cursor，避免 "append seq mismatch" |
| web/desktop 把 tool-fs / tool-pwsh 挪进 agent preset 层 | setup 完成后用 `agentCtx.tools` 重绑驱动器执行器；headless 下解析回根服务，行为不变 |
| PTC 模式组合（宿主挂 `dsh-tool-executor-ptc` / `ctx.ptcRuntime`） | tf-code 通道自动启用：单流协议负责编排（depends_on / 隐式写序 / 前缀单调），重型数据加工下沉 PTC runtime；runtime 缺失时通道关闭、协议不声明（fail-open） |
| 客户端 prompt 面要求 `steer` / `inbox` / `runMaintenance` | 全部补齐；0.2.0 起 `steer` 对齐内建——注入运行中回合的下一请求（追加区 `[tf-stream:steer]`），空闲时插队当新回合任务；"流内不打断"（不掐当前流）是单流结构前提 |
| 默认模型可能为空 | 三级回退（agentOptions → entry config → 宿主 currentSelection），仍为空则 fail-fast 出 `NO_MODEL_ROUTE`，不烧流 |
| 生命周期时序与内建不一致 | 镜像内建全序：`sessions.prepare` → `persistence.create/open` → 双公告 → setup commit → `{agent, dispose}` |

## 红线

1. 不改上游源码——一切以 plugin entry + patch 形式存在。
2. `src/kernel/` 零框架依赖，单独摘出可测。
3. 禁止未经记账的历史改写——默认只追加；确定性压缩、切段与通道换基必须显式记账并重置缓存基线。
4. 每个 entry 必须有 fail-open 开关：自身异常时退回默认行为并留账，不许静默。本地持久化兜底（0.2.0）同样逐级告警：宿主 storage/sessionPersistence/plugin record 模块 → 本地 JSON 文件 → 内存。
5. 不如实报告等同失败：判定不过就写"不过"。
