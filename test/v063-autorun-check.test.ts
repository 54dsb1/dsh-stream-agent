// test/v063-autorun-check.test.ts —— v0.6.3（R57-A）自动运行本步写的检查脚本
//
// 背景（code-lcb 真机，smoke26）：产物已落地，模型写了 check.py 却还没运行；插件旧行为
// 只注入"本步写了脚本，但本回合还没有运行它……根据结果修正后再收尾"。模型没有执行，
// 转而心算重推公式：单步 33,896 字符（占该题 74%）。同一模型在 lean 臂拿到一次真实失败
// 输出后，用 674 字符就修好了。本机制替模型跑一次、把真实输出给它（只给事实，不催努力）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type {
  DriverPorts,
  StreamChunkLike,
  StreamDriverConfig,
  StreamRequestOptions,
  ToolBatchInputLike,
  ToolBatchResultLike,
} from '../src/entry/loop.ts';
import type { HostToolSchemaLike, ToolsServiceLike } from '../src/entry/tool-surface.ts';

type Chunk = StreamChunkLike;
const blockStart = { type: 'block-start', index: 0, blockType: 'text' } as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } } as Chunk);
const text = (t: string): Chunk[] => [blockStart, { type: 'text-delta', index: 0, text: t }, stop()];

const HOST_TOOLS: readonly HostToolSchemaLike[] = [
  { name: 'read', description: '读文件', parameters: { file_path: { type: 'string', required: true } } },
  { name: 'write', description: '写文件', parameters: { file_path: { type: 'string', required: true }, content: { type: 'string', required: true } } },
  { name: 'bash', description: '执行命令', parameters: { command: { type: 'string', required: true } } },
];

function harness(chunks: (call: number) => Chunk[], config: Partial<StreamDriverConfig> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tf-autorun-'));
  const wire: StreamRequestOptions[] = [];
  const execLog: string[] = [];
  const toolsService = {
    resolve: () => Promise.resolve({ dispose() {}, view() { return new Map(); } }),
    schemas: () => HOST_TOOLS,
  } as unknown as ToolsServiceLike;
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      wire.push(options);
      const list = chunks(call++);
      return normalizeStreamShim((async function* () { for (const c of list) yield c; })());
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
        execLog.push(`${c.name}: ${c.arguments}`);
        const args = JSON.parse(c.arguments || '{}') as Record<string, unknown>;
        if (c.name === 'write') {
          const target = String(args['file_path'] ?? '');
          const body = String(args['content'] ?? '');
          if (target !== '') {
            mkdirSync(dirname(join(root, target)), { recursive: true });
            writeFileSync(join(root, target), body, 'utf8');
          }
          return { callId: c.id, result: { content: [{ type: 'text', text: `Wrote ${body.length} bytes` }], isError: false } };
        }
        const cmd = String(args['command'] ?? '');
        if (cmd.includes('echo big')) {
          return { callId: c.id, result: { content: [{ type: 'text', text: 'A'.repeat(1000) }], isError: false } };
        }
        if (cmd.includes('check.py')) {
          return {
            callId: c.id,
            result: {
              content: [{ type: 'text', text: 'MISMATCH at n=12: got 21 want 22\n[exit code: 1]' }],
              isError: true,
            },
          };
        }
        return { callId: c.id, result: { content: [{ type: 'text', text: 'ok' }], isError: false } };
      }),
    }),
    toolsService,
    events: {
      turnStart: () => {}, stepStart: () => {},
      assistantMessage: () => ({ eventType: 'assistant/message' as const }),
      stepEnd: () => {}, turnEnd: () => {}, toolLog: () => undefined,
      finalAnswer: () => undefined, advertiseToolCalls: () => undefined,
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock', model: 'mock-autorun', projectDir: root,
    finalCheck: false, writeReceiptReentry: true, taskState: false,
    stallReentries: 0, maxReentries: 8, ...config,
  });
  driver.setIdentity('s-autorun', 't');
  driver.setAgent({ session: { id: 's-autorun', header: { id: 's-autorun' }, append() { return { seq: 1 }; } }, id: 'a' });
  driver.pushUserTask('Implement the module and save the result to output.txt');
  return { driver, wire, root, execLog, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const requestText = (o: StreamRequestOptions): string => o.messages.map((m) => {
  const c = m.content;
  if (typeof c === 'string') return c;
  return c.map((b) => (typeof b === 'object' && b !== null && 'text' in b ? String((b as { text?: unknown }).text ?? '') : '')).join('\n');
}).join('\n');

const faults = (d: SingleStreamDriver, name: string): Array<Record<string, unknown>> =>
  d.snapshot().records.filter((r) => r.kind === 'fault' && r.fault === name) as Array<Record<string, unknown>>;

test('A1. 产物已落地 + 本步写 check.py 未运行 → 插件自动运行并注入真实失败输出', async () => {
  const h = harness((call) => call === 0
    ? text('<tf-write path="output.txt" id="w1">done</tf-write>\n<tf-write path="check.py" id="w2">print(21)</tf-write>')
    : text('<tf-final id="f1" summary="done"/>'));
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    // 插件确实执行了 check.py（executeTools 收到 bash + check.py）
    assert.ok(h.execLog.some((e) => e.startsWith('bash:') && e.includes('check.py')), `自动执行没发生：${h.execLog.join('\n')}`);
    // 下一请求必须带真实输出，而不是只催"去跑"
    const follow = requestText(h.wire[1]!);
    assert.ok(follow.includes('[tf-stream:auto-run]'), `必须注入自动运行块：${follow.slice(-600)}`);
    assert.ok(follow.includes('MISMATCH at n=12'), '必须注入真实失败输出');
    assert.ok(!follow.includes('但本回合还没有运行它'), '不得再发"还没运行"的催跑回执');
    assert.equal(faults(h.driver, 'check-auto-run').length, 1, '自动执行必须记账');
    assert.equal(faults(h.driver, 'script-run-nudge').length, 0, '已自动运行 → 不再催跑');
  } finally { h.cleanup(); }
});

test('A2. 非检查类脚本（build.py）不自动执行（避免副作用）', async () => {
  const h = harness((call) => call === 0
    ? text('<tf-write path="output.txt" id="w1">done</tf-write>\n<tf-write path="build.py" id="w2">print(1)</tf-write>')
    : text('<tf-final id="f1" summary="done"/>'));
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(!h.execLog.some((e) => e.startsWith('bash:') && e.includes('build.py')), `非检查脚本不得自动执行：${h.execLog.join('\n')}`);
    assert.equal(faults(h.driver, 'check-auto-run').length, 0);
  } finally { h.cleanup(); }
});

test('A3. observationMaxChars：单次观察硬上限对投影后的文本生效（原文档位在句柄）', async () => {
  const h = harness((call) => call === 0
    ? text('<tf-bash id="b1" cmd="echo big"/>')
    : text('<tf-final id="f1" summary="done"/>'), { observationMaxChars: 120 });
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const follow = requestText(h.wire[1]!);
    assert.ok(follow.includes('中段省略'), `超限必须显式标注省略：${follow.slice(-500)}`);
    const aRun = /A{200,}/.exec(follow);
    assert.equal(aRun, null, '单次注入不得携带几百字符的连续原文');
    assert.ok(!follow.includes('A'.repeat(300)), '注入体积必须有界');
  } finally { h.cleanup(); }
});

test('A6. 检查脚本含写文件迹象 → 不自动执行，回退到催跑回执（副作用不可逆）', async () => {
  const h = harness((call) => call === 0
    ? text('<tf-write path="output.txt" id="w1">done</tf-write>\n<tf-write path="check.py" id="w2">wb.save(\'output.xlsx\')</tf-write>')
    : text('<tf-final id="f1" summary="done"/>'));
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(!h.execLog.some((e) => e.startsWith('bash:') && e.includes('check.py')), '含写副作用的脚本不得自动执行');
    assert.equal(faults(h.driver, 'check-auto-run').length, 0);
    assert.equal(faults(h.driver, 'script-run-nudge').length, 1, '回退到原催跑回执');
  } finally { h.cleanup(); }
});
