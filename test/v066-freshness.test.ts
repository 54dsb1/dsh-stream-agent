// test/v066-freshness.test.ts —— v0.6.6 数据新鲜度（句柄快照 / 写后 tombstone / task-state 一致性）
//
// 断言面：模型可见文本（prompts）与命令终态 detail。不读驱动器私有字段。
//  - 外部改文件后 peek → [stale]（PE-3 既有行为）；
//  - task-state 不得把"当前磁盘 sha"与"旧句柄"并列：stale 条目只给路径/句柄/版本 + stale=1；
//  - 写句柄（tf-write）在写入后保持新鲜（keepHandle 把登记纪元提升到本次写入）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type { DriverPorts, StreamChunkLike, StreamDriverConfig, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;

async function* scripted(chunks: readonly Chunk[]): AsyncGenerator<Chunk, void, undefined> {
  for (const c of chunks) yield c;
}

const text = (t: string): Chunk => ({ type: 'text-delta', index: 1, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;

interface Harness {
  driver: SingleStreamDriver;
  prompts: string[];
  details: () => string[];
  cleanup: () => void;
}

function makeHarness(
  root: string,
  responses: ReadonlyArray<readonly Chunk[]>,
  config: Partial<StreamDriverConfig>,
  onToolSettled?: () => void,
  execute?: (input: ToolBatchInputLike) => Promise<ToolBatchResultLike>,
): Harness {
  const prompts: string[] = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      prompts.push(options.messages.map((m) => m.content.map((b) => b.text ?? '').join('')).join('\n'));
      const chunks = responses[Math.min(call, responses.length - 1)]!;
      call += 1;
      return normalizeStreamShim(scripted(chunks) as never) as AsyncIterable<Chunk>;
    },
    executeTools: execute ?? (async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => {
      const results = [];
      for (const c of input.calls) {
        const args = JSON.parse(c.arguments || '{}') as { path?: string; file_path?: string };
        const rel = args.path ?? args.file_path ?? '';
        let body = '';
        let isError = false;
        try {
          body = readFileSync(join(root, rel), 'utf8');
        } catch (error) {
          body = `ENOENT ${String(error)}`;
          isError = true;
        }
        results.push({ callId: c.id, result: { content: [{ type: 'text', text: body }], isError } });
      }
      return { results };
    }),
    ...(onToolSettled === undefined ? {} : { onToolSettled }),
    events: {
      turnStart: () => {}, stepStart: () => {}, stepEnd: () => {}, turnEnd: () => {},
      assistantMessage: () => ({ eventType: 'assistant/message', seq: 0 }),
      toolLog: () => undefined,
      finalAnswer: () => {},
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock',
    model: 'mock-v066-freshness',
    projectDir: root,
    requireFinal: true,
    finalCheck: false,
    taskState: true,
    writeReceiptReentry: false,
    autoRunCheckScript: false,
    maxReentries: 0,
    ...config,
  });
  const details = (): string[] => {
    const records = driver.snapshot().records as Array<{ kind: string; name?: string; status?: string; detail?: string }>;
    return records
      .filter((r) => r.kind === 'command' && r.name === 'tf-peek' && r.status === 'ok')
      .map((r) => r.detail ?? '');
  };
  return { driver, prompts, details, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('外部改文件 → peek [stale]；task-state 标 stale=1 且不并列新 sha', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tf-v066-fresh-'));
  const file = join(root, 'g.txt');
  writeFileSync(file, 'alpha\nbeta\ngamma\n', 'utf8');
  let mutated = false;
  const h = makeHarness(root, [
    [text('先读文件。\n'), text('<tf-read path="g.txt" id="r1"/>\n'), stop()],
    [text('核对取回。\n'), text('<tf-peek handle="obs:read:r1@v1" from_line="1" to_line="3" id="p1"/>\n'), stop()],
    [text('收尾。\n'), text('<tf-final id="f1" summary="已核对 g.txt 的内容与取回结果，无未完成项。"/>\n'), stop()],
  ], {}, () => {
    // 读落定后确定性改文件（不靠时序）：换内容 + 改大小 → stat 必变。
    if (!mutated) {
      mutated = true;
      writeFileSync(file, 'alpha\nBETA-CHANGED\ngamma\ndelta\n', 'utf8');
    }
  });
  try {
    h.driver.pushUserTask('读 g.txt 并核对内容。');
    await h.driver.runTurn();
    assert.deepEqual(h.details(), ['peek-stale'], 'peek 必须判 stale');
    const tail = h.prompts.at(-1) ?? '';
    const stale = tail.split('\n').find((l) => l.includes('[stale]')) ?? '';
    assert.ok(stale !== '', '下一请求必须携带 [stale] 一行');
    assert.match(stale, /mtime=\d+/);
    assert.match(stale, /size=\d+/);
    assert.ok(!stale.includes('beta'), '[stale] 行不得夹带旧正文');

    const stateLine = tail.split('\n').find((l) => l.startsWith('文件:')) ?? '';
    assert.ok(stateLine.includes('g.txt'), `task-state 必须列出 g.txt：${stateLine}`);
    assert.ok(stateLine.includes('stale=1'), `g.txt 必须标 stale=1：${stateLine}`);
    assert.ok(!/g\.txt[^；]*sha=/.test(stateLine), `stale 条目不得并列新 sha：${stateLine}`);
  } finally {
    h.cleanup();
  }
});

test('写句柄在写入后保持新鲜（keepHandle 不被自己的写入判 stale）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tf-v066-write-'));
  const h = makeHarness(root, [
    [text('写入。\n'), text('<tf-write path="w.txt" id="w1">v1\n</tf-write>\n'), stop()],
    [text('再写一次。\n'), text('<tf-write path="w.txt" id="w2">v2\n</tf-write>\n'), stop()],
    [text('取回。\n'), text('<tf-peek handle="obs:write:w2@v1" from_line="1" to_line="2" id="p1"/>\n'), stop()],
    [text('收尾。\n'), text('<tf-final id="f1" summary="w.txt 已写入 v2 并核对，无未完成项。"/>\n'), stop()],
  ], {});
  try {
    h.driver.pushUserTask('写 w.txt。');
    await h.driver.runTurn();
    const details = h.details();
    assert.equal(details.length, 1, '恰一次 peek');
    assert.ok(!details[0]!.includes('peek-stale'), `写句柄取回必须成功，不能判 stale（实际：${details[0]}）`);
    const tail = h.prompts.at(-1) ?? '';
    assert.ok(tail.includes('v2'), '取回正文必须是落盘后的 v2');
    assert.ok(!tail.includes('[stale]'), tail);
  } finally {
    h.cleanup();
  }
});

test('Windows python3 缺失（exit 9009）→ 本步观测附改用 python 的纠正（每回合一次）', async () => {
  if (process.platform !== 'win32') return;
  const root = mkdtempSync(join(tmpdir(), 'tf-v066-py-'));
  const h = makeHarness(root, [
    [text('跑脚本。\n'), text('<tf-bash cmd="python3 a.py" id="b1"/>\n'), stop()],
    [text('改用 python。\n'), text('<tf-bash cmd="python a.py" id="b2"/>\n'), stop()],
    [text('收尾。\n'), text('<tf-final id="f1" summary="已改用它法执行脚本，无未完成项。"/>\n'), stop()],
  ], { taskState: false }, undefined, async (input) => ({
    results: input.calls.map((c) => ({
      callId: c.id,
      result: { content: [{ type: 'text', text: '(no output)\n[exit code: 9009]' }], isError: false },
    })),
  }));
  try {
    h.driver.pushUserTask('运行 a.py。');
    await h.driver.runTurn();
    const first = h.prompts[1] ?? '';
    assert.ok(first.includes('本机没有 python3'), `第一步观测必须带纠正：${first.slice(-300)}`);
    const faults = h.driver.snapshot().records.filter((r) => r.kind === 'fault' && r.fault === 'shell-python3-alias');
    assert.equal(faults.length, 1, '每回合只记一次 python3 纠正');
  } finally {
    h.cleanup();
  }
});


