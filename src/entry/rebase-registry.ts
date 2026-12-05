// entry/rebase-registry.ts —— 计划性换基的跨 sidecar 通知（0.6.0）
//
// 背景：context-render sidecar 对 `messages[0]` 做 O6 fail-closed 断言。驱动器的**计划性**
// 换基（压缩 / 段边界 / 通道切换 / 前缀失败自动续跑）会合法改写 system 前缀——这不是
// 外部漂移。sidecar 无法从 wire 层区分两者，因此在同一进程内用一个极小的登记表传递
// "本会话下一次首条变化是计划内" 的事实；sidecar 消费后重置基线，仍对真实漂移 fail-closed。
//
// 内核零依赖纪律不适用于本文件（entry 层，进程内单例，无 IO）。

const pending = new Set<string>();

/** 驱动器在每次计划性换基**改完渲染器**后调用（同一请求周期内 sidecar 会消费）。 */
export function markPlannedRebase(sessionId: string | undefined): void {
  if (sessionId === undefined || sessionId === '') return;
  pending.add(sessionId);
}

/** sidecar 在断言前调用：返回 true = 本次首条变化是计划内换基（应重置基线而非拒发）。 */
export function consumePlannedRebase(sessionId: string | undefined): boolean {
  if (sessionId === undefined || sessionId === '') return false;
  return pending.delete(sessionId);
}
