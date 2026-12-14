// test/v062-r4-thinking.test.ts —— 0.6.2 第四轮：思考链显示 / 回合内续接
//
// 真机现象（用户反馈）：
//   1. 桌面端思考链显示不完整/前后错乱：插件在流中工具派发前把实时 attempt 以
//      abandoned 收束，之后**不再开 attempt**——工具调用之后的思考 delta 全部被丢弃；
//      流末 assistant/message 又带着整段思考重出现（重复/错序）。
//   2. 同一回合内连续两次请求"几乎从头开始思考"：工具专步（正文为空）只在追加区留下
//      user 角色的 `[tf-stream:step]` 回执，整个回合没有任何 assistant 轮次——模型看到
//      "用户任务 + 一串用户角色的工具回执"，只能重新理解任务。
//
// 本文件钉住修复后的两条不变量：
//   A. 追加区里每个有操作的步都至少有一个 assistant 轮次（无正文时动作摘要挂
//      assistant 角色；块数不变，压缩/降冷布局不受影响）。
//   B. 实时帧在流中派发处以 **committed** 收束到广告消息（承载本段思考+正文），
//      后续思考惰性开新 attempt；流末消息只带未落盘的尾部——思考链完整、按序、不重复。
//      无 emitHostEvent 的 headless 路径不做分段，思考仍整段落进流末消息（不丢）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver, createSessionEventWriter, normalizeStreamShim } from '../src/entry/loop.ts';
import type {
  DriverPorts,
  StreamChunkLike,
  StreamDriverConfig,
  StreamRequestOptions,
  ToolBatchInputLike,
  ToolBatchResultLike,
} from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;
const reasoning = (text: string, index = 0): Chunk => ({ type: 'reasoning-delta', index, text }) as Chunk;
const text = (t: string, index = 1): Chunk => ({ type: 'text-delta', index, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;

interface EventRow {
  type: string;
  seq: number;
  data?: { turn?: number; step?: number; message?: { content?: Array<{ type: string; text?: string; id?: string; name?: string }> } };
}

interface FrameRow {
  type: string;
  attemptId?: string;
  revision: number;
  turn?: number;
  step?: number;
  index?: number;
  outcome?: { kind: string; eventType?: string; seq?: number };
  chunk?: { type: string; text: string };
}

function harness(opts: {
  chunks: Chunk[] | ((call: number) => Chunk[]);
  frames?: boolean;
  config?: Partial<StreamDriverConfig>;
}) {
  const root = mkdtempSync(join(tmpdir(), 'tf-r4-'));
  writeFileSync(join(root, 'a.txt'), 'AAA', 'utf8');
  const events: EventRow[] = [];
  let seqCounter = 0;
  const session = {
    id: 's-r4',
    header: { id: 's-r4' },
    append(type: string, data: unknown) {
      seqCounter += 1;
      events.push({ type, seq: seqCounter, data: data as EventRow['data'] });
      return { seq: seqCounter };
    },
    snapshotEvents: () => events,
  };
  const frames: FrameRow[] = [];
  const wire: StreamRequestOptions[] = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      wire.push(options);
      const list = typeof opts.chunks === 'function' ? opts.chunks(call++) : opts.chunks;
      return normalizeStreamShim((async function* () { for (const c of list) yield c; })());
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => ({
        callId: c.id,
        result: { content: [{ type: 'text', text: `RESULT-OF-${c.name}` }], isError: false },
      })),
    }),
    // events 由 createSessionEventWriter 提供，保持与真实宿主同一套形状
    ...(opts.frames === false ? {} : {
      emitHostEvent: (_event: string, payload: unknown) => {
        frames.push((payload as { frame: FrameRow }).frame);
      },
    }),
  };
  ports.events = createSessionEventWriter(session, () => ({ kind: 'model', provider: 'mock', model: 'mock-r4' }));
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock', model: 'mock-r4', projectDir: root,
    finalCheck: false, writeReceiptReentry: false,
    ...opts.config,
  });
  driver.setIdentity('s-r4', 't');
  driver.setAgent({ session, id: 'agent-r4' });
  driver.pushUserTask('按步骤执行后收尾');
  return {
    driver, wire, events, frames,
    logged: () => events.filter((e) => e.type === 'assistant/message'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function requestText(r: StreamRequestOptions): string {
  return r.messages.map((m) => m.content.map((b) => b.text).join('')).join('\n');
}

// ---------------------------------------------------------------- A. 追加区里的 assistant 轮次

test('A1. 工具专步（正文为空）：落中性 assistant 正文，下一请求不再只有 user 回合', async () => {
  const h = harness({
    chunks: [
      reasoning('R1 先读 a.txt。'),
      text('<tf-read path="a.txt" id="r1"/>\n<tf-write path="b.txt" id="w1">B</tf-write>\n'),
      text('<tf-final id="f1" summary="done"/>\n'),
      stop(),
    ],
  });
  try {
    assert.equal((await h.driver.runTurn()).kind, 'completed');
    assert.ok(h.wire.length >= 2, '工具回环至少两步（首请求 + 重入请求）');
    const req2 = h.wire[1]!;
    const roles = req2.messages.map((m) => m.role);
    assert.ok(roles.includes('assistant'), '第二步请求必须带 assistant 历史（旧实现只有 user 角色）');
    const assistantTexts = req2.messages.filter((m) => m.role === 'assistant').map((m) => m.content.map((b) => b.text).join(''));
    assert.ok(assistantTexts.some((t) => t.includes('（已执行上一步命令')), '空正文步落一条中性 assistant 正文（保住 assistant 轮次）');
    const userStep = req2.messages.filter((m) => m.role === 'user').map((m) => m.content.map((b) => b.text).join(''));
    assert.ok(!requestText(req2).includes('（内部动作记录：第 1 步）'), 'v0.6.3：空正文步不再重复落回执明细（无模板可续写）');
    assert.ok(!userStep.some((t) => t.includes('【系统自动记录 · 第 1 步工具回执')), '动作摘要不得再以 user 角色出现（会造成"没有助手轮次"）');
    // 思考原文仍不进请求（v077 既定契约）
    assert.ok(!requestText(req2).includes('R1 先读 a.txt。'), 'reasoning 原文不回放进请求');
  } finally {
    h.cleanup();
  }
});

test('A2. 有正文的步：正文 + user 角色动作摘要（保持块数与原语义）', async () => {
  const h = harness({
    chunks: [
      reasoning('R1'),
      text('我先读取 a.txt。\n<tf-read path="a.txt" id="r1"/>\n'),
      text('<tf-final id="f1" summary="done"/>\n'),
      stop(),
    ],
  });
  try {
    assert.equal((await h.driver.runTurn()).kind, 'completed');
    const req2 = h.wire[1]!;
    const asAssistant = req2.messages.filter((m) => m.role === 'assistant').map((m) => m.content.map((b) => b.text).join(''));
    const asUser = req2.messages.filter((m) => m.role === 'user').map((m) => m.content.map((b) => b.text).join(''));
    assert.ok(asAssistant.some((t) => t.includes('我先读取 a.txt。')), '正文仍在 assistant 轮次');
    assert.ok(asUser.some((t) => t.includes('（内部动作记录：第 1 步）')), '有正文时动作摘要保持 user 角色（v0.6.3 中性块头）');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- B. 实时帧分段

test('B1. 流中两次工具派发：每次 committed 收束到广告消息，后续思考开新 attempt，思考各一份', async () => {
  const h = harness({
    chunks: (call) => (call === 0
      ? [
          reasoning('T1-HEAD 先读。'),
          text('先说一句。\n<tf-read path="a.txt" id="r1"/>\n'),
          reasoning('T2-HEAD 再写。'),
          text('<tf-write path="b.txt" id="w1">B</tf-write>\n'),
          reasoning('T3-HEAD 收尾。'),
          stop(),
        ]
      : [reasoning('T4-HEAD 第二步。'), text('<tf-final id="f1" summary="done"/>\n'), stop()]),
  });
  try {
    assert.equal((await h.driver.runTurn()).kind, 'completed');
    // 只看第 1 步：三次 attempt（T1 段 → 广告1；T2 段 → 广告2；T3 段 → 流末消息）
    const step1Starts = h.frames.filter((f) => f.type === 'start' && f.step === 1);
    const step1Ends = h.frames.filter((f) => f.type === 'end' && h.frames.find((s) => s.attemptId === f.attemptId && s.step === 1) !== undefined);
    assert.equal(step1Starts.length, 3, '每次派发后思考 delta 都开新 attempt（旧的丢弃行为已修）');
    assert.equal(step1Ends.length, 3, '每个 attempt 都有收束帧');
    for (const e of step1Ends) assert.equal(e.outcome?.kind, 'committed', '三段都有 durable 结算，必须 committed');
    const step1Ids = step1Starts.map((s) => s.attemptId);
    assert.deepEqual(step1Ids, [...new Set(step1Ids)], 'attemptId 逐段唯一');
    // 各段 chunk 按发生顺序挂在各自 attempt 下
    const chunksByAttempt = new Map<string, string[]>();
    for (const f of h.frames) {
      if (f.type !== 'chunk' || f.attemptId === undefined || !step1Ids.includes(f.attemptId)) continue;
      const arr = chunksByAttempt.get(f.attemptId) ?? [];
      arr.push(f.chunk?.text ?? '');
      chunksByAttempt.set(f.attemptId, arr);
    }
    assert.deepEqual([...chunksByAttempt.values()].map((a) => a.join('')), ['T1-HEAD 先读。先说一句。\n', '\nT2-HEAD 再写。', '\nT3-HEAD 收尾。']);
    // 会话日志：思考各出现且仅出现一次（旧实现流末整段重发 → 重复）
    const all = JSON.stringify(h.logged().map((m) => m.data?.message?.content));
    for (const tag of ['T1-HEAD', 'T2-HEAD', 'T3-HEAD']) {
      assert.equal(all.split(tag).length - 1, 1, `${tag} 在会话日志里必须恰好一份`);
    }
    // 广告消息确实承载了对应思考（committed 结算指向真实消息）
    const seqs = step1Ends.map((e) => e.outcome?.seq);
    const bySeq = new Map(h.logged().map((m) => [m.seq, m.data?.message?.content ?? []]));
    const ad1 = bySeq.get(seqs[0]!) ?? [];
    const ad2 = bySeq.get(seqs[1]!) ?? [];
    assert.equal(ad1.find((b) => b.type === 'reasoning')?.text, 'T1-HEAD 先读。');
    assert.equal(ad1.find((b) => b.type === 'text')?.text, '先说一句。');
    assert.ok(ad1.some((b) => b.type === 'tool-call'), '广告1带 tool-call（v4 生命周期）');
    assert.equal(ad2.find((b) => b.type === 'reasoning')?.text, 'T2-HEAD 再写。');
    assert.ok(ad2.some((b) => b.type === 'tool-call'), '广告2带 tool-call');
    const finalBlocks = bySeq.get(seqs[2]!) ?? [];
    assert.equal(finalBlocks.find((b) => b.type === 'reasoning')?.text, 'T3-HEAD 收尾。', '流末只带未落盘的尾部');
  } finally {
    h.cleanup();
  }
});

test('B2. headless（无 emitHostEvent）：不做分段，思考整段落在流末消息且只一份', async () => {
  const h = harness({
    frames: false,
    chunks: (call) => (call === 0
      ? [
          reasoning('T1-HEAD。'),
          text('<tf-read path="a.txt" id="r1"/>\n'),
          reasoning('T2-TAIL。', 2),
          stop(),
        ]
      : [reasoning('T3-HEAD。'), text('<tf-final id="f1" summary="done"/>\n'), stop()]),
  });
  try {
    assert.equal((await h.driver.runTurn()).kind, 'completed');
    const step1 = h.logged().filter((m) => m.data?.step === 1
      && (m.data?.message?.content ?? []).some((b) => b.type === 'reasoning'));
    assert.equal(step1.length, 1, 'headless：整步思考一条消息（不因分段而丢）');
    assert.equal(
      step1[0]!.data!.message!.content!.find((b) => b.type === 'reasoning')?.text,
      'T1-HEAD。\nT2-TAIL。',
      '整段思考逐段拼接（同 index 拼接 + 跨 index 换行）',
    );
  } finally {
    h.cleanup();
  }
});
