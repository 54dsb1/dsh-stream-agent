# ADR-003：命令表硬上限 17 → 19（tf-batch + tf-verify 入表）

- 状态：已接受（2026-12-03，0.5.4-P8）
- 关联：PROTOCOL-v1 §8.1（加语法评审流程）、§6.4 / G2（命令表硬上限）、
  docs/adr-002-change-commands.md、docs/plan-v0.5.4-thinkflow-core.md §6.6（H2-⑥）
- 触发：0.5.4-P8 批次二把两条命令加入协议表，检查 5 的上限随之从 17 提到 **19**——
  按 ADR-002 的纪律（"后续再加命令仍须走 §8.1 流程 + 新 ADR"）必须补本 ADR。

## 决定

上限提到 **19**，新增两条：

| 命令 | 语义 | 依据 |
| --- | --- | --- |
| `tf-batch` | 声明式只读批（ops[]：tf-read/tf-grep/tf-glob/tf-call 只读族 + 逐 op 投影） | plan §3-P6（0.5.4 P6，先于本 ADR 落地，此处补登记） |
| `tf-verify` | 内容寻址校验（path + 16-hex sha256 截断；只回一行匹配/失配，不回正文） | plan §6.6 H2-⑥（内容寻址会话状态面） |

## 为什么不合并 / 不退役

1. `tf-batch` 是"一回合 N 次只读调用"的独立执行形态（正文 JSON ops、逐 op 投影），
   与任何既有命令的属性面都不同构；塞进 `tf-call` 会把 batch 语义与单调用语义混在一个
   属性分支里，解析/诊断都更含糊。
2. `tf-verify` 与 `tf-read` 的差别是**零正文 + 机器可核对的摘要判定**，是机器验收证据
   （final 闸直接消费）；用 `tf-read expect_sha` 兼做会让"读"与"验"的失败面混同。
3. 两条都**无正文或固定正文形态**（batch 是 JSON、verify 零正文），不引入新的围栏规则；
   协议文本成本由各自的协议段/说明承担，默认装配不变（tf-batch 由 `toolBatch.enabled`
   控制，tf-verify 由 `contentIdentity.enabled` 控制；关掉 = 命令级结构化失败，不是静默）。

## 后果

- `scripts/check-consistency.mjs` 检查 5 的上限 = 19（引用本 ADR + ADR-002）。
- 19 不是"随便加"的许可：再加命令仍须走 §8.1 + 新 ADR。
- 关断开关时两条命令都必须是**可见的结构化失败**（不静默忽略），与既有命令同纪律。
