# eval/GATE-0.6.0.md —— 0.6.0 发布门禁记录

> **发布阻断**：G4/G5/G6 与真机复测清单尚未回填。`scripts/release.mjs` 现在会在正式发布
> （非 dry-run）前强制 `npm run check` + 非离线 `npm run gate`；未完成本文件前发布必然中止。
> 离线项（G1–G3）已通过，可继续做发布前准备，但不能 tag / npm publish。

> 生成：scripts/gate.mjs（自动项每次重判；真机项保留既有勾选，不覆盖人工记录）

## 自动项

- [x] G1 装配一致性（7 项全绿） — [check] 7/7 全绿：entry 集 / inject / 装载顺序 / README 数字与命令表 / 命令表上限 / 矩阵一致 / NOTICE 一致。
- [x] G2 C2 单 loop 权威（agent-loop 停用 + E_DOUBLE_LOOP 具名） — agent-loop 停用行=true，loop entry 最后装载=true，具名诊断=true（单测 test/activation.test.ts）
- [x] G3 C8 卸载原子（停用只在 bundle 层；profile patch 无接管行） — profiles/stream/cordis.patch.yml 无 agent-loop 行=true（真机装卸回归：scripts/install-cycle.mjs，待人工复测）
- [ ] G4 C9 tag = package — 当前 HEAD 无精确 tag（发布提交时打 v0.6.0；工作区数字以 package.json 为准）
- [ ] G5 C1 对照数据（0.4.x 两口径 + 四臂 H1/H2） — 未指定 --stamp（发布必须显式指定本次批次目录，缺省不取历史批次）；两口径可复算：四分量=28.9%、严格二分量=134.9%；四臂真机产物缺失（需 eval/runs/four-arm-<stamp>.json，schema=four-arm-real/*，verdict.h1/h2 均已判定）
- [ ] G6 回退演练（九项开关 + 安装循环） — 九项开关未取证：无 rollback-*.json（先跑 node eval/tools/rollback-drill.mjs）；真机项未勾选 5/5：安装-回退循环、R3 评测矩阵、四臂 benchmark、M2 T3 三格、K6 真机五场景

## 回退开关逐项（§12.4，九项；产物 eval/runs/rollback-<stamp>.json）

- [ ] channel: 'standard' — 未取证（rollback-<stamp>.json；待演练）
- [ ] tier: 'standard' — 未取证（rollback-<stamp>.json；待演练）
- [ ] effectElision: false — 未取证（rollback-<stamp>.json；待演练）
- [ ] surfaceCompaction: false — 未取证（rollback-<stamp>.json；待演练）
- [ ] spanLedger: false — 未取证（rollback-<stamp>.json；待演练）
- [ ] peekIndex: false — 未取证（rollback-<stamp>.json；待演练）
- [ ] prefixPolicy: 'fail' — 未取证（rollback-<stamp>.json；待演练）
- [ ] surfacePolicy: 'profile' — 未取证（rollback-<stamp>.json；待演练）
- [ ] maxSteps / maxInputTokens 取消 — 未取证（rollback-<stamp>.json；待演练）

## 真机复测清单（发布前必须回填）

- [ ] 安装-回退循环 — scripts/install-cycle.mjs 10 轮 + 回退 0.4.0 产物验证宿主恢复（真机）
- [ ] R3 评测矩阵 — 10 任务 + 哨兵两臂重跑（eval/tools/runner.cjs --stamp <新>），数字可复算
- [ ] 四臂 benchmark — L0–L3 真机，产物写入 eval/runs/four-arm-<stamp>.json（判定见 G5）
- [ ] M2 T3 三格 — B / A-1a / A-1b 同批首请求对照（eval/tools/t3-cells.cjs）
- [ ] K6 真机五场景 — 成功/失败/取消/拒绝/partial（eval/tools/manual-code-scenarios.md）
