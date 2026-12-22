// test/v063-write-body-commit.test.ts —— v0.6.3（R54-A）写正文回史
//
// 背景（smoke25 真机 needle / 105-24）：空正文工具步此前只落一句中性 ACK，模型下一请求
// 看不到自己刚写的脚本正文。真机原话："I don't have its content in context" /
// "I don't remember writing inspect.py content" → tf-read 读回 / 整文件重写；needle 19 次
// 调用里 7 次由此产生。写正文是模型自己的输出（output 已付过），回史只增加缓存读，
// 远低于一次读回 + 重写。本测钉住两条口径：空正文步、有正文步都必须把写正文带回上下文。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type {
  DriverPorts,
  StreamChunkLike,
  StreamDriverConfig,
  ToolBatchInputLike,
  ToolBatchResultLike,
} from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;
const blockStart = { type: 'block-start', index: 0, blockType: 'text' } as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } } as Chunk);
const say = (t: string): readonly Chunk[] => [blockStart, { type: 'text-delta', index: 0, text: `${t}\n` } as Chunk, stop()];

function makeHarness(streams: Array<Array<unknown>>): { wire: string[]; driver: SingleStreamDriver; cleanup: () => void } {
  const sandboxDir = mkdtempSync(join(tmpdir(), 'tf-body-commit-'));
  const wire: string[] = [];
  const ports: DriverPorts = {
    stream: (options) => {
      const idx = Math.min(wire.length, streams.length - 1);
      wire.push(options.messages.map((m) => m.content.map((b) => b.text ?? '').join('\n')).join('\n===\n'));
      return normalizeStreamShim((async function* () { for (const c of streams[idx]!) yield c as never; })() as never) as AsyncIterable<Chunk>;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
        const args = JSON.parse(c.arguments || '{}') as Record<string, unknown>;
        const target = String(args['file_path'] ?? args['path'] ?? '');
        return { callId: c.id, result: { content: [{ type: 'text', text: `Created file ${target}` }], isError: false } };
      }),
    }),
    onToolSettled: () => {},
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock', model: 'mock-body-commit', streamIdleTimeoutMs: 30_000,
    maxSteps: 10, requireFinal: true, projectDir: sandboxDir,
  } as StreamDriverConfig);
  driver.pushUserTask('写正文回史演练。');
  return { wire, driver, cleanup: () => rmSync(sandboxDir, { recursive: true, force: true }) };
}

test('A1. 空正文步：写正文带回下一请求（不再只剩一句 ACK）', async () => {
  const h = makeHarness([
    say('<tf-write path="scan.py" id="w1">print(42)</tf-write>'),
    say('<tf-final id="f1" summary="完成：写正文已回史。"/>'),
  ]);
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(h.wire[1]!.includes('print(42)'), `写正文必须回史：${h.wire[1]!.slice(-500)}`);
    assert.ok(h.wire[1]!.includes('scan.py'), '正文块带路径标注');
    assert.ok(h.wire[1]!.includes('<tf-write path="scan.py" id="w1">'), '保留操作和 assistant 轮次');
  } finally { h.cleanup(); }
});

test('A2. 有正文步：prose 与写正文同一条 assistant 回史', async () => {
  const h = makeHarness([
    say('先落脚本。\n<tf-write path="probe.py" id="w1">print(7)</tf-write>'),
    say('<tf-final id="f1" summary="完成。"/>'),
  ]);
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(h.wire[1]!.includes('先落脚本。'), 'prose 照常回史');
    assert.ok(h.wire[1]!.includes('print(7)'), '写正文与 prose 同一条 assistant 回史');
  } finally { h.cleanup(); }
});

test('A3. 大正文按单文件上限截断并显式标注（模型仍知可 tf-read）', async () => {
  const body = `# header\n${'x'.repeat(9_000)}`;
  const h = makeHarness([
    say(`<tf-write path="big.py" id="w1">${body}</tf-write>`),
    say('<tf-final id="f1" summary="完成。"/>'),
  ]);
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(h.wire[1]!.includes('此处省略'), '超限必须显式标注省略量');
    assert.ok(h.wire[1]!.includes('tf-read'), '给出取全文的出路');
  } finally { h.cleanup(); }
});

test('A4. 内联 bash 的多行代码也回史（55085：每步看不到自己算过什么会重推导）', async () => {
  const script = `python -c "import openpyxl\nwb=openpyxl.load_workbook('input.xlsx')\nprint([ws.title for ws in wb.worksheets])"`;
  const h = makeHarness([
    say(`<tf-bash id="b1" cmd="${script.replace(/"/g, '&quot;')}"/>`),
    say('<tf-final id="f1" summary="完成。"/>'),
  ]);
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(h.wire[1]!.includes('load_workbook'), `内联代码必须回史：${h.wire[1]!.slice(-500)}`);
    assert.ok(h.wire[1]!.includes('tf-bash b1'), '回史块带命令 id 标注');
  } finally { h.cleanup(); }
});

test('A5. 单行短 bash 命令不回史（避免把 ls/hash 灌进历史）', async () => {
  const h = makeHarness([
    say('<tf-bash id="b1" cmd="Get-FileHash output.txt"/>'),
    say('<tf-final id="f1" summary="完成。"/>'),
  ]);
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(!h.wire[1]!.includes('--- tf-bash b1 ---'), '短命令不得进入代码回史块（digest 行照常）');
  } finally { h.cleanup(); }
});
