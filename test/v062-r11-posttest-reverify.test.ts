// test/v062-r11-posttest-reverify.test.ts —— 0.6.2 第十一轮：跑过测试之后又改文件，却没重跑测试
//
// 真机形态（benchmark round3）：
//   code-poly-javascript-tournament：自测打印 FAIL（空输入）→ 第 8 步重写 tournament.js +
//     test_tmp.mjs → turn_end completed，测试再没跑过；判分 0/12。
//   code-poly-python-grade-school：_t.py AssertionError → 又两个 write 步骤 → completed。
//   code-poly-python-rest-api：跑过 test_tmp.py → 重写 test_tmp.py → completed。
//   code-lcb-abc396_f：跑过一次 check → 最后一步写 solution → completed。
// 第八轮的 script-run-nudge / test-run-nudge 只覆盖"写了/读了但从没跑过"，不覆盖
// "跑过测试 → 之后又改脏 → 直接收尾"。
//
// 本文件钉住修复后的不变量：
//   1. 跑测试 → 再写文件 → 零命令收尾步：注入一条 post-test-mutation-nudge 并续跑。
//   2. 本回合没有任何测试命令 → 不回执（原有行为不变）。
//   3. 测试命令在最后一次写入之后执行 → 不回执（当前状态已被测试覆盖）。
//   4. 每回合最多 2 次回执；第 3 次收尾步放行 completed（不无限循环）。
//   5. 同一请求里"先跑测试、再改文件"也算测试后改脏（按派发序取水位）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type {
  DriverPorts,
  StreamChunkLike,
  StreamDriverConfig,
  StreamRequestOptions,
  ToolBatchInputLike,
  ToolBatchResultLike,
} from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;
const text = (t: string): Chunk => ({ type: 'text-delta', index: 0, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;

function harness(opts: {
  chunks: (call: number) => Chunk[];
  config?: Partial<StreamDriverConfig>;
}) {
  const root = mkdtempSync(join(tmpdir(), 'tf-r11-'));
  const requests: StreamRequestOptions[] = [];
  const finalAnswers: string[] = [];
  const dispatched: string[] = [];
  const ledger: { type: string; data: unknown }[] = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      requests.push(options);
      const list = opts.chunks(call++);
      return normalizeStreamShim((async function* () { for (const c of list) yield c; })());
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => {
      for (const c of input.calls) dispatched.push(c.name);
      return {
        results: input.calls.map((c) => ({
          callId: c.id,
          result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false },
        })),
      };
    },
    events: {
      turnStart: () => {}, stepStart: () => {},
      assistantMessage: () => ({ eventType: 'assistant/message' as const }),
      stepEnd: () => {}, turnEnd: () => {}, toolLog: () => undefined,
      finalAnswer: (_turn, _step, answer) => { finalAnswers.push(answer); },
      advertiseToolCalls: () => undefined,
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock',
    model: 'mock-r11',
    projectDir: root,
    finalCheck: false,
    writeReceiptReentry: true,
    taskState: false,
    stallReentries: 0,
    maxReentries: 40,
    ...opts.config,
  });
  driver.setIdentity('s-r11', 't');
  driver.setAgent({ session: { id: 's-r11', header: { id: 's-r11' }, append() { return { seq: 1 }; } }, id: 'a' });
  driver.attachLedger({ record: (type, data) => { ledger.push({ type, data }); } });
  return {
    driver, requests, finalAnswers, root, dispatched, ledger,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function requestText(options: StreamRequestOptions): string {
  return options.messages.map((m) => {
    const c = m.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      return c.map((b) => (typeof b === 'object' && b !== null && 'text' in b ? String((b as { text?: unknown }).text ?? '') : '')).join('\n');
    }
    return '';
  }).join('\n');
}

function faults(h: ReturnType<typeof harness>, name: string) {
  return h.driver.snapshot().records.filter((r) => r.kind === 'fault' && r.fault === name);
}

// ---------------------------------------------------------------- 7. 空正文覆盖守卫（第十一轮 B）

test('R11-9 空正文覆盖已有非空文件 → 拒绝派发、文件不变、台账留痕', async () => {
  const h = harness({
    chunks: (n) => (n === 0 ? [text('<tf-write path="config.json" id="w1">\n</tf-write>\n'), stop()] : [stop()]),
  });
  try {
    const target = join(h.root, 'config.json');
    const original = '{"a":1,"b":[1,2,3]}\n';
    writeFileSync(target, original);
    h.driver.pushUserTask('Rewrite config.json with the cleaned JSON.');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const failed = h.driver.snapshot().records.filter(
      (r) => r.kind === 'command' && r.name === 'tf-write' && r.status === 'failed',
    );
    assert.equal(failed.length, 1, '空正文覆盖必须落一条 failed command');
    assert.ok(String(failed[0]!.detail ?? '').startsWith('empty-overwrite-rejected:'), '失败事由必须点名空正文覆盖');
    assert.ok(String(failed[0]!.detail ?? '').includes('截断'), '失败事由必须提示参数被截断');
    assert.ok(!h.dispatched.includes('write'), '被守卫拦下的写不得派发到宿主');
    assert.equal(readFileSync(target, 'utf8'), original, '目标文件必须原样保留');
    assert.equal(faults(h, 'empty-overwrite-guard').length, 1, '必须记一条 empty-overwrite-guard');
    assert.ok(
      h.ledger.some((e) => e.type === 'plugin:tf-agent/command'
        && typeof e.data === 'object' && e.data !== null
        && (e.data as { kind?: string }).kind === 'empty-overwrite'),
      '台账必须留下空正文覆盖记录',
    );
  } finally {
    h.cleanup();
  }
});

test('R11-10 空正文写缺失文件 → 允许（新建空文件）', async () => {
  const h = harness({
    chunks: (n) => (n === 0 ? [text('<tf-write path="fresh.json" id="w1"></tf-write>\n'), stop()] : [stop()]),
  });
  try {
    h.driver.pushUserTask('Rewrite config.json with the cleaned JSON.');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(h.dispatched.includes('write'), '目标缺失时新建空文件必须照常派发');
    assert.equal(faults(h, 'empty-overwrite-guard').length, 0, '新建空文件不得触发守卫');
    assert.equal(
      h.driver.snapshot().records.filter((r) => r.kind === 'command' && r.name === 'tf-write' && r.status === 'failed').length,
      0,
      '新建空文件不得落 failed',
    );
  } finally {
    h.cleanup();
  }
});

test('R11-11 非空正文覆盖已有文件 → 允许', async () => {
  const h = harness({
    chunks: (n) => (n === 0 ? [text('<tf-write path="config.json" id="w1">{"a":2}</tf-write>\n'), stop()] : [stop()]),
  });
  try {
    const target = join(h.root, 'config.json');
    writeFileSync(target, '{"a":1}\n');
    h.driver.pushUserTask('Rewrite config.json with the cleaned JSON.');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(h.dispatched.includes('write'), '非空正文必须照常派发');
    assert.equal(faults(h, 'empty-overwrite-guard').length, 0, '非空正文不得触发守卫');
    const ok = h.driver.snapshot().records.filter((r) => r.kind === 'command' && r.name === 'tf-write' && r.status === 'ok');
    assert.equal(ok.length, 1, '正常写入必须成功落定');
  } finally {
    h.cleanup();
  }
});
