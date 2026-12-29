# DSH Stream Agent

[English](./README.en.md) · [快速开始](#快速开始) · [控制页](#control-bar) · [上下文](./docs/limits.md) · [StreamBash](./docs/streambash.md) · [更新记录](./CHANGELOG.md)

在 DeepSeek Harness 里边生成边调用工具。模型发起操作后，插件把结果送回后续请求。长输出可以按句柄取回，旧对话可以压缩后再查。模型可以直接用正文回答，任务清单和 `tf-final` 都是可选项。

| 环境 | 要求 |
| --- | --- |
| 当前版本 | `0.8.7` |
| DeepSeek Harness | `>=0.2.2-rc.1` |
| Node.js | `>=22.18` |

![Stream Agent 中文控制页，显示上下文占用、压缩水位及工作模式](./docs/control-page.png)

*控制页预览使用模拟会话数据。*

## 快速开始

升级到 0.8.7 后，可重新打开原会话。插件会尝试释放热更新前遗留的失效会话注册，让 DSH 从历史恢复。若仍提示工具上下文失效，请重启一次 DSH，无需删除历史。

先在 DSH 配好模型和凭据。建议给插件单独准备 `stream` 配置，已有配置的用户可以直接执行下面两条命令。第一次创建配置可参考 [Web 模板](./profiles/stream/README.md) 或 [无界面模板](./profiles/stream-headless/)。

```sh
dsh plugin add @hugesb/dsh-stream-agent --profile stream
dsh --profile stream
```

这会安装 npm 上的已发布版本。启动日志出现 `TAKEOVER-ACTIVE` 表示插件已接管当前会话。可以让模型“列出当前目录的一级子目录，按名称排序”，在运行详情里查看本次请求。

**试用本地构建**　从源码构建后或解压本地 `.tgz` 后，进入包含 `dist/` 的包根目录，使用已配置的 `headless` 临时运行。这个补丁只对本次启动生效，工具集合取决于宿主配置。

```sh
dsh --profile headless --patch ./patches/takeover.yml headless "列出当前目录的一级子目录，按名称排序"
```

<a id="control-bar"></a>

**从 0.8.3 或更早版本升级**　如果插件市场一直显示“等待 Agent 到达安全点”，先保存工作并关闭仍在运行旧版插件的会话，再重试更新。0.8.4 允许市场在会话空闲时维护插件。维护期间新输入会排队，维护结束后继续。

## 控制页

打开 DSH 侧栏的 **Stream Agent**。在「会话概览」对照当前占用、橙色触发线和压缩目标，查看首字延迟、生成速度、请求数和缓存命中。生成期间显示当前请求的本地估算，收到用量后切换为实测输入，包含缓存读写。关闭最后一个会话后，面板标记上次会话的读数。

在支持会话事件的 DSH 桌面版里，输入框上方的 **思考** 提示会保留最近一段的预览。展开可查看已加载的片段，工具调用更新时保持展开。这里只显示模型已返回且会话中已保存的可见内容。

| 工作模式 | 适合的任务 | 工具与上下文 |
| --- | --- | --- |
| A · 精简 | 日常问答、查找、局部修改 | 精简工具说明。DeepSeek V4 默认使用原生函数 |
| B · 复核 | 跨文件编辑、核对旧版本 | 完整协议、文件版本检查，压缩后多留一些上下文 |
| C · PTC 兼容 | 用程序组合多次工具调用 | 通过 `run_code` 调用宿主提供的工具，需有 PTC 运行时 |

切换模式后新建会话。A 模式提供 `read_file`、`write_file`、`edit_file`、`shell`、`grep`、`peek`。首次使用 DeepSeek V4 且未指定模式、通道、档位或自定义协议时，会话自动使用 A 模式。已有设置会保留。发现当前会话的可用归档且历史功能开启时，还会提供原生 `history`。用 `query` 搜索，或用 `handle` 配合 `from_line`、`to_line` 和 `from_col` 读取。

在「运行详情」中查看「工具协议」和「协议来源」。`functions` 表示正在使用原生函数，`auto-v4` 表示自动识别到 V4。旧配置中 `mode: a` 会优先于同层的 `tier: standard`，有效组合为 `standard / light`。自定义两项时请移除 `mode`。需要文本协议时用 `functionTools: false`。

原生函数模式下，回答中引用的 `<tf-*>` 示例会保留为正文。为兼容旧用法，模型只返回完整的文本命令、没有调用原生函数并正常结束时，插件仍会解析这些命令。使用文本协议讲解命令时，请把示例放在行内代码或代码块里。

原生模式按调用 ID 返回结果，长命令和脚本只在调用中出现一次。可用 `peek` 和句柄取回省略的输出。Windows StreamBash 使用 POSIX 语法，优先使用 `python` 运行 Python 3。

临时限流或服务器故障在同一回合最多恢复一次，保留原生调用记录。网关故障会错开恢复时间，等待期间可以取消。服务明确拒绝工具能力时，该回合可切回文本协议。切换模型或供应商后，私有推理记录不会跨路由复用。

「参数设置」可搜索并集中保存修改。切换页签会保留草稿，其他窗口改过同一项时会提示冲突。恢复默认值会清除自定义上限。宿主锁定的配置需在来源处修改。

### 终端操作

```sh
dsh-stream-agent bar
dsh-stream-agent status --json
dsh-stream-agent mode a
dsh-stream-agent limits --set compactionHighPercent=45,compactionLowPercent=18
dsh-stream-agent limits --reset
```

逐行按需执行。最后一条会移除全部自定义上限。命令未加入 PATH 时，在包根目录用 `node ./dist/entry/control-bar-cli.js status --json`。独立 CLI 读取 `control.json`，可用 `STREAM_AGENT_STATE_DIR` 指定状态目录。运行中的请求指标由桌面控制页提供。

## 长对话

原生窗口保持 **1,000,000 tokens**。默认在 450,000 左右尝试压缩。A、C 模式的初始目标为 200,000，B 模式为 225,000。动态模式下，连续 8 次输入达到 360,000 后，若下一次预计仍达到该值，可提前压缩至 180,000 或更低。近期消息和完整工具调用组可能让压缩结果高于目标。

希望更早压缩时，可在插件配置中显式保留动态模式。仅通过控制页或 CLI 写入百分比且未指定模式时，使用固定水位。

```yaml
compactionMode: feedback
compactionHighWater: 0.42
compactionLowWater: 0.18
```

压缩会保留可取回的历史。需要旧细节时可让模型按关键词查归档，或按句柄读取原文。开启「原样上下文」会关闭折叠与去重，长对话成本可能上升。[压缩规则与参数优先级](./docs/limits.md)

## 启动与执行

在控制页「运行详情」中查看会话初始化、本轮首请求、首个模型内容、模型流和工具活跃时间。并发工具只计算重叠区间一次。模型流可能与工具执行重叠，两项相加不能代表回合用时。

A 模式记录已执行的计时实验和重复观测。单次本机耗时容易受进程启动、依赖加载和负载影响。插件可以根据已有观测给出短提示，不会代替模型运行基准、跳过重复命令或限制生成。触发条件见[重复操作与诊断](./docs/limits.md#重复操作与诊断)。

从解包目录运行 `node scripts/profile-run.mjs <路径>`，可离线分析一个 `session.v4.jsonl.zstd` 会话、`STREAM_LOOP_EVAL_DUMP` 导出的单回合 JSON 或包含 `attempts_*.jsonl` 的评测目录。工具只输出数值、阶段与实验类型，不向模型发送数据。

## 工具速查

Windows 随包提供 StreamBash 2.3.0。可以直接运行常见的 `.sh` 脚本，例如带 `set -euo pipefail`、`grep -C`、`find -printf`、`sed -i` 和 `xargs -0` 的流水线。插件后台和终端共用同一套 Shell 实现。原生支持数组、整数属性、目录栈、常用 ERR 与 EXIT 陷阱，`extglob` 扩展通配、`declare -n` 名称引用和双向进程替换。`tee >(命令)` 可以同时向多个下游写入二进制数据。需要交互式作业控制或尚未支持的 GNU 选项时，请保留 Git Bash。运行脚本前请确认环境与权限。DSH 中的 StreamBash 遵循会话沙箱策略。只读会话可以执行读取命令，工作目录不会扩大写入权限。沙箱不可用时受限调用会报错。独立运行的终端程序使用当前用户权限。详见 [StreamBash 说明](./docs/streambash.md)。

<details>
<summary>展开文本协议的 25 条命令</summary>

命令可用性取决于模式、插件开关和宿主授权。详见 [协议参考](./PROTOCOL-v1.md)。

| 命令 | 用途 |
| --- | --- |
| `tf-read` | 按范围读取文件，可选投影 |
| `tf-grep` | 按内容搜索，返回匹配行 |
| `tf-glob` | 按文件名模式搜索路径 |
| `tf-stat` | 查看路径信息 |
| `tf-write` | 写入文件正文 |
| `tf-edit` | 按原文精确替换 |
| `tf-append` | 追加内容，可指定锚点 |
| `tf-mkdir` | 建立目录 |
| `tf-mv` | 移动或重命名 |
| `tf-rm` | 删除文件或目录 |
| `tf-bash` | 运行 shell 命令 |
| `tf-code` | 通过运行时执行程序化工具调用 |
| `tf-call` | 用 JSON 参数调用指定宿主工具 |
| `tf-batch` | 组合多个只读操作 |
| `tf-peek` | 按句柄取回结果片段 |
| `tf-history` | 搜索或按行读取已归档的历史 |
| `tf-verify` | 启用内容寻址后比对文件摘要 |
| `tf-changes` | 列出变更记录 |
| `tf-diff` | 查看一次变更的快照差异 |
| `tf-revert` | 校验当前版本后回退指定变更 |
| `tf-ask` | 向用户提问并等待回答 |
| `tf-skill` | 加载技能说明 |
| `tf-plan` | 记录或修订可选的任务清单 |
| `tf-final` | 可选的显式结束，可附带回答 |
| `tf-yield` | 兼容旧调用，主动结束本回合 |

</details>

## 排障与卸载

- **没看到接管标记**　检查启动时指定的 profile，确认其中加载了该插件。临时补丁与已安装的插件分开使用。
- **面板和终端设置不同**　确认二者使用相同的 `DSH_HOME` 或 `STREAM_AGENT_STATE_DIR`。检查宿主是否显式指定了对应配置。
- **面板提示版本冲突**　有其他进程保存了设置。刷新面板，确认最新值后再提交需要调整的字段。
- **多进程使用同一状态目录**　请保留 `.stream-agent.lock.sqlite`。同机运行的插件进程用它协调本地写入，数据仍保存在 JSON 和 JSONL 中。故障恢复期间不要清理 `.dsh-tmp` 或 `.dsh-undo`。
- **卸载**　执行 `dsh plugin remove @hugesb/dsh-stream-agent --profile stream`，然后重启该 profile。

## 开发与验证

从源码仓库运行以下命令。宿主集成测试需要本地 DSH 的模块环境。

```sh
npm run build
npm test
npm run check
node scripts/replay.mjs . --functions --long
```

本版构建包含 `dist/` 152 个文件。0.8.7 的 Windows 全量回归覆盖 1569 用例 / 1569 通过，9 项回退开关检查全部通过。StreamBash 与 Git Bash 的 432 项差分沿用相同二进制的验证结果。长对话回放使用合成流，模型正确率和费用需另行实测。

[架构与维护指南](./docs/architecture.md) 说明主驱动分工、配置优先级、本地事务边界、崩溃恢复及离线对照方法。

[报告问题](https://github.com/54dsb1/dsh-stream-agent/issues) 时请附带 DSH 版本、操作系统、模式和最短复现步骤，先移除凭据与私有内容。

## 许可与致谢

[Apache-2.0](./LICENSE) · [第三方声明](./NOTICE)。项目从 [xuxiang/thinkflow](https://github.com/xuxiang/thinkflow) 派生，原作采用 MIT 许可，Copyright (c) 2026 沐雪清泽。感谢 larrye135 提供 dsh-bench 评测集。
