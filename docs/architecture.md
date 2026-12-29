# 架构与维护指南

## 宿主维护与输入队列

`stream-agent.ts` 在回合和维护之间互斥。维护对外显示 `idle`，但此时再次调用 `runMaintenance` 会同步抛错。维护任务持有独立的 AbortSignal，返回值和异常只传给调用方。`whenIdle` 还会追踪释放维护时启动的工作。

`session/agent-inbox.ts` 负责桌面端编辑和持久化。消费前只追加队列变更，取出时才写用户消息。普通输入按回合排队，插话由下一步读取，通知默认不唤醒。宿主已宣布会话后才恢复中断时尚未进入步骤的输入。`session/agent-model.ts` 从模型选择和请求头恢复路由。

### 插件重载与会话归属

`session/agent-lifetimes.ts` 从工厂接手启动请求起跟踪会话。调用方卸载时只关闭自己的会话，插件卸载时停止接收新请求并等待全部会话释放。启动中的请求走回滚，运行中的回合先取消并写完日志，再释放作用域和两处注册。重复调用同一关闭句柄会等待同一个结果。重载后用原会话 ID 从存储恢复，避免文件工具继续访问已失效的工作目录服务。

在仓库中构建后，可用桌面版自己的模块目录验证重载。脚本使用独立临时目录和脚本化模型响应，无需 API 密钥。第二个参数可选，指向待测安装包的解包根目录。

```sh
node scripts/check-dsh-reload.mjs <desktop-node_modules/@deepseek-ai> [plugin-root]
```

## 主驱动的边界

`src/entry/loop.ts` 负责 DSH 插件注册、接管和卸载。`agent-factory.ts` 管理创建与恢复的先后顺序。`single-stream-driver.ts` 连接各模块并保留原来的调用接口。下面的路径都相对于 `src/entry/`。

| 目录 | 入口与职责 | 修改时注意 |
| --- | --- | --- |
| `session/` | `session-driver` 管理会话归属，`agent-storage` 管理打开、追加与关闭，`session-journal` 记录写前意图和变更回执 | 创建失败时释放已获得的资源。关闭前等候事件写完 |
| `control/` | `control-edit` 解析编辑，`runtime-control` 校验、保存并通知活动驱动，`control-status` 生成页面数据 | 面板的一次保存只修改指定字段。版本冲突时运行中的驱动保持原状 |
| `driver/` | `settings` 和 `values` 处理配置，`session` 管理端口与取消，`state` 划分会话、任务、回合和单步状态，`journal` 与 `report` 统计用量 | 按生命周期清理状态。重放同一用量记录不会重复累计 |
| `turn/` | `turn-runner` 负责回合，`step-runner` 调用请求装配、读流、工具结算、反馈预览与结束判定 | 只有续跑才提交反馈草稿。每个开始的步骤都有对应的结束事件 |
| `commands/` | `command-intake` 登记命令，`command-dispatch` 调度依赖，`command-executor` 检查准入并派发，`tool-transport` 对齐结果 ID | 写入前捕获旧内容，结束后结算。缺少工具结果时保留原调用 ID 和失败信息 |
| `context/` | `compaction-trigger` 判断水位，`compaction-planner` 比较方案，`context-compactor` 归档并提交换基 | 保留消息、工具定义与回放成本计入投影。改写后重新计算文本权重 |
| `storage/` | `local-files` 串行化读改写，`local-log` 处理成批追加和崩溃恢复，`local-session` 校验会话，`state-catalog` 校验整代句柄 | 进程间互斥覆盖读取旧值、修改与发布的全过程 |

## 一条消息经过哪里

原有入口继续导出公开接口。修改实现时，直接导入负责该行为的模块。构建后的 `dist/` 由源码生成。

| 位置 | 负责的行为 | 出问题时先查 |
| --- | --- | --- |
| `entry/agent-factory.ts`、`stream-agent.ts` | 创建、恢复和关闭会话，传递 followup、steer、附件和维护请求 | 会话是否就绪，宿主调用参数有没有丢失 |
| `entry/control-state.ts`、`loop-config.ts`、`driver-options.ts` | 配置来源、类型和各功能默认值 | 哪一层决定了模式，是否有覆盖告警 |
| `kernel/function-tools.ts`、`entry/stream-prompts.ts` | 选择工具协议，生成系统提示和原生函数定义，解析调用 | 控制页的工具协议、协议来源和当前会话模式 |
| `entry/stream-blocks.ts` | 按块序号归并流增量、补齐调用 ID、累计请求用量 | 是否有重复 ID、冲突块或缺失的缓存字段 |
| `entry/native-feedback.ts` | 按原生调用 ID 配对回灌结果，合并句柄变更与提示 | 调用 ID、工具状态和新增或失效的观测 |
| `entry/workspace-changes.ts` | 记录写入前后状态、生成差异和回滚 | 快照上限、原始字节、当前文件版本 |
| `entry/workspace-results.ts` | 保存长输出原文和缓存预览 | 工作区真实目录、文件名冲突和 UTF-8 字节占用 |
| `entry/peek-retrieval.ts`、`kernel/obs.ts` | 按行、字符、查询或符号取回观测，计算已投递区间 | 是否只返回过预览，最近一次压缩是否清空投递记录 |
| `entry/shell-runtime.ts`、`entry/streambash.ts` | 选择执行器、生成命令诊断、调用原生程序或 Git Bash | 最终命中的执行器、退出码和命令是否被改写 |
| `entry/state-handle.ts`、`entry/adapter-kit.ts`、`entry/json-persistence.ts` | 等待存储挂载，持久化句柄、正文和会话事件 | 挂载前写入、目录代号、日志末行和存储告警 |
| `entry/turn/model-stream.ts`、`stream-reader.ts` | 消费模型流，处理无响应超时与取消，忽略迟到的数据 | 当前请求和回合的中止原因 |
| `entry/command-queue.ts`、`tool-mapping.ts`、`workspace-files.ts` | 选择就绪命令，映射到宿主工具，处理工作区路径和本地操作 | 显式依赖、未完成的写入、工作区根目录 |
| `entry/tool-results.ts`、`turn-feedback.ts`、`kernel/progress.ts` | 结果提取、回显与格式纠正、重复推理和计时信号 | 是否存在对应的工具观测，是否已经提醒过 |
| `entry/request-messages.ts`、`assistant-stream.ts`、`session-events.ts` | 组装下一请求，向桌面端传递文本和事件 | 消息来源、工具调用 ID、回放签名和附件 |
| `entry/stream-recovery.ts` | 区分临时错误、工具能力拒绝、上下文溢出和终止条件 | 宿主的错误码、HTTP 状态和本回合已用恢复次数 |
| `kernel/render.ts`、`entry/compaction-runtime.ts`、`kernel/compaction-governance.ts` | 维护稳定前缀、执行压缩和归档 | 水位、最近执行的压缩和可取回历史 |

`entry/stream-contracts.ts` 保存共享的类型。`kernel/` 不依赖 DSH 接入层。构建后运行 `npm run check` 会检查静态导入、循环依赖和缺失文件。

## 工具协议如何决定

先解析配置。插件显式配置高于环境变量，环境变量高于持久化设置，最后使用默认值。同一层的 A、B、C 同时指定通道和档位。更高层只指定单轴且产生冲突时，低层模式解除。旧配置同时填写 `mode: a` 和 `tier: standard` 时按 A 的 `standard / light` 执行。手动控制两轴时移除模式字段。

新配置使用 DeepSeek V4 时可自动选择 A。自定义协议、宿主工具面、计划投影和 PTC 有各自的路径。A 模式下，`functionTools: false` 选择文本协议。兼容函数调用的其他模型可显式设置 `functionTools: true`。切换模式后新建会话。控制页分别显示所选模式与当前会话模式，多会话下显示最近创建且仍在使用的会话。

一次原生工具调用按下列顺序处理。

1. 解析函数及参数，映射到内部命令并检查权限。命令 ID 在会话记录中保留。
2. 调度器只枚举等待项。写操作遵守流内顺序，失败时解除隐式等待。依赖失败命令的显式引用仍会报错。
3. 工具结果落入观测记录。原生命令已在调用参数中，反馈只附必要的句柄和结果。新的句柄只展示一次，变化或失效的句柄另行告知。下一请求携带匹配的函数调用、工具结果及适配器需要的回放信息。切换模型或供应商时丢弃上一条路由的私有回放数据。
4. 执行命令后若没有明确结束，继续请求。普通正文和可选的 `tf-final` 都可以结束回合。任务原文不参与交付判定。
5. 临时错误保留工具协议，每回合最多恢复一次。服务明确拒绝函数能力时本回合回退到文本，下个回合重新选择。用户取消和鉴权失败直接停止。

## 配置与接管

`dsh --profile <name> --dump-config` 显示宿主合并后的配置。命令行补丁同 ID 的条目会替换原行。修改时保留该条目的其他配置。

控制栏和 UI 先于驱动加载。接管结果由 `takeover-registry` 记录。`ui/package.json` 单独声明桌面客户端，主包可由多个入口引用。卸载补丁后恢复宿主原有的会话工厂。

直接调用 `driver.dispose()` 会取消活动回合并等待在途工具落定，再释放 PTC 状态。宿主卸载工厂时仍由持有 Agent 句柄的调用方决定会话的生命周期。等待状态插件返回的清理函数即可等待挂载、目录保存与关闭。

普通会话保持原生百万窗口。动态水位、固定水位和用户设置的优先级见 [上下文与上限](./limits.md)。观测压缩后按句柄或历史索引取回。默认治理按完整请求选择裁剪目标。显式关闭 `compactionGovernance` 时，旧模式的裁剪目标另给近期保留段留出余量，用量报告照常计入全部历史。更改压缩算法时需检查完整的工具调用组、附件和档案可恢复性。

## 本地存储的事务范围

插件优先使用宿主提供的持久化服务。本地存储使用 Node.js 22.18 及以上版本自带的 `node:sqlite` 获取操作系统文件锁。每个数据目录的 `.stream-agent.lock.sqlite` 只用于互斥，业务数据仍在 JSON 和 JSONL 中。请保留锁文件。进程被强制结束后锁会由操作系统释放。锁竞争最多等待 10 秒，超时会报告错误。锁模块不可用时拒绝无锁写入。

| 操作 | 提交点和恢复行为 |
| --- | --- |
| `JsonFileKvUnit.transaction(fn)` | 在锁内读取最新快照。同步函数可以跨表读取、写入、删除和整表替换。写入临时文件并同步后，原子替换同一目录里的旧快照。异常、异步回调和无效 JSON 值都不会提交 |
| `state-handle` | 句柄、代号和所需正文在同一份 KV 快照中发布。对已有目录先 `resume()`。旧代写入会收到 `STATE_CONFLICT`，用新快照恢复后再应用需要保留的变动 |
| 控制页、控制栏和 CLI | 字段补丁在锁内合并。页面携带 `expectedUpdatedAt` 做条件保存，过期时刷新并重新编辑。`null` 表示仅在尚无版本时提交 |
| 会话事件、账本、意图 | 整批追加前同步 `.dsh-undo`，写完并同步数据后删除标记提交。下次访问若发现未提交批次，先校验文件身份与长度，再撤销该批次。无法安全撤销时保留现场并报错 |
| 会话身份 | 默认使用小写可移植文件名。特殊字符、大小写冲突和设备名采用摘要键。旧会话头和旧意图中的原始 ID 可证明归属。替换同名会话后，已打开的旧句柄会拒绝写入 |

意图日志的新行带有 `seqFormat: 1`，表示序号在持有写锁期间分配，并且大于先前所有有效序号。追加时探测末尾 8 KiB。遇到旧版、超长或破损的尾行时扫描已有记录，按最大有效序号继续。人工核对按原始会话 ID 选择，在确认前重查待处理项。

单次 KV 事务示例。回调只操作该快照，在返回前完成所有修改。

```ts
const next = unit.transaction(tx => {
  const count = Number(tx.get('stats', 'writes') ?? 0) + 1
  tx.put('stats', 'writes', count)
  tx.put('events', String(count), { type: 'write' })
  return count
})
```

这些保证适用于在同一台机器、同一本地文件系统上遵守上述协议的进程。一次操作的边界是一份快照或一个日志批次。跨文件联动、外部编辑器、旧版无锁写入者、网络文件系统及断电故障不在此范围。宿主存储遵循自己的事务规则。写前意图用于核对真实工具效果，崩溃后不会自动重放工具。

## 在源码仓库验证

```sh
npm run build
npm test
npm run check
node scripts/replay.mjs . --functions --long
node scripts/replay.mjs . --long
```

独立进程测试覆盖并发读改写、旧版本冲突、日志回滚和写入途中强制终止。测试默认使用 4 个子进程。在 PowerShell 中可用下列命令将争用测试扩到 8 个进程，每进程写 40 轮，并在写入期间反复核对完整的快照和事件批次。

```powershell
$env:STREAM_AGENT_TX_STRESS = '1'
try {
  node --test --test-name-pattern='独立进程争用' test/local-transactions.test.ts
} finally {
  Remove-Item Env:STREAM_AGENT_TX_STRESS
}
```

`node scripts/bench-context.mjs . /path/to/reference/package` 对照稳定历史组装与上下文估算。它核对每步结果并报告 5 次测量的中位数，计时不含网络、模型生成和工具执行。

下列离线检查按需运行。适配器检查需要让 `DSH_HOST_MODULES` 指向含有 `dsh-llm-pi-ai` 的宿主模块目录。第二个参数可传另一份已构建包的目录，比较同一模拟响应下的三次请求，忽略时间戳。若要比较不同提示版本，追加 `--contract`。该选项先检查模拟观测内容，再跳过系统提示和工具正文的逐字比较，仍检查工具定义、参数、角色、调用 ID、错误标记和推理签名。

```sh
node scripts/check-function-transport.mjs . /path/to/reference/package
node scripts/replay-r3-functions.mjs . /path/to/run
node scripts/replay-timing.mjs /path/to/run
node scripts/compare-native-feedback.mjs /path/to/run /path/to/reference/package .
```

最后三项读取归档中的压缩会话台账。它们分别检查参数往返、计时提示和相同 Shell 输出的回灌开销。回灌对照按任务重建仅含 Shell 的会话，保留原始退出码与超时信息，以模拟执行器返回历史结果。累计输入为每步工具定义与消息序列化后的字符量，估算值由插件计算。回放不执行原命令，不调用上游模型。通过率、实际费用和缓存命中率需要在线对照。

## 启动与执行诊断

`entry/driver/diagnostics.ts` 分别记录宿主创建 Agent 和驱动执行回合的用时。`processAgeAtLaunchMs` 表示调用工厂时 Node 进程的年龄，桌面常驻进程会包含空闲时间。`pluginSetupMs` 覆盖 loop 入口绑定宿主、读取设置和初始化控制服务。`agentMs` 从工厂开始准备会话计至公告完成。分项包含存储、作用域、驱动构造、恢复、账本、Agent 初始化、持久化和公告。

`intakeMs` 单列任务接收用时。`firstRequestMs` 和 `firstContentMs` 从进入回合计起，前者包含请求准备，后者包含等待、重试及首段有效内容。缺少相应事件时返回 null。`surfaceMs` 属于 `prepareMs`，仅累计首次请求前的装配。`streamMs` 累计模型响应流，`settleMs` 只累加读流结束后等待工具的时间，`toolActiveMs` 计算宿主工具调用区间的并集。`wallMs` 到回合得出结束原因时停止，排除事后归档和释放资源。

`kernel/experiments.ts` 按回合保存上限明确的计时、改写阶段和重复观测统计。`runtimeStatus().diagnostics`、`snapshot().diagnostics`、回合汇总事件 `plugin:tf-agent/step` 及离线导出使用相同快照。单个请求的流耗时和首字指标仍使用原口径。

`node scripts/profile-run.mjs <路径>` 对评测目录按启动记录统计各会话、各回合的中位数、P95 和最大值。启动到会话创建可能包含评测器等待、进程启动和宿主加载。旧会话没有分段指标时只报告已有证据，找不到唯一会话的记录计入 `missing`。

`driverSteps` 统计驱动步骤，`requests` 统计含步号的流报告，`streamBackoffs` 和 `timingHints` 分别统计等待重试和计时提示。旧日志可能缺少首个内容到达前已失败的流报告。驱动步骤可能在发请求前结束，宿主也可能重试。统计 HTTP 状态和计费请求应使用代理记录。

`scripts/replay-timing.mjs` 使用同一个计时检测器复算已归档的工具步骤，不能据此推断新模型会执行相同的操作。
