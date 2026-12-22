// test/v075c-display.test.ts —— 0.7.5 显示修复：插件回执/模板回显不得显示为 assistant 正文
//
// 现场：模型把插件自己落史的 ACK / 写正文回史块复制进流末正文，旧实现把 raw prose
// 原样写入 assistant/message；桌面端会话区就出现「（已执行上一步命令…）」「（本步的
// 写入/代码内容…）」等内部模板，看起来像答案的一部分。修复在会话事件写入边界统一
// 过滤内部回显（持久化消息/工具广告/实时帧/finalAnswer 共用同一判据），同时保留真实
// 正文，且不改变协议层的回显纠错判定。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SingleStreamDriver,
  createSessionEventWriter,
  normalizeStreamShim,
  visibleAssistantProse,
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
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;

interface FakeEvent {
  type: string;
  seq: number;
  data: Record<string, unknown>;
}

function createFakeSession() {
  const events: FakeEvent[] = [];
  let seq = 0;
  return {
    events,
    append(type: string, data: unknown) {
      const event = { type, seq: seq++, data: data as Record<string, unknown> };
      events.push(event);
      return event;
    },
    snapshotEvents(from = 0) {
      return events.slice(from);
    },
  };
}

function messageText(event: FakeEvent): string {
  const content = (event.data as { message?: { content?: Array<{ type?: string; text?: string }> } })
    .message?.content ?? [];
  return content.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
}

async function* toAsync(items: readonly Chunk[]): AsyncGenerator<Chunk> {
  for (const item of items) yield item;
}

test('v075c① visibleAssistantProse：纯内部回显置空，真实正文原样保留', () => {
  assert.equal(visibleAssistantProse('（已执行上一步命令，结果见随后的工具回执。）'), '');
  assert.equal(visibleAssistantProse('（已执行上一步命令；package.json 739 → 824? · 末字节 0x0A（LF）。结果见随后的工具回执。）'), '');
  assert.equal(visibleAssistantProse('（本步的写入/代码内容（原样回史）：\n--- a.txt ---\nHELLO\n）'), '');
  assert.equal(visibleAssistantProse('[tf-stream:protocol-error] ...'), '');
  assert.equal(visibleAssistantProse('【系统自动记录 · 第 1 步工具回执】'), '');
  assert.equal(visibleAssistantProse('真实答案：342。'), '真实答案：342。');
  assert.equal(visibleAssistantProse('（已执行上一步命令，结果见随后的工具回执。）\n答案 342'), '（已执行上一步命令，结果见随后的工具回执。）\n答案 342');
});

test('v075c② 会话写入器：pure echo 消息/工具广告/最终答案均不落可见 text，真实正文保留', () => {
  const session = createFakeSession();
  const writer = createSessionEventWriter(session as never, () => ({ kind: 'model', provider: 'mock', model: 'mock' }))!;
  const digest = '（已执行上一步命令；package.json 739 → 824? · 末字节 0x0A（LF）。结果见随后的工具回执。）';

  // 只有回显时落 assistant/attempt（不产生可见消息），usage 仍须落盘。
  writer.assistantMessage(1, 1, digest, {
    finish: { kind: 'stop' },
    usage: { inputTokens: 10, outputTokens: 2 },
  });
  assert.equal(session.events.filter((e) => e.type === 'assistant/message').length, 0);
  const attempt = session.events.find((e) => e.type === 'assistant/attempt');
  assert.ok(attempt, '纯回显空步应落 attempt 保留 usage');
  assert.ok(Array.isArray(attempt!.data['stream']) && (attempt!.data['stream'] as unknown[]).length > 0);

  // 工具广告携带回显：tool-call 与 reasoning 保留，回显正文不进 text 块。
  writer.advertiseToolCalls?.(1, 2, [{ id: 'w1', name: 'write', arguments: '{"file_path":"a.txt"}' }], {
    reasoning: '继续写入。',
    text: digest,
  });
  const advertised = session.events.filter((e) => e.type === 'assistant/message').at(-1)!;
  assert.equal(messageText(advertised), '');
  const blocks = (advertised.data as { message: { content: Array<{ type: string }> } }).message.content;
  assert.ok(blocks.some((b) => b.type === 'tool-call'));
  assert.ok(blocks.some((b) => b.type === 'reasoning'));

  // finalAnswer：回显被忽略，真实答案保留。
  writer.finalAnswer?.(1, 3, digest);
  assert.equal(session.events.filter((e) => e.type === 'assistant/message').length, 1);
  writer.finalAnswer?.(1, 4, 'DONE.');
  const final = session.events.filter((e) => e.type === 'assistant/message').at(-1)!;
  assert.equal(messageText(final), 'DONE.');
});

test('v075c③ 驱动回环：模型抄回 ACK/写正文回史块时，assistant/message 与下一请求都不含模板载荷', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tf-v075c-'));
  const session = createFakeSession();
  const writer = createSessionEventWriter(session as never, () => ({ kind: 'model', provider: 'mock', model: 'mock' }));
  const wire: string[] = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      wire.push(options.messages.map((m) => m.content.map((b) => b.text).join('')).join('\n===\n'));
      const scripts: Chunk[][] = [
        [text('<tf-write path="a.txt" id="w1">HELLO</tf-write>\n'), stop()],
        [
          text('（已执行上一步命令，结果见随后的工具回执。）\n'),
          text('（本步的写入/代码内容（原样回史，供后续修改或重跑；不必 tf-read 回看）：\n--- ghost.txt ---\nSECRET_ECHO_BODY\n）\n'),
          text('<tf-write path="b.txt" id="w2">HELLO</tf-write>\n'),
          stop(),
        ],
        [text('<tf-final id="f1" summary="DONE."/>\n'), stop()],
      ];
      const script = scripts[call++]!;
      return normalizeStreamShim(toAsync(script) as never) as AsyncIterable<Chunk>;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => ({
        callId: c.id,
        result: { content: [{ type: 'text', text: `ok ${c.id}` }], isError: false },
      })),
    }),
    events: writer,
  };
  const config: StreamDriverConfig = {
    provider: 'mock',
    model: 'mock',
    projectDir: root,
    requireFinal: true,
    finalCheck: true,
    systemPrompt: 'Compact test prompt.',
    invariants: '',
    streamIdleTimeoutMs: 30_000,
  };
  try {
    const driver = new SingleStreamDriver(ports, config);
    driver.setIdentity('session-v075c', 'turn-v075c');
    driver.pushUserTask('把 HELLO 写入 a.txt 和 b.txt 并收尾。');
    await driver.runTurn();

    const assistantTexts = session.events.filter((e) => e.type === 'assistant/message').map(messageText);
    assert.ok(assistantTexts.length > 0, '应有可见 assistant 消息');
    for (const visible of assistantTexts) {
      assert.ok(!visible.includes('已执行上一步命令'), `ACK 回显不得成为可见正文：${visible.slice(0, 120)}`);
      assert.ok(!visible.includes('本步的写入/代码内容'), `正文回史模板不得成为可见正文：${visible.slice(0, 120)}`);
      assert.ok(!visible.includes('SECRET_ECHO_BODY'), `伪造模板载荷不得成为可见正文：${visible.slice(0, 120)}`);
    }
    assert.ok(assistantTexts.some((t) => t.includes('DONE.')), 'tf-final 的真实最终答案仍须落盘');
    assert.ok(wire.length >= 3, `应有三步请求（实际 ${wire.length}）`);
    const afterEchoStep = wire[2]!;
    assert.ok(!afterEchoStep.includes('SECRET_ECHO_BODY'), '模型抄回的模板载荷不得回史进入下一请求');
    assert.ok(!afterEchoStep.includes('ghost.txt'), '模型伪造的模板文件名不得回史进入下一请求');
    assert.ok(afterEchoStep.includes('<tf-write path="b.txt" id="w2">\nHELLO</tf-write>'), '插件应按真实写入重新生成正文回史');
    assert.ok(!afterEchoStep.includes('已执行上一步命令'), '不再向助手历史写入伪回执');
    assert.ok(!afterEchoStep.includes('[tf-action]') && !afterEchoStep.includes('[tf-stream:input]'));
    assert.ok(wire[2]!.includes('HELLO'), '真实写入正文仍应回史');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('v075c④ 实时帧过滤：插件回执/正文模板回显不闪现，普通正文照常透传', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tf-v075c-live-'));
  const session = createFakeSession();
  const frames: Array<{ type: string; chunk?: { type: string; text?: string } }> = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: () => {
      const scripts: Chunk[][] = [
        [text('（已执'), text('行上一步命令，结果见随后的工具回执。）'), stop()],
        [text('（已提'), text('交命令，结果见工具回执。）'), stop()],
        [
          text('（本步的写入'),
          text('/代码内容（原样回史，供后续修改或重跑；不必 tf-read 回看）：\n--- ghost.txt ---\nSECRET_BODY\n）'),
          stop(),
        ],
        [text('真实完成。'), stop()],
      ];
      const script = scripts[call++]!;
      return normalizeStreamShim(toAsync(script) as never) as AsyncIterable<Chunk>;
    },
    executeTools: async (): Promise<ToolBatchResultLike> => ({ results: [] }),
    events: createSessionEventWriter(session as never, () => ({ kind: 'model', provider: 'mock', model: 'mock' })),
    emitHostEvent: (_event, payload) => {
      frames.push((payload as { frame: { type: string; chunk?: { type: string; text?: string } } }).frame);
    },
  };
  const config: StreamDriverConfig = {
    provider: 'mock',
    model: 'mock',
    projectDir: root,
    mode: 'a',
    finalCheck: false,
    writeReceiptReentry: false,
    systemPrompt: 'Compact test prompt.',
    invariants: '',
    streamIdleTimeoutMs: 30_000,
  } as StreamDriverConfig;
  try {
    const driver = new SingleStreamDriver(ports, config);
    driver.setIdentity('session-v075c-live', 'turn-v075c-live');
    driver.setAgent({ session, id: 'agent-v075c-live' });
    driver.pushUserTask('验证内部回显不会出现在实时正文帧里。');
    await driver.runTurn();

    const liveText = frames
      .filter((f) => f.type === 'chunk' && f.chunk?.type === 'text-delta')
      .map((f) => f.chunk?.text ?? '')
      .join('');
    assert.ok(!liveText.includes('已提交命令'));
    assert.ok(!liveText.includes('已执行上一步命令'), `ACK 回显不得进入实时帧：${JSON.stringify(liveText.slice(0, 120))}`);
    assert.ok(!liveText.includes('本步的写入/代码内容'), `正文回史模板不得进入实时帧：${JSON.stringify(liveText.slice(0, 120))}`);
    assert.ok(!liveText.includes('SECRET_BODY'), '模板载荷不得进入实时帧');
    assert.ok(liveText.includes('真实完成。'), `普通正文仍应实时透传（实际：${JSON.stringify(liveText)}）`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
