# 0.5.1 出厂前复核（CI 红 + 隐含 bug）

- 日期：2026-12-01
- 范围：`a5a349aa22`（0.5.0，上一条 CI 绿）→ `c1b78b0`（0.5.1 发布提交）之间的 27 个文件、
  999 行改动；重点 `src/entry/loop.ts`（缓存压缩 / 收场口径 / 交付门槛）、`src/kernel/final.ts`、
  `src/kernel/protocol.ts`、新增 `test/v051-progress.test.ts`。
- 方法：逐块读 diff + 双平台对照跑（win32 与 `process.platform` 伪装为 `linux`）+ 缺陷副本重现
  （把可疑实现单独还原到临时副本里跑，确认断言能红）+ 真 CI 复核。

## 结论

1. CI 红是**测试侧写死 Windows 工具名**，不是产品缺陷（详见 FP2）。修复后 GitHub CI 在
   `d3fee25` 上 **success**（ubuntu-latest / Node 24）。
2. 复核中查出**一个产品缺陷**（FP1，压缩低水位代价函数漏算保留块），已修并加回归断言；
   旧实现在该剧本下压缩后请求从 18854 字符**涨到 26712 字符**。
3. 其余 5 项为设计取舍/文案口径，记录在案，未改动行为。

## 已修

| 编号 | 位置 | 现象 | 修复 |
|---|---|---|---|
| FP1 | `src/entry/loop.ts` `#compact`（低水位选块） | 代价函数用「全部可压缩块已丢」的底座加摘要行判定，漏算 `d+1..droppable` 仍留在上下文里的块 → 几乎任一 `d` 都通过，`dropCount` 恒为 1：只丢一块、体积不动，下一步立刻再触顶（低水位想消除的抖动，反而更糟） | 按「底座 + 保留块 + 摘要行」真实投影线性扫描，取第一个 ≤ `targetTokens` 的前缀；摘要行不足以覆盖更多块时退回「全丢」保守选择。C1 新增断言：压缩后首个请求 < 压缩前 0.75 倍 |
| FP2 | `src/entry/loop.ts` + 3 个测试 | Ubuntu 上 `tf-bash` 映射成 `bash`，而 `v050-compact` E2 断言回灌正文含 `pwsh:ok`、`v060-security` 的 mock 工具面只声明 `pwsh` → Linux 两例红、Windows 全绿（缺陷被平台掩盖） | 抽出 `HOST_SHELL_TOOL` 单一来源，映射与三处测试共用；保留平台判定（宿主本就是 `tool-pwsh`/`tool-bash` 平台二选一，见 `docs/disabled-lines-audit.md`） |
| FP3 | `src/entry/loop.ts` 三处字段声明 | `requireFinal` 与 `requireDeliveryFileMutation` 被挤在同一行 | 恢复分行 + 各自 JSDoc |

## 记录在案（未改行为）

| 编号 | 位置 | 风险 | 说明 |
|---|---|---|---|
| FP4 | `src/kernel/final.ts` `PLACEHOLDER_SUMMARY_RE` | 低-中 | 新增 `pending/probe/wip/scratch/sample/dummy` + `\d*` 后缀，整串匹配。`pending2` 这类确为占位，但 `sample` 在少数任务里可能是真实短答案；一旦误判，模型被迫重发 final。与该文件"故意不含 done/null/none"的自身原则需一并权衡 |
| FP5 | `#isProductiveOk` 的自写回验排除 | 中 | `#writtenPaths` 是**任务级**集合（从不清理），读本会话早前写过的文件一律不计进展；长会话里"读回来核对"这类真实推进会被判零产出，可能提前触发 premature-final / nudge 耗尽 |
| FP6 | `#isMutationOk` + 拒绝文案 | 低 | 门槛只数"有没有成功写"，不校验写的是不是任务要求的路径（README 的措辞与实现一致，仅注入文案里带"落到要求的文件路径"的引导语）；存在"写个无关文件也算交付"的绕过面 |
| FP7 | `DECLARATIVE_COMMANDS` | 低 | `tf-peek` 一律不计产出；对"取回本回合从未看过的新句柄"这一真实信息增量也计 0，口径偏严 |
| FP8 | `src/kernel/protocol.ts` | 低 | 删掉了「Windows 宿主 shell 是 PowerShell、python3 通常不存在」一行。协议从此不告知 shell 方言，Windows 宿主上模型仍可能发 POSIX 命令；建议改成平台中性措辞而不是整行删除 |
| FP9 | `obs.classifyTool` 与产出计数 | 低 | 执行失败（`execution-failure`）仍返回 `info_gain: 'full'`，命令记录 `status: 'ok'` 时会被算作"推进"；与"零增量即收场"的口径不完全一致 |

## 验证矩阵（本轮实测）

| 运行 | 用例 | 结果 |
|---|---|---|
| win32 / Node 22 | 637 | 636 pass / 0 fail / 1 skip |
| `process.platform='linux'` / Node 22 | 637 | 636 pass / 0 fail / 1 skip |
| `process.platform='linux'` / Node 24（改动用例三文件） | 53 | 53 pass |
| `npm run build` | — | 38 文件；二次构建 0 差异（幂等） |
| `npm run check` | 7 项 | 7/7 |
| `npm run gate -- --offline` | G1–G3 | 3/3（G4–G6 按设计不判定） |
| GitHub CI（`d3fee25`，ubuntu + Node 24） | — | **success** |

## 未决

- npm 上 `0.5.1` 已发布且已 deprecate；npm 版本不可覆盖，`latest` 已回退到 `0.5.0`。
  硬撤（unpublish）被 2FA 拦截，且撤销后该版本号永久不可复用——需要时按新版本号发。
- GitHub 侧 `V0.5.1` tag 已删除，未重建；release 从未创建。
