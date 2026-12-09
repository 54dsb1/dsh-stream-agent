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

test('V064-1 mode=a：首请求不带 tf-final/plan 段，纯写步不续接', async () => {
  const h = harness({ mode: 'a' });
  try {
    h.driver.pushUserTask('write out.txt');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const first = requestText(h.requests[0]!);
    assert.ok(!first.includes('计划与验收'), 'A 模式协议不应出现 plan 段');
    assert.ok(!first.includes('tf-final 的 summary 必须'), 'A 模式协议不应出现 finalSummary 段');
    assert.equal(h.requests.length, 1, `A 模式纯写步不得续接（实际 ${h.requests.length} 请求）`);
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
