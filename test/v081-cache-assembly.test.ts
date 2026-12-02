// test/v081-cache-assembly.test.ts —— 0.5.4 / P7d：缓存感知装配（cacheAwareAssembly）
//
// 覆盖（plan §3-P7d 验收 + 对照组纪律）：
//   1. 漂移闸：kernel/tail-order.ts 层 0/1 前缀集合 ≡ loop.ts DURABLE_TAIL_PREFIXES
//      （durable 前置性是转正不破前缀的前提——两边任何一侧漂移都挡住）；
//   2. 开启时：注入尾块按「稳定 → 易变」分层——层 0（观测/合并块）先于层 1（peek/结果/计划），
//      层 2（错误/交互）最后；同层保序（装配顺序的会话内规则恒定）；
//   3. 相邻请求公共前缀：开启 ≥ 关闭（可测断言，逐字符）；
//   4. 前缀单调：开启时下一请求以上一请求全文为字节前缀（无瞬态夹层，断言 startsWith）；
//   5. 关闭时：尾块序 = v0.4.0 二分现状（durable 前置 + 组内注入相对顺序保持，逐字节）；
//   6. 对照组：验收 2 的关键断言（层 0 先于层 1）在"还原旧行为"（开关关）的副本上必须失败
//      ——旧行为保持注入相对顺序（层 1 先声明则层 1 在前）。
//
// 差异化场景：同请求内先声明 tf-peek（层 1）后声明 tf-batch（层 0 批量观测块）——
// 注入序（sec3 按命令声明序）= [peek, batch]，开启后重排为 [batch, peek]；
// 关闭（现状二分）保持 [peek, batch]。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim, DURABLE_TAIL_PREFIXES } from '../src/entry/loop.ts';
import type { DriverPorts, StreamChunkLike, StreamDriverConfig, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';
import { orderTailBlocksForCache, tailBlockTier, durableTierPrefixes, TAIL_TIER_VOLATILE } from '../src/kernel/tail-order.ts';

type Chunk = StreamChunkLike;
const text = (t: string): Chunk => ({ type: 'text-delta', index: 0, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;
const say = (t: string): readonly Chunk[] => [text(`${t}\n`), stop()];
type Script = (call: number) => Iterable<Chunk> | AsyncIterable<Chunk>;
async function* toAsync(source: Iterable<Chunk> | AsyncIterable<Chunk>): AsyncGenerator<Chunk> {
  for await (const chunk of source as AsyncIterable<Chunk>) yield chunk;
}

interface Harness {
  driver: SingleStreamDriver;
  prompts: string[];
  cleanup: () => void;
}

function makeHarness(opts: { task: string; script: Script; config?: Partial<StreamDriverConfig> }): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-p7d-cache-'));
  for (const [rel, content] of Object.entries({ 'a.txt': 'A1\nA2\nA3\n', 'b.txt': 'B1\nB2\n' })) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
  }
  const prompts: string[] = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      prompts.push(
        options.messages
          .filter((m) => m.role !== 'system')
          .map((m) => m.content.map((b) => b.text ?? '').join(''))
          .join('\n'),
      );
      const source = opts.script(call);
      call += 1;
      return normalizeStreamShim(toAsync(source) as never) as AsyncIterable<Chunk>;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => {
      await Promise.resolve();
      return {
        results: input.calls.map((c) => {
          const args = JSON.parse(c.arguments) as Record<string, unknown>;
          if (c.name === 'read') {
            try {
              return { callId: c.id, result: { content: [{ type: 'text', text: readFileSync(join(root, String(args['file_path'] ?? '')), 'utf8') }], isError: false } };
            } catch (error) {
              return { callId: c.id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
            }
          }
          return { callId: c.id, result: { content: [{ type: 'text', text: `ok:${c.name}` }], isError: false } };
        }),
      };
    },
    events: {
      turnStart: () => undefined,
      stepStart: () => undefined,
      stepEnd: () => undefined,
      turnEnd: () => undefined,
      assistantMessage: () => ({ eventType: 'assistant/message', seq: 0 }),
      toolLog: () => undefined,
      finalAnswer: () => undefined,
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock',
    model: 'mock',
    projectDir: root,
    requireFinal: true,
    streamIdleTimeoutMs: 30_000,
    ...opts.config,
  });
  driver.pushUserTask(opts.task);
  return { driver, prompts, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** 差异化脚本：r1 全量读 → （peek 先声明 + tf-batch 后声明）→ final。
 *  注入序（现状 sec3 按声明序）= [peek(层1), batch(层0)]；开启后应为 [batch, peek]。 */
const SCRIPT: Script = (call) => {
  if (call === 0) return say('<tf-read path="a.txt" id="r1"/>');
  if (call === 1) {
    return say('<tf-peek handle="obs:read:r1@v1" from_line="1" to_line="2" id="p1"/>\n<tf-batch id="b1">{"ops":[{"tool":"tf-read","path":"b.txt"}]}</tf-batch>');
  }
  return say('<tf-final id="f1" summary="装配核对完成"/>');
};

const FINAL_REQ = 2; // req3（第 3 个请求）承载差异化尾块

/** 逐字符公共前缀长度（相邻请求公共前缀的可测口径）。 */
function commonPrefixLength(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i += 1;
  return i;
}

// ---------------------------------------------------------------- 漂移闸 + 验收 2

describe('P7d 漂移闸：层 0/1 前缀 ≡ DURABLE_TAIL_PREFIXES', () => {
  it('集合等价：durableTierPrefixes() 与 loop.ts DURABLE_TAIL_PREFIXES 逐一对应', () => {
    assert.deepEqual([...durableTierPrefixes()].sort(), [...DURABLE_TAIL_PREFIXES].sort());
  });

  it('双向判定等价：层号 < 2 ⟺ 命中某条 durable 前缀（任何一侧漂移都让本测变红）', () => {
    const samples = [
      '[tf-stream:observation handle=h key=k]\nx',
      '[tf-stream:observation batch=b1 ops=1 ok=1]\nx',
      '[tf-stream:receipt handle=h receipt=1]',
      '[tf-stream:peek handle=h lines=1-2]\nx',
      '[tf-stream:tool-result callId=c tool=t] x',
      '[tf-stream:replay id=r name=tf-read]',
      '[tf-stream:plan rev=1] x',
      // 非 durable：必须层 2
      '[tf-stream:error id=x cmd=tf-read] e',
      '[tf-stream:nudge] n',
      '[tf-stream:closeout attempt=1] c',
      '[tf-stream:degraded] d',
      '[tf-stream:changes id=ch1] c',
      'digest line',
      '',
    ];
    for (const content of samples) {
      const durable = DURABLE_TAIL_PREFIXES.some((p) => content.startsWith(p));
      assert.equal(tailBlockTier(content) < TAIL_TIER_VOLATILE, durable, `层判定与 durable 判定必须等价: ${JSON.stringify(content.slice(0, 40))}`);
    }
  });
});

describe('P7d 验收 2 + 6：开启 = 稳定→易变分层；关闭 = 现状保序（对照组）', () => {
  it('开启（默认）：批量观测块（层 0）先于 peek 块（层 1）；错误/交互块最后', async () => {
    const h = makeHarness({ task: '缓存感知装配', script: SCRIPT });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed', JSON.stringify(reason));
      const req3 = h.prompts[FINAL_REQ] ?? '';
      const batchAt = req3.indexOf('[tf-stream:observation batch=b1 ops=1 ok=1]');
      const peekAt = req3.indexOf('[tf-stream:peek handle=obs:read:r1@v1 lines=1-2]');
      assert.ok(batchAt >= 0 && peekAt >= 0, `两类块都在：\n${req3.slice(-1500)}`);
      assert.ok(batchAt < peekAt, `层 0（batch@${batchAt}）必须先于层 1（peek@${peekAt}）——稳定→易变`);
    } finally {
      h.cleanup();
    }
  });

  it('对照组：关闭（cacheAwareAssembly=false）保持注入相对顺序——验收 2 的断言在此副本必红', async () => {
    const h = makeHarness({ task: '现状二分', script: SCRIPT, config: { cacheAwareAssembly: false } });
    try {
      await h.driver.runTurn();
      const req3 = h.prompts[FINAL_REQ] ?? '';
      const batchAt = req3.indexOf('[tf-stream:observation batch=b1 ops=1 ok=1]');
      const peekAt = req3.indexOf('[tf-stream:peek handle=obs:read:r1@v1 lines=1-2]');
      assert.ok(batchAt >= 0 && peekAt >= 0);
      // 旧行为（v0.4.0 二分）：durable 前置、组内保序 → peek（先声明）在 batch 前。
      // 若把开启态的关键断言（batchAt < peekAt）套在本副本上即为假——对照成立。
      assert.ok(peekAt < batchAt, `现状：注入相对顺序保持（peek@${peekAt} < batch@${batchAt}）`);
    } finally {
      h.cleanup();
    }
  });

  it('开与关产生不同请求文本（开关不是摆设）；同层内相对顺序不受影响', async () => {
    const on = makeHarness({ task: '装配开关对比', script: SCRIPT });
    const off = makeHarness({ task: '装配开关对比', script: SCRIPT, config: { cacheAwareAssembly: false } });
    try {
      await on.driver.runTurn();
      await off.driver.runTurn();
      assert.equal(on.prompts.length, off.prompts.length);
      for (let i = 0; i < FINAL_REQ; i++) {
        assert.equal(on.prompts[i], off.prompts[i], `请求 ${i + 1} 无差异化尾块，开与关必须逐字节一致`);
      }
      assert.notEqual(on.prompts[FINAL_REQ], off.prompts[FINAL_REQ], '差异化请求：开与关必须不同（若相同则排序未生效）');
      // 关闭态 = 现状的字节快照（尾序 peek 在前）：钉死回归基线
      const offReq3 = off.prompts[FINAL_REQ] ?? '';
      const peekAt = offReq3.indexOf('[tf-stream:peek handle=obs:read:r1@v1 lines=1-2]');
      const batchAt = offReq3.indexOf('[tf-stream:observation batch=b1 ops=1 ok=1]');
      assert.equal(peekAt < batchAt, true, '关闭态快照：peek 先于 batch（现状）');
    } finally {
      on.cleanup();
      off.cleanup();
    }
  });
});

describe('P7d 验收 1 + 3：相邻请求公共前缀（开启 ≥ 关闭）与前缀单调', () => {
  it('开启：相邻请求公共前缀长度 ≥ 关闭时（逐字符）', async () => {
    const on = makeHarness({ task: '前缀对比', script: SCRIPT });
    const off = makeHarness({ task: '前缀对比', script: SCRIPT, config: { cacheAwareAssembly: false } });
    try {
      await on.driver.runTurn();
      await off.driver.runTurn();
      assert.ok(on.prompts.length >= 3 && off.prompts.length >= 3);
      const onPrefix = commonPrefixLength(on.prompts[1] ?? '', on.prompts[2] ?? '');
      const offPrefix = commonPrefixLength(off.prompts[1] ?? '', off.prompts[2] ?? '');
      assert.ok(onPrefix >= offPrefix, `开启 ${onPrefix} ≥ 关闭 ${offPrefix}（相邻请求公共前缀）`);
      // 两组会话的请求 2 完全一致（差异只在请求 3 的尾块序）——前缀比较在同一基准上进行
      assert.equal(on.prompts[1], off.prompts[1]);
    } finally {
      on.cleanup();
      off.cleanup();
    }
  });

  it('开启：前缀单调——下一请求以上一请求全文为字节前缀（无瞬态夹层）', async () => {
    const h = makeHarness({ task: '前缀单调', script: SCRIPT });
    try {
      await h.driver.runTurn();
      const prompts = h.prompts;
      assert.ok(prompts.length >= 3);
      assert.ok(prompts[1]!.length > 0);
      assert.ok(prompts[2]!.startsWith(prompts[1]!), 'req3 ⊇ req2（请求 2 尾块全部 durable，转正后逐字节出现在请求 3 同位置）');
      assert.ok(prompts[3] === undefined || prompts[3]!.startsWith(prompts[2]!), 'req4 ⊇ req3（如有）');
    } finally {
      h.cleanup();
    }
  });
});

describe('P7d：orderTailBlocksForCache 接线冒烟（排序规则会话内恒定）', () => {
  it('同层保序 + 层间分层在混合输入下成立（内核函数级回归）', () => {
    const out = orderTailBlocksForCache([
      { role: 'user', content: '[tf-stream:error id=x cmd=tf-bash] e' },
      { role: 'user', content: '[tf-stream:peek handle=o lines=1-2]\np' },
      { role: 'user', content: '[tf-stream:observation handle=o1 key=k]\nobs1' },
      { role: 'user', content: '[tf-stream:observation batch=b1 ops=1 ok=1]\nobs2' },
      { role: 'user', content: '[tf-stream:nudge] n' },
    ]);
    assert.deepEqual(out.map((b) => tailBlockTier(b.content)), [0, 0, 1, 2, 2], '层号序列 = 稳定→易变');
    assert.deepEqual(
      out.filter((b) => tailBlockTier(b.content) === 0).map((b) => b.content.startsWith('[tf-stream:observation handle=o1') ? 'obs1' : 'obs2'),
      ['obs1', 'obs2'],
      '同层（层 0）保持注入相对顺序',
    );
  });
});
