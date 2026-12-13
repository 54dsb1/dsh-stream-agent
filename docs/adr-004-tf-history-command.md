# ADR-004：新增 `tf-history`（已压缩区间的 BM25F 回查）

> 状态：接受（v0.6.6）
> 关联：`docs/roadmap-v0.6.6-context-governance.md` P1-3；PROTOCOL-v1.md §1/§8.1；
> `src/kernel/history-index.ts`；`src/entry/loop.ts`（命令处理）；`scripts/check-consistency.mjs` 检查 5。

## 背景

v0.6.6 的压缩治理把大观测退役/脏数据折叠后，模型只看到句柄或摘要行。句柄可取回的前提是
**模型记得句柄**；但真实长任务里，模型往往只记得"前面某次测试报过什么错"，不知道句柄。
路线图 P1-3 要求：对已压缩区间建轻量索引，支持 `queries[]`、`chronological`、按 `[L#]` 行号读，
验收标准是"不知道句柄也能找回旧报错；检索命中率 ≥80%"。

## 决策

新增第 25 条协议命令 `tf-history`：

- `queries="报错关键词,文件路径"`（或 `query="…"`）：多查询，任一命中即入选，分数取各查询最大值；
- `handle` + `from_line`/`to_line`：按行号（1 基闭区间）读归档原文，行号即结果里给出的 `[L#]`；
- `chronological="true"`：按回合序返回（排障时看"先后发生了什么"）；
- `limit`：返回条数上限（缺省 10）。

索引是**纯内存、零模型**的 BM25F：字段权重 target 3.0 / tool 2.0 / 正文 1.0；分词为 ASCII 词
+ CJK 单字/双字（不依赖外部分词器）。索引数据源 = 压缩/退役时写入 WAL 归档的块（上限 512 篇，
超出淘汰最旧）。命中结果为 `[L#] handle=… score=…` + 单行片段；模型可再按 handle 行号读原文。

## 为什么不复用 tf-peek

`tf-peek` 的入口是**句柄**——它解决"知道地址怎么取"，不解决"不知道地址怎么找"。
`tf-history` 只做检索与定位，不返回大段原文；取原文仍走 `tf-peek` 的行段通道（预算、
投递账本、脱敏全部沿用既有路径）。两者职责分离，避免把检索语义塞进取回通道。

## 影响

- 命令表 19 → 25（0.6.2 的 5 条文件原语 + 本命令）；`check-consistency` 检查 5 的上限同步为 25。
- 协议文本只加一行示例 + 一句说明（稳定前缀成本可忽略；`compactionGovernance.history=false` 时
  命令级失败 `history-disabled`，且协议不声明该能力）。
- 检索索引与归档都在 `projectDir/.dsh-stream-agent/compaction/`（已 gitignore），不改变 wire 形状。

## 备选方案

1. **给 tf-peek 加 `query=` 检索**：会混淆"按地址取回"与"全文检索"两种预算/账本语义，且
   `tf-peek` 的 `query` 已被字符级续搜占用（v1.1.0），不可复用。
2. **依赖宿主 grep 检索归档文件**：把归档路径暴露给模型、每次检索起进程，成本高且不可控。
3. **模型摘要内嵌全部关键词**：摘要体积随历史线性增长，与"压缩"目标冲突。

## 验收

- `test/kernel/history-index.test.ts`：英文报错、中文查询、多查询、chronological、行号读、命中率。
- `test/v066-governance.test.ts`：压缩后 `tf-history queries=…` 找回已退役块，并按 `[L#]` 读出原文。
