// test/v080-projection.test.ts —— 0.5.4 / P7c：投影 DSL 协议化（tf-read / tf-peek 的命令属性）
//
// 覆盖（plan-v0.5.4-thinkflow-core.md §3-P7c 验收 + 对照组纪律）：
//   1. select（字面 + re:）只回命中行，非命中行不出现；
//   2. count 只回数字；
//   3. head 前 N 行生效；
//   4. lines 行段生效（tf-read：投影算子接管；tf-peek：from_line/to_line 行段读取语义不变）；
//   5. tf-peek 的 select / head 生效（投影在结果进入注入面前应用）；
//   6. 观测台账不 corrupt：投影后 tf-peek 仍能取回**原文**（句柄语义不变）；
//   7. 开关回退：projection: { enabled: false } → 同一脚本 + 同属性，请求文本与"无属性基线"
//      逐字节一致（回退点）；
//   8. 非法 `re:` 正则 → 命令级结构化失败（bad-select-regex，失败可见，不变量 3）；
//   9. 对照组：验收 1 的关键断言（非命中行不出现）在"还原旧行为"（开关关）的副本上必须失败。
//
// 口径：复用 kernel/tool-batch.ts 的 projectOutput（与 tf-batch 同一算子、同一固定次序
// lines → select → head → count），不重写第二份投影逻辑。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type { DriverPorts, StreamChunkLike, StreamDriverConfig, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;
const text = (t: string): Chunk => ({ type: 'text-delta', index: 0, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;
const say = (t: string): readonly Chunk[] => [text(`${t}\n`), stop()];
type Script = (call: number) => Iterable<Chunk> | AsyncIterable<Chunk>;
async function* toAsync(source: Iterable<Chunk> | AsyncIterable<Chunk>): AsyncGenerator<Chunk> {
  for await (const chunk of source as AsyncIterable<Chunk>) yield chunk;
}

const FILE_A = [
  'l1 normal',
  'l2 ERROR alpha',
  'l3 normal',
  'l4 ERROR beta',
  'l5 tail',
].join('\n');

interface Harness {
  driver: SingleStreamDriver;
  prompts: string[];
  cleanup: () => void;
}

function makeHarness(opts: { task: string; script: Script; config?: Partial<StreamDriverConfig>; fileA?: string }): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-p7c-projection-'));
  const fileA = join(root, 'a.txt');
  mkdirSync(dirname(fileA), { recursive: true });
  writeFileSync(fileA, opts.fileA ?? FILE_A, 'utf8');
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

const FINAL = '<tf-final id="f1" summary="投影核对完成"/>';

describe('P7c 验收 1：select 只回命中行（字面 + re:）', () => {
  it('select="ERROR"：只回命中行，非命中行不出现', async () => {
    const h = makeHarness({
      task: '投影读',
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1" select="ERROR"/>') : say(FINAL)),
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed', JSON.stringify(reason));
      const req2 = h.prompts[1] ?? '';
      assert.ok(req2.includes('l2 ERROR alpha'), `命中行 1：\n${req2.slice(-1200)}`);
      assert.ok(req2.includes('l4 ERROR beta'), '命中行 2');
      assert.ok(!req2.includes('l1 normal'), '非命中行不得出现');
      assert.ok(!req2.includes('l3 normal'), '非命中行不得出现');
      assert.ok(!req2.includes('l5 tail'), '非命中行不得出现');
      assert.ok(req2.includes('[tf-stream:observation handle=obs:read:r1@v1'), '观测块形态不变（handle 句柄仍在）');
    } finally {
      h.cleanup();
    }
  });

  it('select="re:beta"：re: 前缀正则生效，未命中行不出现', async () => {
    const h = makeHarness({
      task: '正则投影读',
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1" select="re:beta"/>') : say(FINAL)),
    });
    try {
      await h.driver.runTurn();
      const req2 = h.prompts[1] ?? '';
      assert.ok(req2.includes('l4 ERROR beta'), 're: 命中行');
      assert.ok(!req2.includes('l2 ERROR alpha'), 're: 未命中行不出现');
      assert.ok(!req2.includes('l1 normal'), 're: 未命中行不出现');
    } finally {
      h.cleanup();
    }
  });
});

describe('P7c 验收 2：count 只回数字', () => {
  it('count="true"：观测块正文 = 纯数字（2 个 ERROR 行）；与 select 组合 = 命中数', async () => {
    const h = makeHarness({
      task: '计数读',
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1" select="ERROR" count="true"/>') : say(FINAL)),
    });
    try {
      await h.driver.runTurn();
      const req2 = h.prompts[1] ?? '';
      // 块正文恰为数字：[tf-stream:observation handle=...]\n2\n（细节用 ...
      assert.match(req2, /\[tf-stream:observation handle=obs:read:r1@v1[^\]]*\]\n2\n（细节用 tf-peek/, `count 只回数字：\n${req2.slice(req2.indexOf('[tf-stream:observation'), req2.indexOf('[tf-stream:observation') + 300)}`);
      assert.ok(!req2.includes('l2 ERROR alpha'), 'count 形态不回正文行');
    } finally {
      h.cleanup();
    }
  });

  it('count 单独声明（无 select）= 全部行数（与 tf-batch 投影口径一致）', async () => {
    const h = makeHarness({
      task: '计数读',
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1" count="true"/>') : say(FINAL)),
    });
    try {
      await h.driver.runTurn();
      const req2 = h.prompts[1] ?? '';
      assert.match(req2, /\[tf-stream:observation handle=obs:read:r1@v1[^\]]*\]\n5\n（细节用 tf-peek/, '5 行文件 → 纯数字 5');
    } finally {
      h.cleanup();
    }
  });
});

describe('P7c 验收 3：head 前 N 行生效', () => {
  it('head="2"：只回前 2 行，第 3 行起不出现', async () => {
    const h = makeHarness({
      task: '头部投影读',
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1" head="2"/>') : say(FINAL)),
    });
    try {
      await h.driver.runTurn();
      const req2 = h.prompts[1] ?? '';
      assert.ok(req2.includes('l1 normal'), '第 1 行');
      assert.ok(req2.includes('l2 ERROR alpha'), '第 2 行');
      assert.ok(!req2.includes('l3 normal'), 'head 之后的行不出现');
      assert.ok(!req2.includes('l5 tail'), 'head 之后的行不出现');
    } finally {
      h.cleanup();
    }
  });
});

describe('P7c 验收 4：lines 行段生效', () => {
  it('tf-read lines="2-3"：只回行段（投影算子接管；映射面 offset/limit 不受影响）', async () => {
    const h = makeHarness({
      task: '行段读',
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1" lines="2-3"/>') : say(FINAL)),
    });
    try {
      await h.driver.runTurn();
      const req2 = h.prompts[1] ?? '';
      assert.ok(req2.includes('l2 ERROR alpha'), `行段首行：\n${req2.slice(-1000)}`);
      assert.ok(req2.includes('l3 normal'), '行段末行');
      assert.ok(!req2.includes('l1 normal'), '行段前不出现');
      assert.ok(!req2.includes('l4 ERROR beta'), '行段后不出现');
      assert.ok(!req2.includes('l5 tail'), '行段后不出现');
    } finally {
      h.cleanup();
    }
  });

  it('tf-peek lines 属性沿用既有行段读取语义（from_line/to_line），不被二次切片', async () => {
    // 第一请求投影读（head=1，不登记 span 投递）建立句柄；第二请求 peek 行段；第三请求收尾。
    // 断言只看 peek 块段（req3 的历史里含 req2 注入正文——不能拿整条请求断"不出现"）。
    const h = makeHarness({
      task: 'peek 行段',
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.txt" id="r1" head="1"/>');
        if (call === 1) return say('<tf-peek handle="obs:read:r1@v1" lines="2-3" id="p1"/>');
        return say(FINAL);
      },
    });
    try {
      await h.driver.runTurn();
      const req3 = h.prompts[2] ?? '';
      const at = req3.indexOf('[tf-stream:peek handle=obs:read:r1@v1 lines=2-3]');
      assert.ok(at >= 0, `peek 行段块：\n${req3.slice(-800)}`);
      const seg = req3.slice(at);
      assert.ok(seg.includes('l2 ERROR alpha') && seg.includes('l3 normal'), '行段内容');
      assert.ok(!seg.includes('l1 normal') && !seg.includes('l5 tail'), '行段外不出现（未被二次切片）');
    } finally {
      h.cleanup();
    }
  });
});

describe('P7c 验收 5：tf-peek 的 select / head 生效', () => {
  it('peek select="re:normal"：取回结果按命中行注入（断言只看 peek 块段）', async () => {
    // 第一请求投影读（select=ERROR，span 账本零投递）建立句柄；第二请求 peek 再投影。
    const h = makeHarness({
      task: 'peek 投影',
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.txt" id="r1" select="ERROR"/>');
        if (call === 1) return say('<tf-peek handle="obs:read:r1@v1" select="re:normal" id="p1"/>');
        return say(FINAL);
      },
    });
    try {
      await h.driver.runTurn();
      const req3 = h.prompts[2] ?? '';
      const at = req3.indexOf('[tf-stream:peek handle=obs:read:r1@v1 lines=1-end]');
      assert.ok(at >= 0, `peek 块：\n${req3.slice(-800)}`);
      const seg = req3.slice(at);
      assert.ok(seg.includes('l1 normal') && seg.includes('l3 normal'), '命中行（含 normal 的两行）');
      assert.ok(!seg.includes('l5 tail') && !seg.includes('l2 ERROR alpha') && !seg.includes('l4 ERROR beta'), '未命中行不出现');
    } finally {
      h.cleanup();
    }
  });

  it('peek head="1"：只回第 1 行', async () => {
    const h = makeHarness({
      task: 'peek head',
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.txt" id="r1" select="ERROR"/>');
        if (call === 1) return say('<tf-peek handle="obs:read:r1@v1" head="1" id="p1"/>');
        return say(FINAL);
      },
    });
    try {
      await h.driver.runTurn();
      const req3 = h.prompts[2] ?? '';
      const at = req3.indexOf('[tf-stream:peek handle=obs:read:r1@v1 lines=1-end]');
      assert.ok(at >= 0, `peek 块：\n${req3.slice(-800)}`);
      const seg = req3.slice(at);
      assert.ok(seg.includes('l1 normal'), '第 1 行');
      assert.ok(!seg.includes('l2 ERROR alpha'), 'head 之外不出现');
    } finally {
      h.cleanup();
    }
  });
});

describe('P7c 验收 6：投影不 corrupt 观测台账（原文仍可按句柄取回）', () => {
  it('投影读之后，无投影的 tf-peek 取回完整原文（span 账本未被过滤行污染）', async () => {
    const h = makeHarness({
      task: '投影后取回原文',
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.txt" id="r1" select="ERROR"/>');
        if (call === 1) return say('<tf-peek handle="obs:read:r1@v1" id="p1"/>');
        return say(FINAL);
      },
    });
    try {
      await h.driver.runTurn();
      const req3 = h.prompts[2] ?? '';
      for (const line of ['l1 normal', 'l2 ERROR alpha', 'l3 normal', 'l4 ERROR beta', 'l5 tail']) {
        assert.ok(req3.includes(line), `原文行必须完整可取回: ${line}`);
      }
      // span 账本口径：投影读未登记投递 → 整读不被误判 [unchanged]
      assert.ok(!req3.startsWith('[unchanged]'), '投影读不得登记 span 投递');
      assert.ok(!req3.includes('\n[unchanged]\n'), 'peek 必须回原文，不得命中 [unchanged]');
    } finally {
      h.cleanup();
    }
  });
});

describe('P7c 验收 7：开关回退（projection.enabled=false = 属性忽略，逐字节现状）', () => {
  const scriptWithAttrs: Script = (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1" select="ERROR" head="2" count="false"/>') : say(FINAL));

  it('开关关 + 带属性 ≈ 无属性基线（请求文本逐字节一致；同一任务文本排除任务差异）', async () => {
    const off = makeHarness({
      task: '开关回退',
      script: scriptWithAttrs,
      config: { projection: { enabled: false } },
    });
    const baseline = makeHarness({
      task: '开关回退',
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1"/>') : say(FINAL)),
    });
    try {
      await off.driver.runTurn();
      await baseline.driver.runTurn();
      assert.equal(off.prompts.length, baseline.prompts.length);
      for (let i = 0; i < off.prompts.length; i++) {
        assert.equal(off.prompts[i], baseline.prompts[i], `请求 ${i + 1} 必须与无属性基线逐字节一致（回退点）`);
      }
    } finally {
      off.cleanup();
      baseline.cleanup();
    }
  });

  it('对照组：验收 1 的关键断言（非命中行不出现）在开关关副本上必须失败——非命中行照旧全文回灌', async () => {
    const off = makeHarness({
      task: '开关关对照',
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1" select="ERROR"/>') : say(FINAL)),
      config: { projection: { enabled: false } },
    });
    try {
      await off.driver.runTurn();
      const req2 = off.prompts[1] ?? '';
      // 旧行为：全文回灌 → 命中行与非命中行都在（验收 1 的两条断言在此副本均为假）
      assert.ok(req2.includes('l2 ERROR alpha'), '旧行为：命中行在');
      assert.ok(req2.includes('l1 normal'), '旧行为：非命中行也在 → 验收 1 的"非命中行不出现"在此副本必红');
    } finally {
      off.cleanup();
    }
  });
});

describe('P7c 验收 8：非法 re: 正则 = 结构化失败（失败可见，不变量 3）', () => {
  it('select="re:[" → [tf-stream:error id=r1 cmd=tf-read] 带 bad-select-regex，不静默', async () => {
    const h = makeHarness({
      task: '坏正则',
      script: (call) => (call === 0 ? say('<tf-read path="a.txt" id="r1" select="re:["/>') : say(FINAL)),
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const req2 = h.prompts[1] ?? '';
      assert.match(req2, /\[tf-stream:error id=r1 cmd=tf-read[^\]]*\][\s\S]*bad-select-regex/, `结构化错误块：\n${req2.slice(-900)}`);
      assert.ok(!req2.includes('l2 ERROR alpha'), '失败命令不注入观测正文');
    } finally {
      h.cleanup();
    }
  });

  it('tf-peek 的非法 re: 同样结构化失败', async () => {
    const h = makeHarness({
      task: 'peek 坏正则',
      script: (call) => {
        if (call === 0) return say('<tf-read path="a.txt" id="r1"/>');
        if (call === 1) return say('<tf-peek handle="obs:read:r1@v1" select="re:(" id="p1"/>');
        return say(FINAL);
      },
    });
    try {
      await h.driver.runTurn();
      const req3 = h.prompts[2] ?? '';
      assert.match(req3, /\[tf-stream:error id=p1 cmd=tf-peek[^\]]*\][\s\S]*bad-select-regex/);
    } finally {
      h.cleanup();
    }
  });
});

describe('tf-peek 取回一致性', () => {
  it('预览同一窗口后仍可切换筛选条件、取回全文', async () => {
    const commands = [
      '<tf-read path="a.txt" id="r1" head="1"/>',
      '<tf-peek handle="obs:read:r1@v1" head="1" id="p1"/>',
      '<tf-peek handle="obs:read:r1@v1" select="ERROR" id="p2"/>',
      '<tf-peek handle="obs:read:r1@v1" id="p3"/>',
    ];
    const h = makeHarness({ task: '预览、筛选与全文', script: i => say(commands[i] ?? FINAL) });
    try {
      await h.driver.runTurn();
      assert.match(h.prompts[3]!.split('[tf-stream:peek').at(-1)!, /l4 ERROR beta/);
      assert.match(h.prompts[4]!.split('[tf-stream:peek').at(-1)!, /l5 tail/);
    } finally { h.cleanup(); }
  });

  for (const [attrs, expected] of [
    ['offset_chars="10" limit_chars="4"', /chars 10-14.*\nl2 E(?:\n|$)/],
    ['query="beta" limit="8"', /chars \d+-\d+.*\n.{0,2}beta(?:\n|$)/],
  ] as const) {
    it(`同流尚未就绪的句柄按 ${attrs} 取回，依赖项在同一步执行`, async () => {
      const h = makeHarness({
        task: '同流按字符取回',
        script: i => say(i === 0 ? [
          '<tf-read path="a.txt" id="r1" head="1"/>',
          `<tf-peek handle="obs:read:r1@v1" ${attrs} id="p1"/>`,
          '<tf-read path="a.txt" id="r2" depends_on="p1" head="1"/>',
        ].join('\n') : FINAL),
      });
      try {
        await h.driver.runTurn();
        assert.match((h.prompts[1] ?? '').split('[tf-stream:peek').at(-1)!, expected);
        const records = h.driver.snapshot().records;
        for (const id of ['p1', 'r2']) {
          assert.equal(records.filter(r => r.kind === 'command' && r.id === id && r.status === 'ok').length, 1, id);
        }
      } finally { h.cleanup(); }
    });
  }
});
