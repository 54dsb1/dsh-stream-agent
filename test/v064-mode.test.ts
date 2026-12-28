// test/v064-mode.test.ts —— 0.6.4 三模式与压缩水位
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type {
  DriverPorts, StreamChunkLike, StreamDriverConfig, StreamRequestOptions,
  ToolBatchInputLike, ToolBatchResultLike,
} from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;
const text = (t: string): Chunk => ({ type: 'text-delta', index: 0, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;

function harness(config: Partial<StreamDriverConfig>) {
  const root = mkdtempSync(join(tmpdir(), 'tf-v064-'));
  const requests: StreamRequestOptions[] = [];
  const calls: string[] = [];
  let n = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      requests.push(options);
      const chunks = n++ === 0
        ? [text('<tf-write path="out.txt" id="w1">done</tf-write>\n'), stop()]
        : [text('<tf-final id="f1" summary="done"/>\n'), stop()];
      return normalizeStreamShim((async function* () { for (const c of chunks) yield c; })());
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
        calls.push(c.name);
        return { callId: c.id, result: { content: [{ type: 'text', text: 'ok' }], isError: false } };
      }),
    }),
    events: {
      turnStart: () => {}, stepStart: () => {},
      assistantMessage: () => ({ eventType: 'assistant/message' as const }),
      stepEnd: () => {}, turnEnd: () => {}, toolLog: () => undefined,
      finalAnswer: () => undefined,
      advertiseToolCalls: () => undefined,
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock', model: 'mock-064', projectDir: root,
    stallReentries: 0, maxReentries: 40, ...config,
  });
  driver.setIdentity('s-064', 't');
  driver.setAgent({ session: { id: 's-064', header: { id: 's-064' }, append() { return { seq: 1 }; } }, id: 'a' });
  return { driver, requests, root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function requestText(options: StreamRequestOptions): string {
  return options.messages.map((m) => {
    const c = m.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map((b) => (typeof b === 'object' && b !== null && 'text' in b ? String((b as { text?: unknown }).text ?? '') : '')).join('\n');
    return '';
  }).join('\n');
}

test('V064-1 mode=a：精简协议，命令后正常回灌', async () => {
  const h = harness({ mode: 'a' });
  try {
    h.driver.pushUserTask('write out.txt');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const first = requestText(h.requests[0]!);
    assert.ok(!first.includes('计划与验收'), 'A 模式协议不应出现 plan 段');
    assert.ok(first.includes('可选结束标记'));
    assert.equal(h.requests.length, 2);
    const faults = h.driver.snapshot().records.filter((r) => r.kind === 'fault');
    assert.equal(faults.filter((r) => r.fault === 'write-receipt-reentry').length, 0);
  } finally { h.cleanup(); }
});

test('V064-2 mode=b：保留 tf-final 与复核行为', async () => {
  const h = harness({ mode: 'b' });
  try {
    h.driver.pushUserTask('write out.txt');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const first = requestText(h.requests[0]!);
    assert.ok(first.includes('tf-final'), 'B 模式协议应保留 tf-final');
    assert.ok(h.requests.length >= 2, 'B 模式纯写步应续接');
  } finally { h.cleanup(); }
});

test('V064-3 压缩水位标量/百分比生效', () => {
  const h = harness({ mode: 'a', limits: { compactionHighPercent: 60, compactionLowPercent: 20 } });
  try {
    const p = h.driver.runtimeStatus();
    assert.equal(p.compaction.highWater, 0.6);
    assert.equal(p.compaction.lowWater, 0.2);
  } finally { h.cleanup(); }
});

test('百万输入窗口保持不变，默认模式、显式 feedback 和 fixed 使用相同的默认高水位', () => {
  for (const config of [{ mode: 'a' }, { mode: 'b' }, { mode: 'c' }, { compactionMode: 'feedback' },
    { compactionMode: 'fixed' }, {}] as const) {
    const h = harness(config);
    try {
      assert.equal(h.driver.effectiveLimits().maxInputTokens, 1_000_000);
      const status = h.driver.runtimeStatus();
      assert.equal(status.compaction.highWater, 0.45);
      // Dynamic targets cannot exceed half the effective high watermark.
      assert.equal(status.compaction.lowWater, 'mode' in config && config.mode === 'b' ? 0.225 : 0.2);
      assert.equal(status.governance.window.highWaterTokens, 450_000);
    } finally { h.cleanup(); }
  }
});

test('面板更新及清空压缩百分比后当前会话立即同步，装配标量仍优先', () => {
  const h = harness({ mode: 'a' });
  const explicit = harness({ compactionMode: 'feedback', compactionHighWater: 0.42 });
  try {
    for (const driver of [h.driver, explicit.driver]) {
      driver.setLimits({ compactionHighPercent: 35, compactionLowPercent: 15 });
      const p = driver.runtimeStatus();
      assert.equal(p.compaction.mode, driver === h.driver ? 'fixed' : 'feedback');
      assert.equal(p.compaction.lowWater, 0.15);
      assert.equal(p.governance.window.highWaterTokens, driver === h.driver ? 350_000 : 420_000);
    }
    h.driver.setLimits({}, { replace: true });
    const restored = h.driver.runtimeStatus();
    assert.equal(restored.compaction.mode, 'feedback');
    assert.equal(restored.governance.window.highWaterTokens, 450_000);
  } finally { h.cleanup(); explicit.cleanup(); }
});
