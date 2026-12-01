# 0.5.3 研发支线：三轮独立隐藏 bug 审查记录

> 审查对象：`wip/0.5.3-hardening`（P0-3 / P1-1 / P0-2 / P1-5 四项新功能 + 其交互面）。
> 方法：每轮「独立子代理审查 → 主控修复并验证 → 独立子代理复查」，审查者不改代码，
> 修复必须带可复现断言（能在还原旧代码的副本上失败的才算有效）。
> 基线：v0.5.2（`3cddec5`）。

## 为什么需要这三轮

四项功能本身有测试，但测试锁的是**写代码时的假设**。独立审查的价值在于从
"这段代码想做什么"回到"运行时会做什么"，尤其能抓到：

- 位置错误（功能在，但挂在了错的时机）；
- 死分支（条件永远不成立，代码从未执行过）；
- 语义漂移（文档/注释/字段名与实现相反）；
- 环境差异（平台、冻结对象、端口缺失）。

## 第 1 轮

### 发现（12 条，11 条成立）

| # | 级别 | 问题 | 结论 |
|---|---|---|---|
| 1 | S1 | 验收门塞在"每回合只跑一次"的构建块里：同回合只跑第 1 步，模型修好也不复验 → 一路拒到 blocked；`maxRounds`/放行是死代码 | 成立，修 |
| 2 | S2 | 验收脚本在任务第 1 步就针对未完工工作区执行 | 成立，修（随 #1） |
| 3 | S2 | tf-read 的幂等回灌被 8192 截断，与"非 tf-read"口径冲突 | 成立，修 |
| 4 | S2 | 普通观测注入的上限是死分支（循环只放行 skeleton，而骨架被豁免） | 成立，修 |
| 5 | S2 | 失败事由取头部而非尾部（字段名叫 `tailChars`，实现是 `slice(0, n)`） | 成立，修 |
| 6 | S2 | 门开了但缺 `projectFacts`/`runVerification` 端口 → 静默不生效 | 成立，修 |
| 7 | S3 | `existsFile` 抛错未捕获 → 整回合 driver-error | 成立，修 |
| 8 | S3 | P0-3 成功告警是死分支（安装时 `marked` 必为空） | 成立，修 |
| 9 | S3 | 冻结服务上 `svc.executable = ...` 抛错 → 整个 entry 挂载失败 | 成立，修 |
| 10 | S3 | P1-5 声明落在 preset 的 `config.plugins`，默认部署（主 bundle）不受影响 | 成立，修 |
| 11 | S3 | `LoopEntryConfig` 里 `verifyScript` 成员重复（tsc 会 TS2300） | 成立，修 |
| 12 | S3 | "失败事由取尾部" | 与 #5 同一问题（复核时确认），合并 |

### 修复要点

- 抽出 `#checkDeliveryScript()`：只在交付尝试处执行、每次尝试复验、跑满 `maxRounds` 置
  `#verifyReleased` 放行并记 `released`。
- 收敛闸新增分支：门已放行时不得用"无增量重复"抢先 blocked。
- `capTextTail()`：尾部截断（构建/测试失败断言在末尾）。
- P1-1：删掉骨架豁免（骨架不是有界形态）；tf-read 回灌豁免。
- P0-3：赋值入 `try`；新增 `onMark`/`onFailure` 回调。
- P1-5：停用行移到主 bundle；`check-consistency` 泛化停用行判定。

### 复查（第 1 轮后）

确认 9 条成立，同时抓出**修复自身引入的回归**：

| 级别 | 问题 | 处置 |
|---|---|---|
| S1 | 探测不到脚本时缓存 `null`，下一次交付 `null.endsWith` → TypeError 打死回合 | 加 `if (script === null) return`（后随定序调整，该路径已不可达，守卫保留） |
| S1 | 收敛闸新分支把**构建失败**当交付（只检查了 verify 状态） | 门移到 ③④ 之后：`prematureFinal` 已由构建/依赖/占位设置时不再跑门，分支条件加严 |
| S2 | `requireFinal=false` 的流末正文交付完全绕过门（默认形态！） | prose 交付前补门，失败则挂 `#pendingNotes` 不交付 |
| S2 | 无效 final（占位/过期）也消耗 `maxRounds` | 门后移后只对"可交付候选"计次 |
| S2 | 脚本执行异常分支不置 released、不写台账 | 与失败分支对齐 |
| S2 | `#verifyPassed` 无失效钩子：通过后又改坏仍放行 | 记写入水位 `#verifyPassedAtMutation`，有新写入则失效 |
| S3 | 饥饿升格块不走注入上限（骨架全文 41k） | 走同一 `capFeedbackText` |
| S3 | `Object.seal` 半安装：包装生效但返回 null，告警与事实相反 | 两处赋值分开 try |
| S3 | 验收脚本方言与平台不匹配（Windows 上跑 `.sh`） | 仅宿主 shell 通道做方言匹配，不匹配记 `dialect-mismatch` |
| S3 | CHANGELOG 与实现漂移（三处） | 同步 |

## 第 2 轮

复查的重点是"第 1 轮修复本身的错"。发现的问题全部集中在**定序**与**状态机**上：

| 级别 | 问题 | 处置 |
|---|---|---|
| S1 | 空脚本缓存 `null` → `null.endsWith` TypeError | 加守卫（定序调整后该路径已不可达，保留为防御） |
| S1 | 收敛闸把构建失败当交付 | 门移到 ③④ 之后；`prematureFinal` 已存在时不跑门 |
| S2 | `requireFinal=false` 的正文交付完全绕过门（默认形态） | prose 交付前补门 |
| S2 | 无效 final 消耗 `maxRounds` | 同上（门后移） |
| S2 | 脚本执行异常不放行、不记账 | 与失败分支对齐 |
| S2 | `#verifyPassed` 无失效钩子 | 记写入水位 |
| S3 | 饥饿升格块不走注入上限 | 同上限 |
| S3 | `Object.seal` 半安装 | 两处赋值分开 try |
| S3 | 脚本方言与平台不匹配 | 仅宿主 shell 通道做匹配 |

## 第 3 轮

这一轮跳出新功能，审**跨模块不变量**（前缀单调 / 账本预算 / 恢复 / 错误与脱敏）。

| 级别 | 问题 | 数据流 | 处置 |
|---|---|---|---|
| S1 | 交付校验输出未脱敏 | runVerification → `#buildFailure` / `#verifyFailure` / 台账 → 下一请求 | 三处 `redactSecrets`（含台账 detail） |
| S2 | 回合边界不清易变尾 | `setTail` → finally 只 commit 不 clear → 下一回合首请求 | commit 后 `clearTail()`（兼容只有 setTail 的桩） |
| S2 | 压缩丢块后 span 账本不失效 | `dropAppendHead` → 账本仍记"已投递" → `tf-peek` 回 `[unchanged]` | 新增 `invalidateDelivered()`，压缩/段边界各调一次并记台账 |
| S2 | 意图日志映射失败不回执 | 先写 intent → `mapped===null` 早退 → resume 见 pending 停机 | 早退前补 `onIntentReceipt({ok:false})` |
| S3 | dedup 计 injected 但从不注入 | `obs.ts` dedup 分支 `injectedTotal++`，装配器 `continue` | 去掉计数，口径与 wire 一致 |
| S3 | `#writtenPaths` 不随任务复位 | 回执文案"本任务"，实现是会话级 | `pushUserTask` 清空 |
| S1 | tf-code 结果未脱敏（收尾复核） | `rec.output` → 注入块 | 注入前 `redactSecrets` |
| S2 | 压缩后 dedup 记忆未失效（收尾复核） | 清 span 但 `lastHashByKey` 仍在 → 重读判 dedup → 零反馈 | `invalidateDelivered` 同时清 dedup 记忆 |
| S2 | 清尾条件过窄（收尾复核） | commit 被跳过/抛错时不清 → 残留尾跨回合 | `finally` 里无条件清 |

### 三轮合计

- 修复 29 处（S1 5 / S2 14 / S3 10）。
- 每条修复都带断言，且**在还原旧代码的副本上验证过断言会失败**（对照组），避免"测试跟着实现走"。
- 三轮共新增 22 条用例（v070 +3、v071 +2、v072 +2、v073 +5，其余为改写既有用例）。
