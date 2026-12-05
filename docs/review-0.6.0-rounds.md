# 0.6.0 审查轮次记录

日期：2026-12-05　　分支：`wip/0.5.3-hardening`

## 范围

0.6.0 改动覆盖：模型反馈驱动压缩水位、内置哈希预测默认关闭、控制面板默认值显式化、
README/协议/发布流程更新。审查分两轮，第二轮在第一轮修复并全量回归后进行。

## 第一轮（多子代理并行）

四个子代理分别审查：内核治理/压缩、entry 驱动器、控制面/UI、发布/文档。
共记录约 60 条发现，按影响面修复；关键项：

### P0/P1（已修）

| 问题 | 修复 |
| --- | --- |
| 溢出后学习到的低水位可能被"压缩后仍溢出"的样本污染 | 低水位只从**非溢出**的压缩后样本学习；溢出只用 `min(prev, ratio-0.05)` 回退高水位 |
| 压缩投影判定漏掉 keepFloor 尾巴，可能每请求重复换基 | 修正判定口径；回归用例覆盖"单次无进展不停摆" |
| 计划性换基被 O6 前缀断言误判为破坏（fail-closed） | 新增 `rebase-registry`：压缩/通道切换/段边界/前缀自动续跑显式登记，断言器消费后重置基线 |
| 供应商上下文溢出错误被当作不可重试致命错误 | 溢出 finish 原因豁免 NON_RETRYABLE，进入反馈/立即压缩路径 |
| `--set k=v --replace` 中 `--replace` 被当作赋值 | CLI 解析剔除 `--*` 开关 token |
| UI limits 草稿随状态轮询被覆盖 | `dirty` 时保留草稿；409/来源锁展示明确提示 |
| 同 id 同 summary 的 final 跨任务重发时不刷新候选 turn，导致 missing-final 无限请求 | 幂等分支同步刷新候选 `turn/step` |
| 泄漏扫描只扫"新增观测 × 全部消息"，后到请求里出现旧 blob 永远漏报 | 两轴增量：新记录 × 全部消息、旧记录 × 新消息；已泄漏句柄幂等 |
| `gate.commit` 不校验凭据绑定的 taskId/specHash | 增加 `binding_mismatch` 结构化拒绝（action 允许 spec→commit 配对） |
| 暂存/意图/变更目录直接用 sessionId 作路径 | `safeFileName` 统一安全化 |
| 本地 KvUnit 损坏后下一次写入会覆盖唯一原始数据 | 损坏文件先备份 `.corrupt` 再按空库打开 |
| 句柄快照写序号但从不删除旧键，store 变小时 resume 复活已淘汰句柄 | 写 `__count__` 计数哨兵，load 只取前 n 条 |

### P2/P3（已修，摘录）

- `tf-peek` 的 `from_line/to_line` 非数字时静默返回空正文 → 结构化 `invalid-line-range`（执行与延迟取回两路径）。
- `obs.peekWithLedger` 部分重叠说明把行数写成"字符"且跨 span 重复计数 → 改为"省略行数"。
- `obs.reset()` 未清文件绑定 → 新任务不再携带旧任务 path/handle。
- `toolIndexing.maxChars/maxDefs = 0` 被当成"必超阈值" → 0 表示该维不启用，两维皆 0 时不索引。
- `tf-edit` CRLF 行尾导致标记行/标签值不匹配 → 入口统一归一 LF。
- `regex-budget` 嵌套量词漏判 `(a{2,})+`。
- `delivery.evaluatePredicate` 对 run 类谓词访问 `path` 会抛错 → 入口分流并 fail-closed。
- `unifiedDiff` 零计数 hunk 头起始行 off-by-one。
- `tf-final` 的尖括号占位（`<填写答案>`）未识别。
- `payloadRefLine` 在无句柄时仍宣称可用 tf-peek 取回 → 只有首个块带 id 时才给指引。
- 协议在 `contentIdentity` 关闭时不再宣传 `expect_sha`（省 token；默认装配不出现该句）。
- `cacheStats` 聚合三元组随 records 滚动窗口缩水 → 跨 trim 累计和。
- 发布：`npm pack` 补 `NOTICE`/`PROTOCOL-v1.md`；`release.yml` 不与 `release.mjs` 重复 npm publish。

## 回归

- `npm test`：**1025 用例 / 1024 通过 / 0 失败 / 1 预置跳过（零 API）**
- `npm run check`：7/7 全绿
- `npm run build`：50 个 dist 文件 + UI bundle
- `npm run gate -- --offline`：G1/G2/G3 通过（G4/G5/G6 按设计仅发布/真机判定）

## 第二轮

三个子代理复扫内核、entry/UI、发布/文档。以下为内核与发布线的修复（entry/UI 结果到达后追加）：

### 内核

| 严重度 | 问题 | 修复 |
| --- | --- | --- |
| P1 | `gate.commit` 对畸形凭据（缺 `specHash/taskId`）拼 detail 时抛 TypeError，action-gate 的 fail-open catch 会放行未验证的 commit 级工具 | 入参先归一为字符串再比对，任何畸形凭据只返回结构化 `binding_mismatch/unknown`，绝不抛异常 |
| P2 | `maxInputTokens` 变化时同一次 `observeCompactionUsage` 把新到的 overflow 硬信号清掉 | 分母重置只清比率学习值，不清 `overflowPending` |
| P2 | `splitEditBody` 整段 CRLF→LF，CRLF 仓库的 old 字面量匹配不到、new 写回混合行尾 | 只对标记行做 CRLF 容忍；old/new 行尾原样保留 |
| P2 | 面板 `limitCatalog.effective` 未包含 contextRaw/contextFold 强制置 0 的截断键与派生 `stallReentries` | `effectiveParams()` 补齐 7 键并纳入控制面 effective 覆盖 |
| P2 | `tf-final` 把合法单尖括号答案（`<div>`/`<T>`）判成占位 | 尖括号内必须含占位词（填写/答案/placeholder/…）才拒绝 |
| P2 | `protocol` 命令预览仍含 `expect_sha` 句，与默认装配差 74 字符 | CLI 默认按 contentIdentity 关闭预览，`--expect-sha` 可看开启形态；full 基准同口径 |
| P2 | `cacheStats.providerInputSum` 在 `#record` 时累加（usage 尚未回填 → 恒加 0），trim 后仍缩水 | 改在 usage 回填处累加，`#record` 只累加已带值记录 |
| P2 | 压缩反馈的 `overflowPending/awaitingPostCompaction` 跨任务泄漏 | 任务边界清这两个悬置旗标，保留学习水位/样本 |
| P2 | `obs.reset()` 无生产调用，新清 fileBindings 是死代码 | 新增 `clearFileBindings()` 并在任务边界调用 |
| P3 | `tree -oFILE` 连写未识别为写操作 | `TREE_MUTATING_RE` 覆盖 `-o\S*` / `--output=` |
| P3 | 通用 block id 被写进 `tf-peek handle=` 指引 | 仅 `obs:/request:/receipt:` 形态的 id 才给取回指引 |

### entry / 控制面 / UI

| 严重度 | 问题 | 修复 |
| --- | --- | --- |
| P1 | 复用较早 final id 时只刷新 turn、不移动到数组尾，流末仍取旧候选 → 合法答案不交付 | 重复声明 splice→push 到数组尾；取“本回合最后一条有效候选”，占位重放不覆盖有效答案 |
| P1 | UI `{limits:{}, limitsReplace:true}`（全清空）返回 400 且 message 为空 | 空对象 + replace 继续表示清空；仅“给了键但全非法”才 400，并给兜底错误文案 |
| P1 | UI 上限提交失败仍清 `dirty` → 草稿被旧值回滚；清空不回填草稿 → 旧值被重新写回 | `await onApply` 成功后清 dirty；清空成功同时 `setDraft({})/setDirty(false)`；失败保留草稿 |
| P2 | CLI `limits --reset` 文案仍说“= 不限制”，实际回到默认层 | 文案改为“回默认层（不是不限制）”，并列明 0 对并行度/锚间隔的特殊含义 |
| P2 | CLI effective 未派生 `stallReentries`（运行时跟随用户 maxReentries） | CLI/JSON 与运行时同规则派生 |
| P2 | `maxRebases*` 的 -1 原样显示、并行度/锚间隔的 0 显示“不限制” | -1 → “不限制”；0 → “默认 3 / 默认 200” |
| P2 | `contextRaw=true` 时仍上报/落盘 contextFold=true，面板显示矛盾 | 开关互斥：raw 开则 fold 关；状态投影 `raw !== true && fold !== false` |
| P2 | 落盘失败时 UI 仍提示“已保存” | `persisted:false` 显示“已生效但落盘失败，重启会丢” |
| P2 | 降级视图缺开关来源，env 锁定的开关可被“改写成功” | fallback 补 source/locked；路由对 env/config 锁返回 409 |
| P2 | `applyLimits` 把 env/config 合并视图覆盖成仅文件层，新会话丢失 env 上限 | 写盘后重新 `resolveControlState` 刷新内存视图 |
| P2 | 任务边界清空文件绑定，PE-3 跨任务 stale 校验被关掉 | 改为任务纪元：绑定保留给 stat 校验，内容状态块只取本任务 |
| P2 | 泄漏扫描的全进程消息集合存正文、跨会话串味 | 按 sessionId 分桶 + 只存 sha256；每会话 4096 上限 |

### 发布/文档

- `release.mjs` 改为 **npm 发布 → 打 tag → 推送**；正式发布强制 `check` + 非离线 `gate`（dry-run 跳过硬门禁）。
- GitHub Release 只由 `release.yml` 创建（`gh release view || create` 幂等），脚本删除 Releases API 调用。
- 同版本 npm 已存在时不再中止，继续核对 tag/Release；tag 已建但 npm 缺失时自动按同版本重试。
- npm scope 校验支持组织成员（`npm org ls`）；`publishConfig.access=public`；prerelease 比较纳入 `pre`。
- README 快速开始改为可执行的绝对 `file:` 依赖 + `npm install`；明确 preset 子包未单独发布。
- README dist 49→50、测试数随回归回填；`check` 新增 dist 文件数与中英文测试数一致性断言。
- 文档补充 feedback 水位的前提：`maxInputTokens > 0`，未设置时不做预算压缩。
- `eval/GATE-0.6.0.md` 顶部标明发布阻断（G4/G5/G6 未回填）；`node scripts/release.mjs` 正式发布会拒绝。

## 回归（第二轮后）

- `npm test`：**1026 用例 / 1025 通过 / 0 失败 / 1 预置跳过（零 API）**
- `npm run check`：7/7 全绿
- `npm run build`：50 个 dist 文件 + UI bundle
- `npm run gate -- --offline`：G1/G2/G3 通过
- `node scripts/release.mjs --dry-run --force-branch --no-npm --no-github`：通过（目标 0.6.0，未提交/推送/发布）
