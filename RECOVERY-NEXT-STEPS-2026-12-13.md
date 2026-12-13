# 工作区恢复报告 · 已修复问题 · 下一步任务（2026-12-13）

> 仓库：`D:\zcodetemp\.zcode\worktrees\3eae\dsh`
> HEAD：`8e3c180`（v0.6.5）｜分支：`feat/adapt-dsh-v0.3.0-alpha.1`
> 状态：**大量改动仍未提交**（41 个真实改动文件 + 19 个未跟踪条目 + 整套 `src/native/`）

---

## 0. 事故与恢复结论

### 0.1 事故

在复现审计项「`find` 未知谓词」时，我在仓库根执行了：

```bash
./bin/streambash.exe -c 'find . -delete'
```

这条命令在原生 `find` 中是**受支持且明确具有破坏性的操作**（不是 bug），于是整个 worktree 被清空，只剩 `bin/streambash.exe`。
事后在临时目录验证：未知谓词（`-not` / `-path`）现在会 `exit 2` 且不删除；但 `-delete` 本身仍然合法。**教训：任何 `find ... -delete` / `rm -rf` 都只能对 `mkdtemp` 临时目录执行，且必须用绝对路径。**

### 0.2 恢复过程

1. `git worktree repair` 恢复 `.git` 链接，`git checkout -f HEAD -- .` 还原 579 个跟踪文件。
2. 从 ZCode 会话数据库 `C:\Users\79416\.zcode\cli\db\db.sqlite` 的 `part` 表，按时间顺序提取两个会话的全部工具调用：
   - `sess_102858a6-…`（streambash 原生实现）
   - `sess_9b4a85c4-…`（v0.6.6 上下文治理 + 审计修复）
3. 编写回放器（`D:\zcodetemp\recovery\replay.py`），回放 **368 个写操作**：
   - 35 个 `Write`（完整文件内容）
   - 202 个 `Edit`（精确替换；2 处未命中已手工补回）
   - 153 个只作用于仓库内的 Bash 改写（python heredoc / `sed -i` / `cat >>` / `printf >>` 等）
   - 截断在事故命令之前；跳过 `npm install` / `curl` / `git commit` 等外部或非文件操作。
4. 手工补回 4 处回放缺口：
   - `CHANGELOG.md` 的 streambash v2 条目（旧锚点缺失导致 Edit 未命中）
   - `src/entry/loop.ts` 的 `[tf-history hits=N]` 头（Edit 未命中）
   - `test/v066-governance.test.ts` 的 `hugeFile` 换行（`node` heredoc 未被回放器覆盖）
   - `README.md` / `README.en.md` 的 `tf-history` 命令行

### 0.3 恢复证据

| 证据 | 结果 |
| --- | --- |
| 原生二进制重新编译 | `bin/streambash.exe` 152.0 KB，sha256 `21302b86ae8a4fb8…`，与删除前一致 |
| 原生 shell 测试 | 45/45 通过（native-shell 15 + streambash 23 + routing 7） |
| 治理内核测试 | 23/23 通过（compaction-governance 16 + history-index 7） |
| v0.6.6 集成测试 | 8/8 通过 |
| 协议/金样测试 | 51/51 通过（金样已重新生成，4860 字符 / 9358 字节） |
| 一致性检查 | `node scripts/check-consistency.mjs` → **7/7 全绿** |

---

## 1. 已修复的问题

### 1.1 streambash 原生 shell / 审计修复

| # | 问题 | 修复 | 文件 |
| --- | --- | --- | --- |
| 1 | **heredoc 注入**：管道/`--sub` 重建源码时丢失待处理 heredoc，正文可能被当命令执行 | `LexSnapshot` 增加 `Redir *pending[16]; int npending`，`lex_snapshot/lex_restore` 深拷贝 | `src/native/sb.h`、`src/native/lex.c` |
| 2 | **heredoc 正文不展开** | 新增 `sb_expand_heredoc`（`$`、反引号、`\` 特殊；引号按字面） | `src/native/expand.c` |
| 3 | **`find` 未知谓词静默成功**：`-not`/`-path`/`-o` 被忽略后 `-delete` 可能误删 | 未识别谓词 → `find: unsupported predicate '…'` + `return 2`，不执行 | `src/native/utils.c` |
| 4 | **复合命令重定向被丢弃**：`while … done < f`、`{ …; } > f`、`if … fi > f`、`for … done > f`、`case … esac > f`、`( … ) > f` | 新增 `exec_n` 包装器：对复合节点先 `apply_redirs`，再执行内部节点；补前向声明修复编译 | `src/native/exec.c` |
| 5 | **只读会话 fail-open**：策略解析抛错时仍执行 | `assertNotReadOnly` 在 policy resolve 失败时 fail-closed | `src/entry/streambash.ts` |
| 6 | **HeadTail UTF-8 截断**：头尾截断可能切出半个多字节字符 | `trimIncompleteTail` / `trimContinuationHead` 按码点边界裁剪 | `src/entry/streambash.ts` |
| 7 | **preset pwsh 谓词反转**：Windows 上仍启用 PowerShell 工具 | `disabled: !!js process.platform === 'win32'` | `preset/stream/cordis.patch.yml` |
| 8 | **管道失败阶段清理**：`apply_redirs`/spawn 失败时管道句柄关闭不统一 | 各失败分支统一关闭本阶段 `rd[i-1]` / `wr[i]`（回放后实现，待全量测试复核） | `src/native/exec.c` |
| 9 | **`set -e` 在循环内的语义** | 移除 `loop_depth == 0` 守卫（按原会话实现；待全量测试复核） | `src/native/exec.c` |

### 1.2 v0.6.6 上下文治理（roadmap 18 项，全部落地）

| ID | 事项 | 实现 |
| --- | --- | --- |
| P0-1 | 平均水位/P95/地板指标 | `summarizeContextWater`；`GovernanceState.snapshot`；每 10 个 usage 样本写 `plugin:tf-agent/context` 水位台账；`control-bar` stats 行 |
| P0-2 | 地板按 token 不按条数 | `planTokenFloor`；`keepFloor = max(segmentKeepFrom, floorMessages)`；`floorBudget = min(0.5×lowWater×maxInput, 32k)` |
| P0-3 | 大观测先退役 | `planObservationMasking` 退役路径；`#applyObservationRetirement`；默认 `retireTokens=4k`，句柄可 `tf-peek` 取回 |
| P0-4 | Stage-1 存根掩码 | 零模型 `stage1-mask`：归档 → `dropAppendHead(0)` → 重写 → rebase；低于低水位则跳过摘要 |
| P0-5 | 要求保留审计 | `auditRequirementRetention` + `pinnedRequirementsBlock`；缺失约束原样 Pin，记 `requirement-pin` |
| P0-6 | 窗口解析器 | `MODEL_CONTEXT_WINDOWS` / `inferModelWindow` / `resolveEffectiveWindow`；阈值高于窗口时收敛并落 `compaction-window-clamped` |
| P0-7 | WAL 式压缩提交 | `archiveCompactionBlocks`（JSONL + sha256 + 原子 tmp/rename + checkpoint）；`recoverArchive` / `resumeCompaction` |
| P1-1 | 尾部退役/切点选择 | `chooseCutStrategy`：比较头删全 rebase 与尾部退役，按剩余步数 × 省 token − 重写成本选择 |
| P1-2 | 净收益门槛 | `compactionNetBenefitGate`（默认 `minGainTokens=256`），负收益跳过并记账 |
| P1-3 | `tf-history` BM25F 回查 | `buildHistoryIndex` / `searchHistory` / `readHistoryLines`；`queries[]`、`chronological`、`handle` + `[L#]` 行号读 |
| P1-4 | 重读率指标 | `RereadTracker`；`tf-peek` 命中记重读；进 stats |
| P1-5 | 压缩决策记账 | `CompactionLedger`；`saved / rewrite / floor / strategy / archivePath / checkpoint` 进台账与 stats |
| P1-6 | JIT 预热（默认关） | ≥90% 水位时生成候选摘要，复用 `#prewarmKey`，每周期最多 1 次 |
| P2-1 | 语义检查点 | 严格 JSON（facts/decisions/invariants/failed_attempts/open_items）；`%3` 节流；与台账双向交叉校验；幻觉拒绝并回落 |
| P2-2 | 两层摘要 | `[tf-stream:semantic]` + `[tf-stream:activity]`；仅语义层可调模型 |
| P2-3 | 断点续压 | checkpoint encode/decode/advance/paginate + `resumeCompaction`；中断可续 |
| P2-4 | 思考隔离 | `stripReasoning`，摘要器不接收 reasoning 原句 |
| P2-5 | 单压缩所有者检测 | `detectCompactionOwner`；宿主 basic 接管时拒绝压缩并落 `compaction-owner-conflict` |

配套工具面：`tf-history` 命令（parser / tool-flow / tool-surface / protocol / control-bar / README 25 行 / PROTOCOL v1.7.0 / ADR-004）。

### 1.3 文档 / 协议 / 测试

- `PROTOCOL-v1.md`：新增 `tf-history` 行，命令数 25，版本 v1.7.0。
- `README.md` / `README.en.md`：命令表 25 条，含 `tf-history`。
- `test/golden/v040-protocol.txt`：重新生成（4860 字符）。
- 新增测试：`test/kernel/compaction-governance.test.ts`（16）、`test/kernel/history-index.test.ts`（7）、`test/v066-governance.test.ts`（8）、`test/native-shell.test.ts`、`test/streambash.test.ts`、`test/streambash-routing.test.ts`。
- `scripts/check-consistency.mjs`：命令上限 24→25。
- `docs/adr-004-tf-history-command.md`、`docs/streambash.md`。

---

## 2. 当前验证状态

| 检查项 | 状态 |
| --- | --- |
| `node scripts/build-streambash.mjs` | ✅ 通过，152.0 KB，sha256 `21302b86…` |
| `node --test test/native-shell.test.ts test/streambash.test.ts test/streambash-routing.test.ts` | ✅ 45/45 |
| `node --test test/kernel/compaction-governance.test.ts test/kernel/history-index.test.ts` | ✅ 23/23 |
| `node --test test/v066-governance.test.ts` | ✅ 8/8 |
| `node --test test/v040-surface.test.ts test/v041-protocol.test.ts test/v076-protocol-flow.test.ts` | ✅ 51/51 |
| `node scripts/check-consistency.mjs` | ✅ 7/7 |
| **`npm test` 全量** | ⏳ **恢复后尚未完整跑完（上次被中断）** |
| **`npm run build` 同步 dist** | ⏳ **未执行；`dist/` 可能落后于最终源码** |
| **行尾归一** | ⏳ 577 个跟踪文件因 LF 归一化显示为 `M`（`git diff` 会话内已归一，真实内容无 diff）；需恢复 CRLF（`test/golden/*.txt` 保持 LF） |
| 三份审计报告落盘 | ⏳ 仍在子代理会话输出中，未汇总到 `docs/` |
| 未提交改动 | ⚠️ 41 个真实改动 + 19 个未跟踪条目，全部未 commit |

回放前（事故前）的全量基线：**1305 用例 / 1304 通过 / 1 跳过**。恢复后需以实际 `npm test` 结果为准，并同步 README/CHANGELOG 数字。

---

## 3. 下一步任务（按优先级）

### P0 —— 必须完成，恢复可交付状态

1. **跑全量测试并修失败**
   ```bash
   cd D:/zcodetemp/.zcode/worktrees/3eae/dsh
   npm test 2>&1 | tail -60
   ```
   - 重点看：`v066-governance`、`v083/v088/v089/v090/v091/v092`（压缩预算）、`v041` 金样、`v076` 流金样。
   - 确认实际用例数；同步 README.md / README.en.md 的「用例 / 通过」。
2. **同步 dist 并跑一致性**
   ```bash
   npm run build
   node scripts/check-consistency.mjs
   ```
   - `dist/entry/streambash.js`、`dist/streambash/streambash.exe` 必须是最终源码产物。
3. **恢复行尾，清理 phantom `M`**
   - 对所有 tracked 文本恢复 CRLF；**排除** `test/golden/*.txt`（`.gitattributes` 要求 `eol=lf`）与二进制（`*.png/*.jpg/*.ico/*.zstd`）。
   - 目标：`git status --short` 只显示真实改动，不再有 577 个行尾噪音。
4. **补审计回归测试**
   - heredoc 注入：`v=$(cat <<EOF … EOF)`、函数/循环内 heredoc、管道 heredoc，断言正文不泄漏为命令。
   - `find` 未知谓词：在 `mkdtemp` 临时目录执行 `find . -not -name keep -delete`，断言 `exit 2` 且文件仍在；**不要**在仓库内跑 `-delete`。
   - 复合重定向：`while read … done < f`、`{ …; } > f`、`if … fi > f`、`for … done > f`、`case … > f`、`( … ) > f`。
   - UTF-8：HeadTail 在 2/3/4 字节字符边界截断，断言输出是合法 UTF-8。
   - 只读 fail-closed：policy resolve 抛错时拒绝执行。
5. **汇总三份审计报告**
   - 从三个只读子代理会话输出整理为 `docs/streambash-audit-2026-12-13.md`：兼容性、bash 语法完整性、注入/重定向/工具选项、预设/文档不一致。
   - 每项标注：已修 / 待修 / 不修（理由）。

### P1 —— 审计剩余项（按收益排序）

6. `.cmd` 参数注入：`cmd /c` 拼接的 argv 转义或拒绝策略。
7. 管道 127 竞态：失败阶段与后续阶段的状态传播，补测试。
8. coreutils 选项覆盖：`grep -r/-l/-i`、`sed -i`、`sort -n/-r/-k`、`find -maxdepth/-type/-name` 组合、`rm -r/-f`、`cp -r`、`mv`、`xargs`、`uniq -d`。
9. 命令替换状态：`$(exit 4); echo $?` 的语义与 bash 对齐。
10. `--no-fallback` 传播：子 shell / 管道阶段 / 函数体内不得悄悄回退 Git Bash。
11. `/tmp` 映射：原生模式与 Git Bash 回退的临时目录口径一致（文档 + 测试）。
12. `fd>2` 重定向（`3>file`、`2>&3`）与数组解析回退（`a=(x y)`）。
13. 文档准确性：核对 README/docs 中「零额外进程」「无登录壳」「冷启动与 cmd 同级」等表述与实测一致，避免夸大。

### P2 —— 质量与收尾

14. 性能 bench 复跑：`npm run bench:streambash`（cmd / 原生 / Git Bash / pwsh 冷启动 + 热路径）。
15. CHANGELOG 补 v0.6.6 治理条目（若尚未记录）；注明 P0–P2 与 tf-history。
16. 建立 roadmap 验收映射表：每项 → 代码位置 → 测试用例 → 实测数据（P0-3 地板下降 ≥30%、P1-3 命中率 ≥80% 等）。
17. 提交策略：确认后在新分支提交（当前全部改动未提交；不要 `git clean` / `checkout -f`）。

---

## 4. 操作约束（给下一个代理）

- **禁止**在仓库/worktree 内执行 `find … -delete`、`rm -rf`、`git clean`、`git checkout -f`。
- 删除类测试只在 `mkdtempSync(join(tmpdir(), …))` 创建的临时目录内，用绝对路径，测试后 `rmSync` 清理。
- 不要为了让测试变绿而修改断言；先定位实现差异。
- 每次修改后至少运行相关测试 + `node scripts/check-consistency.mjs`。
- 原生二进制重建只走 `node scripts/build-streambash.mjs`；不要手工 gcc 到 `bin/`。
- 回放器 `D:\zcodetemp\recovery\replay.py` 仅用于本次恢复，**不要**再对其它 worktree 执行。
- 所有改动以 `D:\zcodetemp\.zcode\worktrees\3eae\dsh` 为准；主工作区 `dsh-main-market` 是另一个 worktree，不要混用。

---

## 5. 可直接复制的 Prompt

```text
你在 Windows 上继续 DSH 单流插件 v0.6.6 的收尾工作。

仓库：D:\zcodetemp\.zcode\worktrees\3eae\dsh
HEAD：8e3c180（v0.6.5），分支 feat/adapt-dsh-v0.3.0-alpha.1
重要：大量改动未提交；该 worktree 曾被误删并按 ZCode 会话记录回放恢复，不要执行 git clean / checkout -f。

当前已验证：
- 原生 streambash 重新编译成功（bin/streambash.exe 152 KB，sha256 21302b86ae8a4fb8…）
- native-shell + streambash + routing：45/45
- compaction-governance + history-index：23/23
- v066-governance：8/8
- v040/v041/v076 协议：51/51
- check-consistency：7/7

尚未完成：
- npm test 全量（恢复后未跑完；事故前基线 1305/1304 通过、1 跳过）
- npm run build 同步 dist
- 行尾归一（577 个 tracked 文件因 LF 显示 M；golden 需保持 LF）
- 三份审计报告落盘
- 审计剩余项（.cmd 注入、管道 127 竞态、coreutils 选项、命令替换状态、--no-fallback 传播、/tmp 映射、fd>2 重定向、数组回退）

任务（按顺序）：
1) 运行 npm test，修复所有失败；确认真实用例数并同步 README.md / README.en.md。
2) npm run build，node scripts/check-consistency.mjs，确保 dist 与一致性全绿。
3) 对 tracked 文本恢复 CRLF（排除 test/golden/*.txt 与二进制），让 git status 只显示真实改动。
4) 补回归测试：heredoc 注入（命令替换/函数/循环/管道）、find 未知谓词（临时目录，断言 exit 2 且文件保留）、复合命令重定向、HeadTail UTF-8 边界、只读 fail-closed。
5) 把三份只读审计报告汇总到 docs/streambash-audit-2026-12-13.md，按 P1 优先级修剩余项。
6) 给出最终验证报告：测试数、失败项、dist 状态、git status 摘要、仍未修项及理由。

约束：
- 禁止在仓库内运行 find ... -delete / rm -rf；删除测试只在 mkdtemp 临时目录用绝对路径。
- 不要改断言掩盖实现缺陷；每次改动后跑相关测试与 check-consistency。
- 不要提交 commit/push，除非我明确要求。
```

---

## 6. 关键文件索引

| 领域 | 文件 |
| --- | --- |
| 原生 shell | `src/native/{sb.h,lex.c,parse.c,expand.c,exec.c,builtins.c,utils.c,win.c,main.c,regex.c}`、`bin/streambash.exe` |
| 工具层 | `src/entry/streambash.ts`、`scripts/build-streambash.mjs`、`docs/streambash.md` |
| 治理内核 | `src/kernel/compaction-governance.ts`、`src/kernel/history-index.ts` |
| 治理运行时 | `src/entry/compaction-runtime.ts` |
| 循环集成 | `src/entry/loop.ts`（`#maybeCompactForInputBudget`、tf-history 处理器、governance 状态） |
| 工具面/协议 | `src/kernel/parser.ts`、`tool-flow.ts`、`protocol.ts`、`control-bar.ts`、`src/entry/tool-surface.ts` |
| 测试 | `test/native-shell.test.ts`、`test/streambash*.test.ts`、`test/kernel/compaction-governance.test.ts`、`test/kernel/history-index.test.ts`、`test/v066-governance.test.ts` |
| 文档 | `README.md`、`README.en.md`、`PROTOCOL-v1.md`、`CHANGELOG.md`、`docs/adr-004-tf-history-command.md` |
| 恢复工具 | `D:\zcodetemp\recovery\{replay.py,replay.log,toolcalls.json,mutations.txt}`（仅本次使用） |
