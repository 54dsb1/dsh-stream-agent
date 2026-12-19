# 测试规范与接手手册（dsh-stream-agent）

> 适用版本：v0.6.6 开发线（package.json 仍为 0.6.5，未发版）
> 最后更新：2026-12-13
> 读者：下一位接手测试 / 优化 / 迭代的工程师
> 配套：`docs/roadmap-v0.6.6-context-governance.md`、`README.md#全量测试结果110-题`、`CHANGELOG.md`

本文只回答四件事：**测什么、怎么测、结果怎么算、哪些线不能踩**。
照着第 8 节的 SOP 走，第一天就能独立跑完一轮“本地全绿 → 10 题冒烟 → 结论”。

---

## 0. 一分钟了解现状

| 项 | 当前值 | 说明 |
| --- | --- | --- |
| 单元/集成测试 | **1339 用例 / 1338 通过 / 1 跳过**，214 suites | `npm test`，约 3 分钟 |
| 装配一致性 | **7/7 全绿** | `npm run check` |
| 构建 | `dist/` 与 `src/` 同步 | `npm run build`（dist 入库，必须重建） |
| v0.6.5 全量基线 | 88/110，¥8.8004，619 请求，878,326 输出 | 单轮 110 题，README 口径 |
| 无插件 baseline | 92/110，¥12.7338，1,263 请求，952,367 输出 | `D:/E1/pkg/runs-archive-std-20261210` |
| v0.6.6 最新 10 题冒烟 | **8/10，单轮 ¥0.7784** | `runs-v066-r1-smoke10`（2026-12-13 17:26）；未达发布线 |
| 当前主阻塞 | `office-ssb-41-47` 空产物收尾 | 连续两次复测均 `no output file`，见 §7 |

**压缩板块已开启（治理臂）**：`D:/E1/pkg/overlays/stream-standard.yml` 设
`maxInputTokens: 120000`；实际生效 `maxInput: 120000 / highWaterTokens: 78000 /
modelWindow: 128000`（`plugin:tf-agent/context` 台账可复算）。但 10 题冒烟水位
mean 5.6–9.7k、p95 最高 16.4k，**远低于 78k 触发线**——治理路径是"已上膛但本轮未击发"：
compaction 台账只有 `usage-feedback` 观测记录，没有真实压缩。验证压缩本体需要
60–100 步长回合切片（§6.6）。

**工作树状态**：数据新鲜度修复已提交为 `b7a4f7e`（sha16 绑定）与 `aa75668`（集成用例）；
以下改动仍在工作区未提交（接手时先 `git status`，不要覆盖）：
- P0-1 水位采样解耦、Windows `python3` 纠正、`python -c` 引号纠正、digest-final 交付守卫；
- v0.6.6 P0 未闭合 DSML 提前止损（`test/v066-dsml-runaway.test.ts`）；
- 单引号属性值解析（`test/kernel/parser.test.ts` 两例）；
- modeA「零命令零正文收尾 + 产物未落地」第 2 次交付提醒（`V065-14`）。

---

## 1. 环境与前置

| 依赖 | 要求 | 检查 |
| --- | --- | --- |
| Node | ≥ 22.18 | `node -v` |
| DSH | ≥ 0.2.2-rc.1（bench 固定 rc.1） | `dsh --version` |
| Python | 3.12（bench 判分器） | `python --version` |
| Git Bash | Windows 上 `tf-bash` 的 POSIX 路径 | `bash --version` |
| zstd | 解会话日志 | `zstd --version` |
| Bench | `D:/E1/pkg`（独立仓库/工作区） | `python D:/E1/pkg/bench/bench.py status` |

路径约定：
- 插件仓库：`D:/AIagentoutput/zcode/010-harness/dsh-stream-agent-plugin/dsh-main-market`
- Bench 根：`D:/E1/pkg`（`bench/`、`tasks/`、`runs/`、`overlays/`）
- 评测产物：`D:/E1/exports/`、`D:/E1/*.md`、`D:/E1/v066_*.py`
- 测试机上的 `runs` 目录**永远不要原地覆盖**（§6.3）。

---

## 2. 测试分层与文件地图

| 层 | 位置 | 特点 | 什么时候加 |
| --- | --- | --- | --- |
| 内核纯函数 | `test/kernel/*.test.ts` | 零 IO、零框架、可复算；直接 import `src/kernel/*` | 水位/地板/压缩/句柄/索引等纯逻辑 |
| 驱动器集成 | `test/vNNN-*.test.ts` | 真 `SingleStreamDriver` + mock 流 + 临时目录 | 命令解析、回灌、守卫、交付、压缩边界 |
| 金样 | `test/golden/`（如 `v040-protocol.txt`） | 逐字节比对；只在“协议文本有意变更”时重生成 | 协议段/系统提示改动 |
| 场景 | `test/scenarios/` | 可复放的场景数据 | 长流程/回归样本 |
| 宿主一致性 | `test/host-conformance.test.ts` 等 | 宿主契约（事件、release、state） | 适配宿主新版本 |
| 发布门禁 | `scripts/gate.mjs`、`eval/tools/*` | G1–G6；回退演练、四臂 | 发布前，不在日常改 |

命名规范：
- 驱动器用例：`test/v066-freshness.test.ts`、`test/v062-r9-delivery-budget.test.ts` ——
  **版本号 + 主题**，一个文件覆盖一组相关行为。
- 内核用例：`test/kernel/obs.test.ts`、`test/kernel/task-state.test.ts` —— 与被测模块同名。
- 用例 ID：`PE-3a`、`R9-5`、`P0-1` 这类**可被文档/台账引用**的编号；新用例尽量沿用主题前缀。

当前与 v0.6.6 直接相关的文件：

| 文件 | 覆盖 |
| --- | --- |
| `test/v066-governance.test.ts` | P0-1 水位（含不压缩也采样）、P0-4 Stage-1、P0-5 要求保留、P0-6 窗口、P0-7 WAL、P1-3 `tf-history`、P2 语义检查点 |
| `test/v066-freshness.test.ts` | 外部改文件 → `[stale]`；task-state `stale=1` 不并列新 sha；写句柄 keepHandle；Windows `python3` 纠正 |
| `test/kernel/obs.test.ts` | 句柄快照/版本、写后 tombstone、绑定淘汰后仍可判 stale、`[stale]` 双 sha |
| `test/kernel/task-state.test.ts` | `stale=1` 渲染与“stale 条目不得带 sha” |
| `test/kernel/compaction-governance.test.ts` | 水位/地板/掩码/切点/净收益/账本/窗口/语义 schema |
| `test/kernel/history-index.test.ts` | BM25F 检索、`[L#]` 行号读 |

---

## 3. 本地测试：命令与判据

### 3.1 最常用

```bash
cd /d/AIagentoutput/zcode/010-harness/dsh-stream-agent-plugin/dsh-main-market
npm test                                   # 全量，约 3 分钟
node --test test/v066-freshness.test.ts    # 单文件，秒级
node --test test/kernel/obs.test.ts        # 内核单文件
npm run check                              # 7/7 装配一致性
npm run build                              # 重建 dist（dist 入库）
```

判据（缺一不可）：
1. `npm test` **0 fail**；跳过数只能是已知的 1 个。
2. `npm run check` 输出 `7/7 全绿`。
3. `npm run build` 成功，且 `dist/` 与 `src/` 同步（build 会做 smoke import）。
4. README 的测试数必须等于本次实际值（`1339 用例 / 1338 通过`）；中英文一致。

### 3.2 发布门禁（不要日常跑）

```bash
npm run gate -- --stamp <本次批次>     # G1–G6；缺数据 = FAIL
node eval/tools/rollback-drill.mjs     # G6 九项回退演练，离线 9/9
```

- G1 装配一致性、G2 单 loop 权威、G3 零残留、G4 tag=package、G5 四臂对照、G6 回退演练。
- G5 需要真实四臂数据，历史上曾由用户明确豁免；**豁免内容不得写进推送文件**。
- `eval/GATE-0.6.5.md` 是本地记录，**不提交、不推送**。

---

## 4. 写测试的硬规范

### 4.1 基本形态

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';

test('P0-x：行为一句话（可被台账引用）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tf-xxx-'));
  try {
    // 1) 建输入文件
    // 2) 用 scripted 流按请求顺序喂模型输出
    // 3) await driver.runTurn()
    // 4) 断言 prompts / records / 命令 detail / 产物
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
```

### 4.2 确定性五条

1. **不 sleep、不猜时序**。需要“工具落定后再改文件”时用 `ports.onToolSettled` 钩子
   （见 `test/v060-peek.test.ts` PE-3a、`test/v066-freshness.test.ts`）。
2. **不联网、不调真模型**。流用 `scripted([...chunks])`，工具用注入的 `executeTools`。
3. **临时目录 + finally 清理**。路径用 `mkdtempSync(join(tmpdir(), 'tf-...-'))`。
4. **同输入同字节**。涉及摘要/状态块时断言两次渲染相等。
5. **不依赖执行顺序**。多个用例共享文件时各自建目录；不要复用可变全局。

### 4.3 断言面

只断言**可观测面**：
- 下一请求的 `prompts`（模型实际看到什么）；
- `driver.snapshot().records`（command status/detail/fault/request）；
- `driver.attachLedger` 收到的 `plugin:tf-agent/*` 记录；
- 落盘产物、磁盘文件内容。

不要读驱动器私有字段（`#obs`、`#renderer`），也不要断言内部 Map 大小——那会让重构必挂。

### 4.4 一个用例只证明一件事

- 用例名写“条件 → 结果”，例如 `外部改文件 → peek [stale]；task-state 标 stale=1`。
- 负向断言同样重要：`[stale]` 行**不得**夹带旧正文；stale 条目**不得**带 sha。
- 回归用例要能在修复前失败、修复后通过；不要写“永远真”的断言。

### 4.5 金样与协议

- 改协议段/系统提示前，先确认这是**有意变更**；改完重生成 `test/golden/v040-protocol.txt`，
  并同步 `scripts/check-consistency.mjs` 的命令表/数字断言。
- 平台相关文案（如 Windows 的 `python` vs `python3`）不要写死为单一平台，否则 CI/本机会分叉。

### 4.6 计数与文档

新增/删除用例后必须：
1. `npm test` 取实际数；
2. 更新 `README.md` / `README.en.md` 的“单元测试”行；
3. `npm run check` 确认中英文一致。

---

## 5. 句柄 / 数据新鲜度：测试要点（v0.6.6 新增）

### 5.1 语义（先理解再写）

- 句柄 = `obs:<family>:<callId>@v<n>`，内容是不可变快照；`tf-peek` 从快照切行，
  **不回磁盘按行号重取**。所以“文件重写后行号漂”不会发生。
- `tf-read`/写族成功登记 `FileBinding{path, mtimeMs, size, sha16?}`；
- 取回前 `#staleGuard`：
  1. 先查写后 tombstone（`pathEpoch`/`globalEpoch`）——插件写过该路径就判 stale；
  2. 再 stat 比对 mtime/size；
  3. 已 stale 才补当前 sha，`[stale]` 行给出“登记 sha vs 当前 sha”。
- `task-state` 的 `files` 逐句柄过 `staleGuard`：stale 条目只给 `path/version/handle/stale=1`，
  **不再并列新 sha**。

### 5.2 必测用例（已在仓库）

| 用例 | 断言 |
| --- | --- |
| `test/kernel/obs.test.ts` 写后 tombstone | 旧句柄 stale；`keepHandle` 新句柄不 stale |
| 绑定 512 淘汰后 | `fileBindingOf` 回退登记戳；仍能判 tombstone |
| 未知路径写入 | `invalidateAllPaths` 后所有句柄 stale |
| `staleLine` | 同时含登记 sha 与当前 sha；sha 不同即 stale |
| `test/v066-freshness.test.ts` | 外部改文件 → `peek-stale`，task-state `stale=1` 且无 sha |
| 写句柄 keepHandle | `tf-write` 后再 `tf-peek` 成功、正文是落盘后内容 |

### 5.3 不要这样测

- 不要用 `sleep` 等 mtime 变化；用 `writeFileSync` 确定性改文件。
- 不要断言 `[stale]` 的完整中文句子（会因措辞调整挂）；断言关键事实：
  `[stale]`、`mtime=`、`size=`、`sha=`、`重新 tf-read`。
- 不要为了“让 stale 触发”去改 `Date.now` 或 mock `statSync`；优先用真实 tmp 文件。

---

## 6. Bench（DSH-Bench）完整工作流

### 6.1 组成

| 路径 | 用途 |
| --- | --- |
| `D:/E1/pkg/config.json` | 当前臂配置（stream + std；lean 关闭） |
| `D:/E1/pkg/overlays/stream-standard.yml` | 被测臂：modeA/标准通道/finalCheck=false/observationMaxChars=8000 |
| `D:/E1/pkg/overlays/stream-wb-max.yml` | 模型 high、wb-proxy |
| `D:/E1/pkg/overlays/common.patch.yml` | 公共条件（关 web、关会话上传） |
| `D:/E1/pkg/tasks/<task_id>/task.json` | 题面、判分器、`timeout_s` |
| `D:/E1/pkg/runs/` | 当前批次输出（每次新批次先备份） |
| `D:/E1/pkg/runs-v065-final110/` | v0.6.5 单轮 110 题（对照） |
| `D:/E1/pkg/runs-archive-std-20261210/` | 无插件 baseline（**不重跑**） |

当前路线：`llm_provider=wb`，`upstream=https://opencode.ai/zen/go`，模型
`deepseek-v4.1-flash`，`reasoning_effort=high`。这是 baseline / v0.6.5 的同路线；
**不要中途换供应商**，否则不可比。

### 6.2 命令

```bash
cd /d/E1/pkg

python bench/bench.py doctor                 # 体检：dsh、node、Python、上游、端口
python bench/bench.py setup                  # 只在 runs/_setup/profiles.json 缺失时跑
python bench/bench.py status                 # 看各臂已跑/待评分

# 冒烟 / 定向
python bench/bench.py stage1 --only <task> [<task> ...]

python bench/bench.py grade --runs runs      # 判分（作答阶段不解答案）
python bench/bench.py retry --status crash --runs runs   # 清掉崩溃记录后补跑
python bench/bench.py forget --runs runs --prefix <task> # 作废某题（重跑用；谨慎）
```

关键配置：`max_parallel=5`、`slot_shards=5`。`--only` 10 题时 5 个分片各 2 题，约 20–35 分钟。

### 6.3 批次纪律（必须遵守）

1. **开跑前备份**：`mv runs runs-vXXX-<用途>`，再 `mkdir runs`，把上一批的 `_setup` 复制回来：
   ```bash
   cd /d/E1/pkg
   mv runs runs-v066-<描述>
   mkdir runs
   cp -r runs-v066-<描述>/_setup runs/_setup
   ```
   不复制 `_setup` 会报“还没有为各臂建 profile”。
2. **不要原地重跑**：`stage1` 会跳过已完成的 `(arm, task, rep)`；要重跑必须换新 `runs` 或 `forget`。
3. **一条命令可续跑**：中断后再跑同一条命令只补缺。
4. **不要动 baseline / v0.6.5 目录**。

### 6.4 结果怎么算

单题记录 = `_map.jsonl`（rid→task）+ `usage_*.jsonl`（逐请求 token）+ `attempts_*.jsonl`
（作答）+ `results_*.jsonl`（判分）。

成本（元，峰值价）：
```
hit  = prompt_cache_hit_tokens
miss = prompt_tokens - hit
out  = completion_tokens
cost = (hit*0.04 + miss*2 + out*8) / 1e6
```

三套口径（写报告时必须说明用哪套）：
1. **会话聚合**：`python D:/E1/session_cost.py <runs>`，只取 `plugin:tf-agent/step` 的整任务聚合；
2. **逐请求记账**：代理 `usage_*.jsonl` 求和（含超时题最后一次调用）；
3. **实际发出**：含崩溃重试。

当前冒烟对照脚本：`python D:/E1/v066_smoke_report.py [runs_dir]`
（默认读 `pkg/runs`，同时对照 baseline / v0.6.5；输出逐题 pass/cost/req/mean/p95/faults/compaction/context）。

10 题冒烟集合（固定，便于纵向比较）：

```
office-ssb-41-47  office-ssb-55085  long-lb2-66ebd9895a08c7b9b35e0c7c
office-ssb-105-24 code-lcb-3779     long-needle-aggr-L-0
office-self-region-0  long-chain-14-2  office-ssb-585-41
know-ceval-high_school_physics-val-13
```

### 6.5 当前 10 题结果（2026-12-13 17:26，单轮连跑，压缩臂 120k）

数据：`D:/E1/pkg/runs-v066-r1-smoke10`（前一批 `runs-v066-guard-retest-41-47` 已备份）。

| 题 | 通过 | 本轮成本 | v0.6.5 成本 | 备注 |
| --- | --- | ---: | ---: | --- |
| office-ssb-41-47 | ✘ | 0.0288 | 0.3265 | `no output file`；两次 malformed 多行 cmd 后 reasoning-only 收尾 |
| office-ssb-55085 | ✔ | 0.2469 | 0.1377 | 引号纠正 + 2 次截断续写后恢复 |
| long-lb2-…b34099 | ✘ | 0.0573 | 0.0020 | 仍答 C（gold D）；题面 549 行相邻重复 |
| office-ssb-105-24 | ✔ | 0.0964 | 0.0678 | 101 次 `dsml-text` malformed（模型用 DSML 承载 tf-call 正文），未致命 |
| code-lcb-3779 | ✔ | 0.1752 | 0.1177 | 14 请求、out 17.9k |
| long-needle-aggr-L-0 | ✔ | 0.0588 | 0.0531 | |
| office-self-region-0 | ✔ | 0.0255 | 0.0334 | |
| long-chain-14-2 | ✔ | 0.0443 | 0.0413 | |
| office-ssb-585-41 | ✔ | 0.0347 | 0.0299 | |
| know-ceval-…-13 | ✔ | 0.0105 | 0.0059 | |
| **合计** | **8/10** | **0.7784** | **0.8153** | baseline 1.6357 |

口径：**单轮连跑**（不是复合），74 请求，hit 80.8%。与上一轮 round2 的 7/10、¥1.1820 相比，
55085 在单轮内恢复（引号纠正生效），成本低 34%；41-47 仍失败但只花 ¥0.0288（上一轮 ¥0.5970），
因为它没有再把 65k 输出烧在未闭合 DSML 上。剔除 lb2（题面缺陷）后 7/9 通过、¥0.7211，
比 v0.6.5 的 0.8133 **−11.3%**。

**41-47 复测（2026-12-13 17:26，新包）**：`runs`（`ba634dd4317d`）仍 `no output file`。
这一轮的形态与上轮不同：不再有 digest 收尾、也没有未闭合 DSML；失败点是
`<tf-bash cmd="cd . && python -c "` + 换行正文 + `"</tf-bash>` 这种**混合引号**写法被判
`bad-attribute-syntax`（1 次），随后模型只做只读探查、以 17.8k reasoning 收尾。
第 2 次 `delivery-file-reminder` **已发出**（V065-14 的守卫生效），但模型仍没有写 `output.xlsx`。
结论：**问题仍然存在**，当前主因是"多行命令塞进属性 + 模型放弃写产物"，不是 DSML、不是压缩。

### 6.6 治理臂（已开启，待长回合验证）

`stream-standard.yml` 已设 `maxInputTokens: 120000`（highWater 0.65 → 触发线 78k）。10 题冒烟
水位最高 p95 16.4k，**没有真实压缩**。验证 P0/P1 仍需要：

- 题集：现有 110 中挑 12 题 + 3–5 道 60–100 步长回合切片（现有 10 题太短）；
- 指标：`plugin:tf-agent/context` 的 `mean/p95/floor`（本轮已落 3 条：mean 5.6–9.7k、floor 0）、
  `plugin:tf-agent/compaction` 的 `event/strategy/before/after`、`peek-stale` 次数、通过率、成本；
- 出口：通过不降、成本 ≤ +3%、平均水位 −20%、地板 ≤0.5×低水位、无新增 fault 类别。

---

## 7. 已知问题与归属（下一棒从这里开始）

| 问题 | 证据 | 归属 | 建议 |
| --- | --- | --- | --- |
| `office-ssb-41-47` 空产物收尾 | 两次复测均 `no output file`；第 2 次提醒已发（V065-14）仍不写 | 模型行为 + 解析边界 | 下一刀：多行 `cmd` 属性的确定性纠正/恢复（见下条）；或明确接受为模型失败 |
| 多行命令塞进属性 | `<tf-bash cmd="cd . && python -c "` + 换行 + `"</tf-bash>` → `bad-attribute-syntax` | 解析器 | 可加一次性纠正："多行脚本先 tf-write 再 python file.py"；不要盲目把正文并回属性 |
| 未闭合 DSML 烧 65k | 41-47 round2 `completion=65,536` | 插件（已修） | `dsml-runaway-abort` 8k 止损；`test/v066-dsml-runaway.test.ts` 3 例 |
| 单引号属性 | `cmd='python -c "…"'` → 整条丢失（41-47 首跑 6 次） | 解析器（已修） | 已接受单引号值；parser.test 两例 |
| `long-lb2` C vs D | 判分详情 `got C / gold D` | 模型推理 | 不是插件问题；与 baseline 对照观察 |
| streambash 2.0 引号 | 模型写 `python -c "… wb="x" …"` → `unexpected '('` | shell 方言/提示 | 已加引号纠正；建议再做 `shellTool: bash` vs `streambash` 对照臂 |
| Windows `python3` 不存在 | exit 9009，模型连续重试 | 提示词 | 已按平台写 `python` + 进程内纠正；保留为回归用例 |
| P0-1 水位台账 | 原实现 `maxInput<=0` 提前 return，默认配置永不采样 | 指标 | 已改为纯观测、与压缩开关解耦；下轮确认 `context` 记录出现 |
| P1-6 预热 | 代码有、默认关 | 测试缺口 | 补 1 条单测，或标注 experimental |
| 治理未测 | `maxInputTokens=0` | 评测设计 | 见 §6.6 |

---

## 8. 一次完整迭代的 SOP

```
0. 读状态：git log -5 / README 结果 / CHANGELOG / roadmap / 本文 §7
1. 本地基线：npm test → npm run check → npm run build（全绿才继续）
2. 复现：用最小用例或 1 道 bench 题复现；记录 rid、请求数、成本、fault
3. 写失败测试（先红）：按 §4 的形态，断言可观测面
4. 修复：只改必要路径；保持回退点（config false / 开关）可用
5. 定向验证：node --test <受影响文件> → npm test → npm run check → npm run build
6. 定向 bench：1–3 题（优先复现题）；确认 pass/成本/无新 fault
7. 10 题冒烟：固定集合，成本/通过对照 baseline 与上一版
8. 判定：
   - 通过不降、成本 ≤ +3%、无新增 fault → 可以进入全量候选
   - 否则回到 3，不要用“跑分噪声”解释差异
9. 全量 110：只有第 8 步通过才跑；只做一轮，不替换结果
10. 文档：README 结果表 / CHANGELOG / roadmap 状态；测试数同步
11. 发布：仅在用户明确要求时；npm/GitHub/tag 走 scripts/release.mjs
```

判定门槛（v0.6.6 出口）：
- 110 题通过 ≥ 88（不低于 v0.6.5）；
- 成本增幅 ≤ 3%（长回合切片 ≤ +5%）；
- 无新增插件 fault 类别；
- 治理臂：平均水位 −20%、地板 ≤0.5×低水位、重读率不升、深度探针 ≥95%。

---

## 9. 红线与边界

1. **baseline 不重跑**。`runs-archive-std-20261210` 是唯一对照；不要“顺手重跑”。
2. **只做一轮全量**。结果不做替换/挑选；失败题按 0 分，超时/崩溃另列。
3. **不推送 `video/`**；`eval/GATE-*.md` 是本地记录，不提交。
4. **G5 豁免不写进推送文件**（设计缺陷，用户明确要求）。
5. **禁止 `find … -delete` / `rm -rf` 作用于仓库或工作区**。需要破坏性操作只在
   `mkdtemp` 临时目录、绝对路径下做（历史事故：整个 worktree 被 `find . -delete` 清空）。
6. **不打印/提交 API Key**。台账出口已脱敏；测试输出也不要贴 key。
7. **不擅自 commit/push/改版本号/发 npm**。提交与发布只在用户明确要求时执行。
8. **不削弱断言/检查来换绿**。`check-consistency` 7/7、`npm test` 0 fail 是硬线。
9. **供应商/模型/推理档位不可中途换**；要换必须重跑 baseline 并说明，否则数字不可比。
10. **测试失败先归因再修**：插件直接原因 / 模型行为 / 评测设施，三者分开记录。

---

## 10. 交接清单（第一天照着做）

- [ ] 读：`README.md#全量测试结果110-题`、`CHANGELOG.md` v0.6.6、`docs/roadmap-v0.6.6-context-governance.md`、本文。
- [ ] 跑：`npm test`（1339/1338）、`npm run check`（7/7）、`npm run build`。
- [ ] 跑一道最便宜的冒烟题验证 bench 管线：
      `python bench/bench.py stage1 --only office-self-region-0`，再 `grade --runs runs`。
- [ ] 确认路线与计价：`config.json` 的 `llm_provider/upstream/model/reasoning_effort`；成本口径注明“会话聚合/逐请求/实际发出”。
- [ ] 从 §7 选一个未闭环问题：优先 `office-ssb-41-47` 的 final+产物守卫，或 §6.6 治理臂。
- [ ] 任何新用例：按 §4 写、更新 README 计数、跑 `npm run check`。
- [ ] 任何 bench 批次：先备份 `runs`、复制 `_setup`、记录 `runs-vXXX-<描述>` 名称与结论。

---

## 11. 速查：关键文件与脚本

| 用途 | 路径 |
| --- | --- |
| 插件入口/驱动 | `src/entry/loop.ts` |
| 观测/句柄/新鲜度 | `src/kernel/obs.ts`、`src/kernel/content-identity.ts` |
| 压缩/治理 | `src/kernel/compaction.ts`、`src/kernel/compaction-governance.ts`、`src/entry/compaction-runtime.ts` |
| 任务状态 | `src/kernel/task-state.ts` |
| 口径/限制 | `src/kernel/limits.ts`、`src/kernel/modes.ts` |
| 一致性检查 | `scripts/check-consistency.mjs` |
| 门禁 | `scripts/gate.mjs`、`eval/GATE-<ver>.md` |
| 发布 | `scripts/release.mjs` |
| 回退演练 | `eval/tools/rollback-drill.mjs` |
| Bench 入口 | `D:/E1/pkg/bench/bench.py` |
| 成本脚本 | `D:/E1/session_cost.py`、`D:/E1/v066_smoke_report.py` |
| 冒烟对照 | `D:/E1/eval_smoke_compare.py` |
| v0.6.5 对照数据 | `D:/E1/pkg/runs-v065-final110`、`D:/E1/exports/v065-token-comparison.csv` |
| 全量失败 dossier | `D:/E1/exports/v065-final-fail-dossiers` |

## 12. 思考链复盘与成本归因（v0.6.6 实战样本）

> 本节来自 2026-12-13 的 10 题冒烟逐字节复盘；完整报告见 `D:/E1/V066-REASONING-REPORT.md`，
> 原始材料在 `D:/E1/exports/v066-reasoning/`（每题的 `reasoning.md` / `trace.md` / `meta.json`）。

### 12.1 先分清“压缩”与“输出”

成本异常时按这个顺序查，不要先怀疑压缩：

1. `plugin:tf-agent/compaction` 计数。**0 = 本轮没有压缩**；先看 `maxInputTokens` 是否根本没设（默认 0）。
2. 把成本拆成 input / output：
   `input = hit + miss`，`output = completion_tokens`；按 0.04 / 2 / 8 元每 Mtok 复算。
3. 再看单请求 output 的最大值。一次 65,536 就能解释整轮 50% 的成本。
4. 最后才看 prompt 体积、缓存命中率、重读率。

本轮实测：

| 指标 | v0.6.5 | v0.6.6 round2 | 变化 |
| --- | ---: | ---: | ---: |
| input tokens（10 题） | 402,960 | 408,790 | +1.4% |
| output tokens（10 题） | 81,981 | 126,708 | +54.6% |
| 成本（元） | 0.8153 | 1.1820 | +45.0% |
| compaction 事件 | — | **0** | 未运行 |

成本差 ¥0.367 中约 **97.5% 来自 output**。把 41-47 的 65,536 单请求按正常 ~6.5k 计，10 题成本
约 **0.658**，反而低于 v0.6.5。结论：本轮不是“压缩导致成本上升”，是**输出跑飞 + 模型推理波动**。

### 12.2 两个可修的插件缺口（带证据）

**A. 未闭合 DSML 没有提前止损**

- 41-47 第 1 请求 `completion=65,536`（正好 maxTokens）；台账：
  `truncated-command reason=unclosed-dsml-invoke`、`output-truncated retry=1`。
- 该步只解析出 10 个短 `streambash` 调用，65k 里绝大部分没变成可用命令。
- 建议：流中检测到 DSML invoke 打开后持续增长（如 >8k 字符仍无闭合）→ 中止本请求，
  注入“不要用原生 DSML/tool_call，改用 `<tf-bash …/>`”，再重入。
- 验收：人为构造未闭合 DSML 流，断言 8k 内中止、只记一次 `dsml-runaway-abort`、下一请求带格式纠正。

**B. modeA 的 digest 收尾没有第二次交付提醒（已修）**

- 41-47 最终文本是 `（已执行上一步命令…）` + `（本步的写入/代码内容…）--- .tf-tmp/build.py ---`；
  `output.xlsx` 未生成，判分 `no output file`。
- `delivery-file-reminder` 只在 seq 37 出现 1 次；收尾时没有再触发。
- 代码原因：`digestFinalMissingDeliverable` 要求 `finalSeen === true`，但 modeA 关闭 `tf-final`，
  流末 prose 的 `finalSeen` 恒为 false；`protocolEcho` 对它也恒为 false（这条 ACK 已移出前缀表）。
- **已修（v0.6.6 工作区）**：改为
  `digestOnlyStep = stepCommandCount === 0 && isPluginDigestProse(normalizeProse(#streamProse))`，
  `digestFinalMissingDeliverable = digestOnlyStep && !deliverableDone && taskMentionsDeliverableFile()`，
  modeA 下该形态 `deliveryReminderCap = 2`；不依赖 `finalSeen`/`protocolEcho`。
- **验收（确定性）**：`test/v065-modea-script.test.ts` 的 V065-10 已改为断言“ACK-only 收尾 +
  产物未落地”会出第 2 次 `delivery-file-reminder`，且不再重复注入 `empty-step-continue`；
  `test/v062-r9-delivery-budget.test.ts` 5/5 通过。
- **现场复测（41-47，2026-12-13）**：通过，¥0.2960、25 req、out 30,167，`output.xlsx` 落地。
  但该次只有 1 次提醒（`attempt=1`，seq 55），模型自己执行了 `build.py`——**守卫未被触发**。
  所以这次通过是模型行为方差，不是守卫的因果证明；守卫只有 V065-10 的确定性覆盖。

### 12.3 不要记到插件账上的两类

| 现象 | 证据 | 归属 |
| --- | --- | --- |
| code-lcb 思考 64.7k 字符、output 22.7k | 模型自己推导→发现错→写暴力校验；无插件标记 | 模型高推理波动 |
| long-lb2 思考 90.8k 字符、答 C（gold D） | 题面 `context.txt` 2,562 行里 **549 行相邻重复**；模型花大量步骤 dedupe | bench 数据缺陷 + 模型推理 |

`long-lb2` 的 v0.6.5 成本 ¥0.002 是 1 请求崩溃，**不能当正常基线**；成本对比时单列或清洗题面后再比。

### 12.4 复盘操作

```bash
cd /d/E1
python extract_reasoning_v066.py          # 解压全部思考链到 exports/v066-reasoning/
cat exports/v066-reasoning/round2/<task>/reasoning.md
cat exports/v066-reasoning/round2/<task>/trace.md   # 每步命令/结果
cat exports/v066-reasoning/round2/<task>/meta.json  # requests/out/reasoning_chars/faults/compactions
python v066_smoke_report.py pkg/runs-v066-round2-10 # 逐题成本与水位
```

读思考链时先搜这些词，能快速定位插件相关异常：
`[stale]`、`[unchanged]`、`tf-peek`、`sha=`、`task-state`、`truncat`、`no output`、
`empty`、`again`、`retry`、`quoting`、`python3`、`9009`、`unexpected`。
若这些词 0 命中，优先怀疑模型/数据，而不是压缩或句柄。
