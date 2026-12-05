# 内置哈希预测的成本审计（0.6.0）

> 结论先行：**按 token 口径不划算，0.6.0 起默认关闭**。
> 代码开关：`contentIdentity: { enabled: false }`（见 `src/kernel/content-identity.ts`）。
> 需要时显式开启；判断依据与复算公式见下。

## 1. 这里说的"内置哈希预测"是什么

本插件里与"用哈希预测内容没变"相关的机制有两条，必须分开算账：

| 机制 | 代码位置 | 是否注入额外上下文 | 0.6.0 默认 |
| --- | --- | --- | --- |
| **A. 内容寻址状态面**（`expect_sha` / `tf-verify` / 压缩边界内容状态块） | `src/kernel/content-identity.ts`、`src/entry/loop.ts` | **是**（状态块 + 协议段要点） | **关** |
| **B. span 账本 / 重复观测去重**（同 key 同 hash → `[unchanged]`，不重灌正文） | `src/kernel/obs.ts`（`lastHashByKey` / `deliveredSpans`） | **否**（命中时只回一行，不命中零注入） | 开 |

本审计只针对 A。B 没有经常性上下文支出，保持默认开启。

## 2. 成本项（A）

设：

- `S` = 内容状态块的单次上下文成本（token）。
  每行 ≈ `path=` + 相对路径（平均 20–40 字符）+ ` sha=` + 16 hex + ` handle=obs:read:…`，
  约 **15–25 token/路径**；上限 64 行（`CONTENT_STATE_MAX_LINES`）。
  典型会话 3–10 个已见文件 → **约 50–250 token/块**。
- `K` = 该块在稳定前缀里继续存在的请求数（它在压缩边界后进入 durable 区，之后每个请求
  都随前缀发送；缓存命中后按 cache-read 计价，但仍是上下文占用）。
- `P` = 协议段新增要点（"expect_sha 仅对 ≥2KB 内容有效…"）的固定成本，约 **30–50 token**。
- `H` = 一次哈希核对的成本：`expect_sha` 属性 + 一行回执 ≈ **25–40 token**
  （16 hex 本身约 8 token，回执一行约 20–30 token）。
- `U` = 本会话真正使用哈希核对的次数。
- `B` = 被省掉的一次重读正文 token（文件正文 / 4，或 usage 口径下的实际值）。
  2 KB 文本 ≈ 500 token；8 KB ≈ 2,000 token；≥2 KB 门控之外的超大文件收益更高。

**净收益**：

```
net ≈ U × (B − H) − K × S − P
```

**盈亏平衡使用次数**：

```
U* = (K × S + P) / (B − H)
```

代入典型值（S=150、K=20、P=40、B=500、H=30）：

```
U* = (20 × 150 + 40) / (500 − 30) ≈ 6.5
```

即：一个 20 请求的会话里，**至少要用 7 次哈希核对**才回本。若模型只是在少数回合
"确认一下文件没变"，使用率低于 1/3 请求时，净收益为负。

## 3. 为什么使用率通常不够

1. **模型不会自发使用 sha**。它必须先从状态块拿到当前 16-hex，再在下一次 `tf-read` /
   `tf-peek` 里回填 `expect_sha`。这是一条额外的协议纪律，不是默认行为。
2. **状态块本身会诱发"再确认一次"**。模型看到 sha 后容易多发一次 `tf-verify`，
   而 `tf-verify` 的收益只有"确认没变"——如果本来就不需要确认，这是纯支出。
3. **压缩边界重放是经常性的**。块进入 durable 前缀后一直占上下文；`K` 往往等于
   两次压缩之间的全部请求数。
4. **`expect_sha` 有 2 KB 门控**（小文件直接读更省），进一步压低了可用场景。
5. **缓存打折不等于免费**。稳定前缀的 cache-read 单价低，但仍按 token 计费；
   而省下的正文往往发生在**同一请求**（full 注入），单次收益大但需要模型主动触发。

## 4. 什么情况下值得开

满足任意两条再开：

- 长会话（≥ 20 请求）且任务本身是"反复确认同一批文件未变"（例如长构建/长测试循环、
  多轮 review 同一目录）；
- 已见文件数少（≤ 10）而单文件大（≥ 8 KB），状态块成本占比低；
- 台账里 `unchanged-sha` 次数 / `content-state-replay` 次数 ≥ 1（说明模型真的在用）；
- 团队愿意在协议里明确要求模型"重读前先 `tf-verify`"。

开启方式（任选其一）：

```bash
# 装配 config
config: { contentIdentity: { enabled: true } }
```

```js
// 控制页/CLI 不直接暴露该开关（它不是 limits 键）；改 profile patch 的 config
```

## 5. 复算方法

从台账取数（`plugin:tf-agent/command` 与 `plugin:tf-agent/cache`）：

- `kind=unchanged-sha` 的记录数 = `U`（哈希命中次数）；
- `kind=expect-sha-miss` 的记录数 = 失配次数（这些没有省正文）；
- `cause=content-state-replay` 的记录数 = 状态块重放次数；
- `cause=compaction` 的 `compactionCount` 差值 = `K` 的近似上界；
- `estimatedBefore/estimatedAfter` 可估算 `B` 的量级（摘要省掉的正文 token）。

如果 `U` 明显小于上面的 `U*`，保持关闭。

## 6. 与"默认关"相关的行为变化

- `contentIdentity` 默认 `false`：`expect_sha` 属性被忽略（全文照给，不报错）；
  `tf-verify` 命令级结构化失败（失败可见，不静默）；压缩边界不产生内容状态块。
- 显式 `contentIdentity: { enabled: true }`（或标量 `true`）恢复全部行为。
- 单测覆盖：`test/kernel/v088-h2-pure.test.ts`（默认值）、`test/v088-h2-batch2.test.ts`、
  `test/v089-p8r1-fixes.test.ts`、`test/v0892-p8r1b-fixes.test.ts`（显式开启下的机制）。
