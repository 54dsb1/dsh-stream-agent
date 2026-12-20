// test/v075b-empty-id.test.ts —— 0.7.5 事故回归：空 tool-call id 不得进入会话生命周期
//
// 现场：模型在 <tf-write ... id=""> 里写了空 id（或 provider 的 tool-call 自带空 id）。
// 插件把空 id 原样广告成 assistant/message tool-call → tool/call(callId="") →
// tool/result 被宿主 v4 校验以 "requires toolCallId matching its tool source" 拒绝，
// 连续 3 次流错误后整轮终止。修复：parser 空/空白 id 回退唯一自动 id；原生 tool-call
// 流空 id 按 block index 归并并生成稳定非空 wire id。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TfStreamParser } from '../src/kernel/parser.ts';
import {
  SingleStreamDriver,
  createSessionEventWriter,
  normalizeStreamShim,
} from '../src/entry/loop.ts';
import type {
  DriverPorts,
  StreamChunkLike,
  StreamDriverConfig,
  ToolBatchInputLike,
  ToolBatchResultLike,
} from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;
const text = (value: string): Chunk => ({ type: 'text-delta', index: 0, text: value }) as Chunk;
const finish = (kind: 'stop' | 'tool-calls' = 'stop'): Chunk =>
  ({ type: 'finish', reason: { kind } }) as Chunk;

function parseCommands(source: string) {
  const parser = new TfStreamParser();
  const events = [...parser.feed(source), ...parser.end()];
  return events.filter((event): event is Extract<typeof event, { type: 'command' }> => event.type === 'command')
    .map((event) => event.command);
}

interface FakeEvent {
  type: string;
  seq: number;
  time: number;
  data: Record<string, unknown>;
  surfaceOp?: string;
}

function createFakeSession() {
  const events: FakeEvent[] = [];
  let seq = 0;
  return {
    id: 'session-v075b',
    events,
    append(type: string, data: unknown, opts?: { surfaceOp?: string }) {
      const event: FakeEvent = { type, seq: seq++, time: Date.now(), data: data as Record<string, unknown> };
      if (opts?.surfaceOp !== undefined) event.surfaceOp = opts.surfaceOp;
      events.push(event);
      return event;
    },
    snapshotEvents(from = 0) {
      return events.slice(from);
    },
  };
}

async function* toAsync(items: readonly Chunk[]): AsyncGenerator<Chunk> {
  for (const item of items) yield item;
}

test('v075b① parser：空/纯空白 id 回退唯一自动 id，普通 id 归一去除首尾空白', () => {
  const cmds = parseCommands([
    '<tf-write path="a.txt" id="">HELLO</tf-write>',
    '<tf-bash cmd="echo ok" id="   "/>',
    '<tf-read path="b.txt" id=" r1 "/>',
  ].join('\n'));
  assert.equal(cmds.length, 3, JSON.stringify(cmds.map((c) => c.name)));
  const [write, bash, read] = cmds;
  assert.ok(write!.id.trim() !== '', '空 id write 必须得到非空自动 id');
  assert.match(write!.id, /^cmd\d+$/, `空 id 自动回退形态：${write!.id}`);
  assert.ok(bash!.id.trim() !== '', '空白 id bash 必须得到非空自动 id');
  assert.match(bash!.id, /^cmd\d+$/, `空白 id 自动回退形态：${bash!.id}`);
  assert.notEqual(write!.id, bash!.id, '自动 id 不得重复');
  assert.equal(read!.id, 'r1', '显式非空 id 仅去除首尾空白');
  assert.equal(write!.attrs.path, 'a.txt');
});

test('v075b② driver：<tf-write id=""> 派发时使用非空 wire id，assistant/tool-call 与执行 id 一致', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tf-v075b-'));
  const session = createFakeSession();
  const writer = createSessionEventWriter(session as never, () => ({ kind: 'model', provider: 'mock', model: 'mock' }));
  const dispatched: string[] = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: () => {
      const script = call === 0
        ? [text('<tf-write path="a.txt" id="">HELLO</tf-write>\n'), finish('stop')]
        : [text('<tf-final id="f1" summary="完成：a.txt=HELLO。"/>\n'), finish('stop')];
      call += 1;
      return normalizeStreamShim(toAsync(script) as never) as AsyncIterable<Chunk>;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => {
      for (const c of input.calls) dispatched.push(c.id);
      writeFileSync(join(root, 'a.txt'), 'HELLO', 'utf8');
      return {
        results: input.calls.map((c) => ({
          callId: c.id,
          result: { content: [{ type: 'text', text: `written ${c.id}` }], isError: false },
        })),
      };
    },
    events: writer,
  };
  const config: StreamDriverConfig = {
    provider: 'mock',
    model: 'mock',
    projectDir: root,
    requireFinal: true,
    systemPrompt: 'Compact test prompt.',
    invariants: '',
    streamIdleTimeoutMs: 30_000,
  };
  try {
    const driver = new SingleStreamDriver(ports, config);
    driver.setIdentity('session-v075b', 'turn-v075b');
    driver.pushUserTask('把 HELLO 写入 a.txt 并收尾。');
    await driver.runTurn();
    assert.ok(dispatched.length >= 1, 'tf-write 必须被派发');
    assert.ok(dispatched.every((id) => id.trim() !== ''), `派发 id 不得为空：${JSON.stringify(dispatched)}`);
    const assistant = session.events.filter((e) => e.type === 'assistant/message')
      .flatMap((e) => (e.data as { message?: { content?: Array<{ type?: string; id?: string }> } }).message?.content ?? [])
      .filter((b) => b.type === 'tool-call');
    assert.ok(assistant.length >= 1, 'assistant/message 必须包含 tool-call 广告');
    assert.ok(assistant.every((b) => typeof b.id === 'string' && b.id.trim() !== ''), 'tool-call 广告 id 不得为空');
    assert.ok(assistant.some((b) => b.id === dispatched[0]), '广告 id 与派发 id 必须一致');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('v075b③ driver：原生 tool-call 流空 id 生成非空稳定 id（delta 与 block-end 归并为同一调用）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tf-v075b-native-'));
  const session = createFakeSession();
  const writer = createSessionEventWriter(session as never, () => ({ kind: 'model', provider: 'mock', model: 'mock' }));
  const dispatched: string[] = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: () => {
      const script = call === 0
        ? [
            { type: 'tool-call-delta', index: 1, id: '', name: 'read', argumentsDelta: '{"file_path":"a.txt"}' },
            { type: 'block-end', index: 1, block: { type: 'tool-call', id: '', name: 'read', arguments: '{"file_path":"a.txt"}' } },
            finish('tool-calls'),
          ] as Chunk[]
        : [text('<tf-final id="f1" summary="完成：a.txt=HELLO。"/>\n'), finish('stop')];
      call += 1;
      return normalizeStreamShim(toAsync(script) as never) as AsyncIterable<Chunk>;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => {
      for (const c of input.calls) dispatched.push(c.id);
      return {
        results: input.calls.map((c) => ({
          callId: c.id,
          result: { content: [{ type: 'text', text: 'HELLO' }], isError: false },
        })),
      };
    },
    events: writer,
  };
  const config: StreamDriverConfig = {
    provider: 'mock',
    model: 'mock',
    projectDir: root,
    requireFinal: true,
    systemPrompt: 'Compact test prompt.',
    invariants: '',
    streamIdleTimeoutMs: 30_000,
  };
  try {
    const driver = new SingleStreamDriver(ports, config);
    driver.setIdentity('session-v075b-native', 'turn-v075b-native');
    driver.pushUserTask('读取 a.txt 并收尾。');
    await driver.runTurn();
    assert.equal(dispatched.length, 1, `空 id tool-call 应归并为 1 次派发：${JSON.stringify(dispatched)}`);
    assert.ok(dispatched[0]!.trim() !== '', '空 id tool-call 必须生成非空 wire id');
    assert.match(dispatched[0]!, /^native-\d+-\d+-\d+$/);
    const toolBlocks = session.events.filter((e) => e.type === 'assistant/message')
      .flatMap((e) => (e.data as { message?: { content?: Array<{ type?: string; id?: string }> } }).message?.content ?? [])
      .filter((b) => b.type === 'tool-call');
    assert.equal(toolBlocks.length, 1);
    assert.equal(toolBlocks[0]!.id, dispatched[0], '广告 id 与执行 id 必须一致且非空');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
