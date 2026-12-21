// test/v077-reasoning-continuity.test.ts —— 0.5.4 / P4：推理连续性（不弱化思考）
//
// 目标（plan-v0.5.4-thinkflow-core.md §3 P4；用户指示收窄后）：**工具返回结果不得打断/弱化
// 模型的连续思考**。可观察性（指标/看板/token 统计）不是验收项，这里一条也不断言。
//
// 取证口径（先取证，再断言——本文件 T0 打印结构，C1-C4 钉住不变量）：
//   "思考"在本插件有两处落点：
//     (a) 会话日志 assistant 消息的 `{type:'reasoning'}` 块（桌面端思考区 / 回放数据源；
//         块序 = content[0]，由 makeAssistantMessage 保证）；
//     (b) 请求里 assistant 历史块的**正文**（模型自己看得到的推理轨迹——协议标记已剥离）。
//   reasoning **原文不进请求**（RenderMessage.content 是 string；toWireMessages 只投影 text 块）：
//   跨请求回传的是 source 元数据 + 正文。因此
//     · "不重推" = 后续请求里不出现上一轮的思考原文；
//     · "不丢失" = 每一步的 reasoning 块各存一份、块序稳定、不被截断成半截；
//     · "不打断" = 工具回环 / 压缩换基都不改这些事实。
//
// 用例：T0 取证 / C1 provider-required / C1b 命令专步不丢思考 / C2 drop-stale /
//       C3 压缩后整块 / C4 两段 reasoning 拼接不覆盖。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, createSessionEventWriter, normalizeStreamShim, toWireMessages } from '../src/entry/loop.ts';
import type {
  DriverPorts,
  RenderMessage,
  StreamChunkLike,
  StreamDriverConfig,
  StreamRequestOptions,
  ToolBatchInputLike,
  ToolBatchResultLike,
} from '../src/entry/loop.ts';

// ---------------------------------------------------------------------------
// 脚本化流
// ---------------------------------------------------------------------------

type Chunk = StreamChunkLike;

const reasoning = (text: string, index = 0): Chunk => ({ type: 'reasoning-delta', index, text }) as Chunk;
const text = (t: string, index = 1): Chunk => ({ type: 'text-delta', index, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;

type Script = (call: number) => Iterable<Chunk> | AsyncIterable<Chunk>;

async function* toAsync(source: Iterable<Chunk> | AsyncIterable<Chunk>): AsyncGenerator<Chunk> {
  for await (const chunk of source as AsyncIterable<Chunk>) yield chunk;
}

// ---------------------------------------------------------------------------
// harness：真实会话事件写入器（createSessionEventWriter）+ 完整 wire options
// ---------------------------------------------------------------------------

type ContentBlock = { type: 'reasoning'; text: string } | { type: 'text'; text: string } | { type: 'tool-call'; id: string; name: string };

interface LoggedMessage {
  turn: number;
  step: number;
  /** 会话日志 content 块（顺序即落盘顺序） */
  blocks: ContentBlock[];
  /** 落盘消息的正文（text 块拼接） */
  text: string;
  reasoning: string | null;
}

interface Harness {
  driver: SingleStreamDriver;
  /** 每请求的完整 options（断言对着线上字节，不看驱动器内部字段） */
  wire: StreamRequestOptions[];
  /** 会话日志里所有 assistant/message 的 content（含 tool-call 广告消息） */
  logged: () => LoggedMessage[];
  /** 会话日志事件类型的原始序列（含 assistant/attempt 等） */
  eventTypes: () => Array<{ type: string; turn?: number; step?: number }>;
  root: string;
  cleanup: () => void;
}

interface DriverEvent {
  type: string;
  seq: number;
  data?: {
    turn?: number;
    step?: number;
    message?: { content?: ContentBlock[] };
  };
}

function makeHarness(opts: {
  task: string;
  files?: Record<string, string>;
  script: Script;
  config?: Partial<StreamDriverConfig>;
}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-p4-'));
  for (const [rel, content] of Object.entries(opts.files ?? {})) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
  }
  const wire: StreamRequestOptions[] = [];
  const events: DriverEvent[] = [];
  const session = {
    id: 's-p4',
    header: { id: 's-p4' },
    append: (type: string, data: unknown) => {
      events.push({ type, seq: events.length, data: data as DriverEvent['data'] });
      return { seq: events.length };
    },
    snapshotEvents: () => events,
  };
  const writer = createSessionEventWriter(session, () => ({ kind: 'model', provider: 'mock', model: 'mock-p4' }));
  let call = 0;

  const ports: DriverPorts = {
    stream: (options) => {
      wire.push({ ...options, messages: [...options.messages] } as StreamRequestOptions);
      const source = opts.script(call);
      call += 1;
      return normalizeStreamShim(toAsync(source) as never) as AsyncIterable<Chunk>;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
        const args = JSON.parse(c.arguments) as Record<string, unknown>;
        const rel = String(args['file_path'] ?? '');
        try {
          if (c.name === 'read') {
            return { callId: c.id, result: { content: [{ type: 'text', text: readFileSync(join(root, rel), 'utf8') }], isError: false } };
          }
          if (c.name === 'write') {
            mkdirSync(dirname(join(root, rel)), { recursive: true });
            writeFileSync(join(root, rel), String(args['content'] ?? ''), 'utf8');
            return { callId: c.id, result: { content: [{ type: 'text', text: `written ${rel}` }], isError: false } };
          }
        } catch (error) {
          return { callId: c.id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
        }
        return { callId: c.id, result: { content: [{ type: 'text', text: `ok:${c.name}` }], isError: false } };
      }),
    }),
    events: writer,
  };

  const driver = new SingleStreamDriver(ports, {
    provider: 'mock',
    model: 'mock-p4',
    projectDir: root,
    requireFinal: true,
    systemPrompt: 'Compact test prompt.',
    invariants: '',
    streamIdleTimeoutMs: 30_000,
    ...opts.config,
  });
  driver.setIdentity('s-p4', 't-p4');
  driver.pushUserTask(opts.task);

  const logged = (): LoggedMessage[] => events
    .filter((e) => e.type === 'assistant/message')
    .map((e) => {
      const blocks = (e.data?.message?.content ?? []) as ContentBlock[];
      const textBlocks = blocks.filter((b): b is { type: 'text'; text: string } => b.type === 'text');
      const reasoningBlocks = blocks.filter((b): b is { type: 'reasoning'; text: string } => b.type === 'reasoning');
      return {
        turn: e.data?.turn ?? -1,
        step: e.data?.step ?? -1,
        blocks,
        text: textBlocks.map((b) => b.text).join(''),
        reasoning: reasoningBlocks.length === 0 ? null : reasoningBlocks.map((b) => b.text).join('\n'),
      };
    });

  return {
    driver,
    wire,
    logged,
    eventTypes: () => events.map((e) => ({ type: e.type, turn: e.data?.turn, step: e.data?.step })),
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** 请求里全部非 system 消息的正文（模型真正看得到的上下文）。 */
function promptOf(req: StreamRequestOptions): string {
  return req.messages.filter((m) => m.role !== 'system').map((m) => m.content.map((b) => b.text).join('')).join('\n');
}

function countOf(haystack: string, needle: string): number {
  let n = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) { n += 1; at = haystack.indexOf(needle, at + needle.length); }
  return n;
}

// ---------------------------------------------------------------------------
// T0. 取证：reasoning → tf-read → 下一请求 的结构快照
// ---------------------------------------------------------------------------

test('T0. 取证：工具回环前后每请求 messages 与会话日志 thinking 块结构', async () => {
  const h = makeHarness({
    task: '读 a.txt 后收尾',
    files: { 'a.txt': 'AAA' },
    script: (call) => (call === 0
      ? [reasoning('THINK-A-HEAD 先读 a.txt 看内容。THINK-A-TAIL'), text('先读文件。\n<tf-read path="a.txt" id="r1"/>\n'), stop()]
      : [reasoning('THINK-B-HEAD 内容 AAA 已到手，收尾。THINK-B-TAIL'), text('收尾。\n<tf-final id="f1" summary="完成：a.txt=AAA，无未完成项。"/>\n'), stop()]),
  });
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const dump = h.wire.map((req, i) => ({
      request: i,
      messages: req.messages.map((m) => {
        const joined = m.content.map((b) => b.text).join('');
        return { role: m.role, chars: joined.length, head: joined.slice(0, 44).replace(/\n/g, ' '), sourceKeys: m.source === undefined ? null : Object.keys(m.source), hasThink: joined.includes('THINK-') };
      }),
    }));
    // 取证输出（报告用；断言在下方法）
    console.log('[P4-取证] requests =', JSON.stringify(dump));
    console.log('[P4-取证] logged =', JSON.stringify(h.logged().map((m) => ({ turn: m.turn, step: m.step, blocks: m.blocks.map((b) => (b.type === 'text' ? `text(${b.text.length})` : b.type === 'reasoning' ? `reasoning(${b.text.length})` : 'tool-call')) }))));

    assert.equal(h.wire.length, 2, '一次工具回环 = 2 请求（回执靠下一次请求可见）');
    // 结构事实：reasoning 原文不进任何请求（不重推）
    for (const req of h.wire) assert.equal(promptOf(req).includes('THINK-'), false, 'reasoning 原文不得进请求');
    // 结构事实：每个日志 assistant 消息的首块都是 reasoning（块序稳定）
    for (const m of h.logged()) if (m.reasoning !== null) assert.equal(m.blocks[0]?.type, 'reasoning', 'reasoning 必须在 content[0]');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// C1. provider-required：工具回环后 reasoning 仍在、只有一份、块序稳定、不重推
// ---------------------------------------------------------------------------

test('C1. provider-required：工具回环后 reasoning 各存一份（不丢/不重/不重推），assistant 历史仍带 source', async () => {
  const THINK_A = 'THINK-A-HEAD 先读 a.txt。THINK-A-TAIL';
  const THINK_B = 'THINK-B-HEAD AAA 到手，收尾。THINK-B-TAIL';
  const h = makeHarness({
    task: '读 a.txt 后收尾',
    files: { 'a.txt': 'AAA' },
    script: (call) => (call === 0
      ? [reasoning(THINK_A), text('先读文件。\n<tf-read path="a.txt" id="r1"/>\n'), stop()]
      : [reasoning(THINK_B), text('收尾。\n<tf-final id="f1" summary="完成：a.txt=AAA，无未完成项。"/>\n'), stop()]),
    config: { reasoningStrategy: 'provider-required' },
  });
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const logs = h.logged().filter((m) => m.reasoning !== null);
    assert.equal(logs.length, 2, `两步各一条带思考的 assistant 消息，实际 ${logs.length}`);
    assert.equal(logs[0]!.reasoning, THINK_A, '第一步的思考逐字节保留（工具回环后仍在）');
    assert.equal(logs[1]!.reasoning, THINK_B, '第二步的思考逐字节保留');
    for (const m of logs) {
      assert.equal(m.blocks.filter((b) => b.type === 'reasoning').length, 1, '每条消息只有一份 reasoning 块（不重复）');
      assert.equal(m.blocks[0]?.type, 'reasoning', 'reasoning 块序稳定在 content[0]');
    }
    // 全日志里各出现且仅出现一次（不复制到后续消息）
    const wholeLog = JSON.stringify(logs.map((m) => m.blocks));
    assert.equal(countOf(wholeLog, 'THINK-A-HEAD'), 1, '第一步思考只存一份');
    assert.equal(countOf(wholeLog, 'THINK-B-HEAD'), 1, '第二步思考只存一份');

    // 不重推：第二次请求不含上一轮思考原文，但 assistant 历史块（正文 + source）仍在
    const req2 = h.wire[1]!;
    assert.equal(promptOf(req2).includes('THINK-A-HEAD'), false, '第二次请求不得重推第一步思考');
    const assistantMsgs = req2.messages.filter((m) => m.role === 'assistant');
    assert.ok(assistantMsgs.length >= 1, '第二步请求必须带上一轮 assistant 历史（否则模型看不到自己的结论）');
    assert.ok(assistantMsgs.some((m) => m.content.map((b) => b.text).join('').includes('先读文件。')), 'assistant 历史正文保留');
    for (const m of assistantMsgs) {
      assert.equal(m.source?.kind, 'model', 'provider-required：assistant 消息必须携带 model source（宿主 forAdapter 硬要求）');
      assert.equal(m.source?.provider, 'mock', 'source.provider 必须是实时路由');
    }
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// C1b. 命令专步（无正文，只有 tf-* 命令）也不许丢思考
//   历史缺陷（本文件取证时发现并已修）：本步 prose 为空 → 走 "空内容 → assistant/attempt"
//   分支，思考整块不落盘（桌面端思考区空白、回放无据）。判据应按"content 是否为空"，
//   而 reasoning 本身是内容块。
// ---------------------------------------------------------------------------

test('C1b. 只发命令、没有正文的步骤：思考仍落成 assistant/message（不是 assistant/attempt）', async () => {
  const THINK_ONLY = 'THINK-ONLY-HEAD 我只需要读一个文件。THINK-ONLY-TAIL';
  const h = makeHarness({
    task: '读 a.txt',
    files: { 'a.txt': 'AAA' },
    script: (call) => (call === 0
      // 关键：整条流只有命令（parser 抽走后 prose 为空）
      ? [reasoning(THINK_ONLY), text('<tf-read path="a.txt" id="r1"/>'), stop()]
      : [reasoning('THINK-B'), text('收尾。\n<tf-final id="f1" summary="完成：a.txt=AAA，无未完成项。"/>'), stop()]),
  });
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const step1 = h.logged().filter((m) => m.step === 1 && m.reasoning !== null);
    assert.equal(step1.length, 1, '命令专步必须有一条承载思考的 assistant/message');
    assert.equal(step1[0]!.reasoning, THINK_ONLY, '思考逐字节落盘（不被丢弃）');
    assert.equal(step1[0]!.blocks[0]?.type, 'reasoning', '块序：thought 在 content[0]');
    const step1Attempts = h.eventTypes().filter((e) => e.type === 'assistant/attempt' && e.step === 1);
    assert.equal(step1Attempts.length, 0, '有思考时不得走空内容 attempt 分支（attempt 无 message，思考无处可放）');
    // 顺带：思考不进请求（与 C1 同一口径）
    for (const req of h.wire) assert.equal(promptOf(req).includes('THINK-ONLY-HEAD'), false, 'reasoning 原文不得进请求');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// C2. drop-stale：丢的是**过期轮的回放状态**，不是消息/正文；当前轮照样保留
// ---------------------------------------------------------------------------

const C2_SCRIPT: Script = (call) => (call === 0
  ? [reasoning('THINK-A'), text('先读文件。\n<tf-read path="a.txt" id="r1"/>\n'), stop()]
  : [reasoning('THINK-B'), text('收尾。\n<tf-final id="f1" summary="完成：a.txt=AAA，无未完成项。"/>\n'), stop()]);

test('C2. drop-stale：请求内容与 provider-required 逐字节一致（只掉回放状态，不丢消息/正文）', async () => {
  const keep = makeHarness({ task: '读 a.txt 后收尾', files: { 'a.txt': 'AAA' }, script: C2_SCRIPT, config: { reasoningStrategy: 'provider-required' } });
  const drop = makeHarness({ task: '读 a.txt 后收尾', files: { 'a.txt': 'AAA' }, script: C2_SCRIPT, config: { reasoningStrategy: 'drop-stale' } });
  try {
    assert.equal((await keep.driver.runTurn()).kind, 'completed');
    assert.equal((await drop.driver.runTurn()).kind, 'completed');
    assert.equal(drop.wire.length, keep.wire.length, '两策略请求数必须相同（策略不得改变请求次数）');
    assert.deepEqual(
      drop.wire.map((r) => r.messages),
      keep.wire.map((r) => r.messages),
      '本插件的历史块不带 replayState，故 drop-stale 的线上字节必须与 provider-required 逐字节一致（不丢消息/正文）',
    );
    // 当前轮（最后一条请求里最新一轮 assistant 历史）必须保留 source 壳，且无 replayState
    for (const req of drop.wire) {
      for (const m of req.messages) {
        if (m.role !== 'assistant') continue;
        assert.equal(m.source?.kind, 'model', 'drop-stale：source 壳必须保留（宿主硬要求）');
        assert.equal('replayState' in (m.source ?? {}), false, 'drop-stale：回放状态绝不回传');
      }
    }
    const lastAssistant = drop.wire.at(-1)!.messages.filter((m) => m.role === 'assistant').at(-1);
    assert.ok(lastAssistant !== undefined, '当前轮的 assistant 历史不得被策略丢弃');
    assert.ok(lastAssistant!.content.map((b) => b.text).join('').length > 0, '当前轮 assistant 正文非空');
  } finally {
    keep.cleanup();
    drop.cleanup();
  }
});

test('C2b. 纯函数：宿主提供 replayState 时，provider-required 原样回传、drop-stale 只剥状态（正文与 source 壳不变）', () => {
  const base: RenderMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '把 a 改成 b' },
    { role: 'assistant', content: '上一轮结论：先读 a。', source: { kind: 'model', provider: 'p', model: 'm' } },
  ];
  const withState = base.map((m) => ({ ...m, ...(m.role === 'assistant' ? { source: { ...m.source!, replayState: { thread: 't-1', thinking: 'SEG-1' } } } : {}) }));
  const kept = toWireMessages(withState, 'provider-required');
  const dropped = toWireMessages(withState, 'drop-stale');
  assert.deepEqual((kept[2]!.source as { replayState?: unknown }).replayState, { thread: 't-1', thinking: 'SEG-1' }, 'provider-required：需回放状态原样回传');
  assert.equal((dropped[2]!.source as { replayState?: unknown }).replayState, undefined, 'drop-stale：过期轮的回放状态被剥离');
  assert.deepEqual(kept[2]!.content, dropped[2]!.content, '两策略正文逐字节一致（思考轨迹的可见部分不因策略丢失）');
  assert.equal(dropped[2]!.source!.provider, 'p', 'source 壳保留（宿主 forAdapter 读 source）');
  assert.equal(dropped[2]!.source!.model, 'm');
});

// ---------------------------------------------------------------------------
// C3. 压缩/换基后：reasoning 块整块保留；请求里不得出现"静默半截"的思考轨迹
// ---------------------------------------------------------------------------

const C3_HEAD = 'P4-C3-HEAD';
const C3_TAIL = 'P4-C3-TAIL';
/** 1200 字符（> kernel/compaction 的 DEFAULT_MAX_ITEM_CHARS=900，确保摘要行确实触发头尾钳制） */
const LONG_PROSE = `${C3_HEAD} ${'正文'.repeat(560)}\n${C3_TAIL}`;
const BIG_FILE = `${'x'.repeat(3000)}\n${'y'.repeat(3000)}`;

test('C3. 压缩换基后：reasoning 块不被切成半截；可见轨迹要么完整、要么带显式省略标注', async () => {
  const h = makeHarness({
    task: '读 a.txt 与 b.txt，然后收尾',
    files: { 'a.txt': BIG_FILE, 'b.txt': BIG_FILE },
    // 4 步读大文件触发 maxInputTokens 压缩，最后一步收尾
    script: (n) => (n < 4
      ? [reasoning(`THINK-${n}-HEAD 第${n}步的思考。THINK-${n}-TAIL`), text(`${LONG_PROSE}\n<tf-read path="${n % 2 === 0 ? 'a.txt' : 'b.txt'}" id="r${n}"/>\n`), stop()]
      : [reasoning('THINK-4'), text('收尾。\n<tf-final id="f1" summary="完成：a/b 都读完，无未完成项。"/>\n'), stop()]),
    config: {
      // 0.5.4（P6）：协议 flow 段追加 tf-batch 要点（+399 字符 ≈ +100 tokens/请求前缀），
      // 前缀下限估算随之抬升——5600 已低于 3×前缀（会被预算下限保护拒启动），同步上调。
      maxInputTokens: 7500, compaction: { mode: "fixed", highWater: 0.63, lowWater: 0.45 }, surfaceCompaction: true, keepRecent: 1, maxSummaryChars: 4000,
      maxReadChars: 8000, peekIndex: false, effectElision: false, stateDigest: false,
    },
  });
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    // 前置条件：确实发生了压缩换基
    const compactions = h.driver.snapshot().records.filter((r) => r.kind === 'fault' && (r as { fault?: string }).fault === 'compaction');
    assert.ok(compactions.length > 0, '前置条件：本次运行必须真的触发压缩（否则 C3 无意义）');

    // (1) 会话日志里的 reasoning 块整块保留：逐字节、块序、每步一份
    const thoughtLogs = h.logged().filter((m) => m.reasoning !== null);
    assert.equal(thoughtLogs.length, 5, `5 步各一条思考消息，实际 ${thoughtLogs.length}`);
    for (let i = 0; i < 4; i += 1) {
      const m = thoughtLogs.find((x) => x.step === i + 1)!;
      assert.equal(m.reasoning, `THINK-${i}-HEAD 第${i}步的思考。THINK-${i}-TAIL`, `第${i + 1}步思考必须逐字节完整（压缩不得改写会话日志）`);
      assert.equal(m.blocks[0]?.type, 'reasoning', '块序稳定');
    }

    // (2) 请求侧不出现"静默半截"：含 HEAD 的块必须同时含 TAIL，或带显式截断标注
    let sawSummary = false;
    for (const [i, req] of h.wire.entries()) {
      for (const m of req.messages) {
        const body = m.content.map((b) => b.text).join('');
        if (body.includes(C3_HEAD) && !body.includes(C3_TAIL)) {
          assert.ok(
            body.includes('（省略') || body.includes('（截断'),
            `请求 #${i} 的 ${m.role} 块含思考轨迹头部却无尾部、也无显式省略标注（静默半截）：${body.slice(0, 200)}`,
          );
        }
        if (body.startsWith('[tf-stream:summary]')) {
          sawSummary = true;
          // 0.7.0 attention 摘录摘要：证据按相关性抽取；整块轨迹不完整时必须带省略标注（由上方分支约束）。
          assert.ok(body.length > 40, '摘要块必须带可读证据（非空壳）');
        }
      }
    }
    assert.equal(sawSummary, true, '压缩产物 [tf-stream:summary] 必须进入后续请求（换基对模型可见）');
    // (3) 换基对模型可见
    assert.ok(h.wire.some((r) => promptOf(r).includes('[tf-stream:context-rebased]')), '压缩换基必须有模型可见的一行');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// C4. 两段 reasoning 必须拼接而不是覆盖；注入工具结果不清空 prose / 思考累积
// ---------------------------------------------------------------------------

test('C4. reasoning → 命令 → reasoning：同 index 拼接、跨请求互不覆盖、prose 不被注入清空', async () => {
  const h = makeHarness({
    task: '读 a.txt 后收尾',
    files: { 'a.txt': 'AAA' },
    script: (call) => {
      if (call === 0) {
        return [reasoning('SEG-A1 '), text('SAY-ONE\n<tf-read path="a.txt" id="r1"/>\n'), reasoning('SEG-A2'), stop()];
      }
      if (call === 1) {
        // 命令之后再吐出第二段思考：必须与第一段拼接（同一 index → 无缝续写）
        return [reasoning('SEG-B1 '), text('SAY-TWO\n'), reasoning('SEG-B2'), text('SAY-THREE\n<tf-read path="a.txt" id="r2"/>\n'), stop()];
      }
      return [reasoning('SEG-C1'), text('收尾。\n<tf-final id="f1" summary="完成：a.txt=AAA，无未完成项。"/>\n'), stop()];
    },
  });
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const steps = h.logged().filter((m) => m.reasoning !== null);
    assert.equal(steps.length, 3, '三步各一条思考消息');

    // 第一段：命令前后的两截 reasoning 拼接（覆盖会只剩 SEG-A2）
    assert.equal(steps[0]!.reasoning, 'SEG-A1 SEG-A2', '同 index 的 reasoning 必须拼接而不是覆盖');
    assert.ok(steps[0]!.text.includes('SAY-ONE'), '同一条流里命令前的正文保留');

    // 第二段：reasoning → text → reasoning → text，两段都在、顺序不乱
    assert.equal(steps[1]!.reasoning, 'SEG-B1 SEG-B2', '命令之间插入的 thinking 必须续写在同一条消息里');
    assert.ok(steps[1]!.text.includes('SAY-TWO') && steps[1]!.text.includes('SAY-THREE'), '注入工具结果/命令不得清空已累积的 prose');
    assert.ok(steps[1]!.text.indexOf('SAY-TWO') < steps[1]!.text.indexOf('SAY-THREE'), 'prose 顺序必须与到达序一致');

    // 第三段：新请求的思考不覆盖也不继承前面的
    assert.equal(steps[2]!.reasoning, 'SEG-C1', '新请求的思考独立落盘（不继承、不覆盖）');
    assert.equal(h.logged().filter((m) => m.reasoning === 'SEG-A1 SEG-A2').length, 1, '第一段思考在后续请求后仍完好');

    // 不同 index 的思考块按到达序分段（用换行分隔），两段都不丢
    const seg = makeHarness({
      task: '分段思考后收尾',
      script: () => [reasoning('IDX0-A', 0), text('想一想。\n'), reasoning('IDX2-B', 2), text('收尾。\n<tf-final id="f1" summary="完成：分段思考已记录，无未完成项。"/>\n'), stop()],
    });
    try {
      assert.equal((await seg.driver.runTurn()).kind, 'completed');
      const segThought = seg.logged().find((m) => m.reasoning !== null);
      assert.equal(segThought?.reasoning, 'IDX0-A\nIDX2-B', '不同 index 的思考按到达序分段拼接（不丢段）');
    } finally {
      seg.cleanup();
    }
  } finally {
    h.cleanup();
  }
});
