# 架构与维护指南

## 一条消息经过哪里

`src/entry/loop.ts` 是 DSH 的接入点，负责注册服务、创建驱动器和提供控制页接口。旧代码可以继续从这里导入公开接口。修改实现时，直接导入下表中负责该行为的模块。构建后的文件在 `dist/`，由源码生成。

| 位置 | 负责的行为 | 出问题时先查 |
| --- | --- | --- |
| `entry/agent-factory.ts`、`stream-agent.ts` | 创建、恢复和关闭会话，传递 followup、steer、附件和维护请求 | 会话是否就绪，宿主调用参数有没有丢失 |
| `entry/control-state.ts`、`loop-config.ts`、`driver-options.ts` | 配置来源、类型和各功能默认值 | 哪一层决定了模式，是否有覆盖告警 |
| `kernel/function-tools.ts`、`entry/stream-prompts.ts` | 选择工具协议，生成系统提示和原生函数定义，解析调用 | 控制页的工具协议、协议来源和当前会话模式 |
| `entry/stream-blocks.ts` | 按块序号归并流增量、补齐调用 ID、累计请求用量 | 是否有重复 ID、冲突块或缺失的缓存字段 |
| `entry/native-feedback.ts` | 按原生调用 ID 配对回灌结果，合并句柄变更与提示 | 调用 ID、工具状态和新增或失效的观测 |
| `entry/workspace-changes.ts` | 记录写入前后状态、生成差异和回滚 | 快照上限、原始字节、当前文件版本 |
| `entry/workspace-results.ts` | 保存长输出原文和缓存预览 | 工作区真实目录、文件名冲突和 UTF-8 字节占用 |
| `entry/single-stream-driver.ts` | 消费模型流，协调工具派发、反馈、归档和回合结束 | 当前步骤的命令、观测和中止原因 |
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

普通会话保持原生百万窗口。动态水位、固定水位和用户设置的优先级见 [上下文与上限](./limits.md)。观测压缩后按句柄或历史索引取回。更改压缩算法时需检查完整的工具调用组、附件和档案可恢复性。

## 在源码仓库验证

```sh
npm run build
npm test
npm run check
node scripts/replay.mjs . --functions --long
```

下列离线检查按需运行。适配器检查需要让 `DSH_HOST_MODULES` 指向含有 `dsh-llm-pi-ai` 的宿主模块目录。第二个参数可传另一份已构建包的目录，比较同一模拟响应下的三次请求，忽略时间戳。若要比较不同提示版本，追加 `--contract`。该选项先检查模拟观测内容，再跳过系统提示和工具正文的逐字比较，仍检查工具定义、参数、角色、调用 ID、错误标记和推理签名。

```sh
node scripts/check-function-transport.mjs . /path/to/reference/package
node scripts/replay-r3-functions.mjs . /path/to/run
node scripts/replay-timing.mjs /path/to/run
node scripts/compare-native-feedback.mjs /path/to/run /path/to/reference/package .
```

最后三项读取归档中的压缩会话台账。它们分别检查参数往返、计时提示和相同 Shell 输出的回灌开销。回灌对照按任务重建仅含 Shell 的会话，保留原始退出码与超时信息，以模拟执行器返回历史结果。累计输入为每步工具定义与消息序列化后的字符量，估算值由插件计算。回放不执行原命令，不调用上游模型。通过率、实际费用和缓存命中率需要在线对照。
