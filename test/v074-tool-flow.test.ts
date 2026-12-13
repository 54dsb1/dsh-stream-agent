// test/v074-tool-flow.test.ts —— 0.5.4 / P1：工具三态分流（delayed / blocking / barrier）
//
// 覆盖（对应 plan-v0.5.4-thinkflow-core.md §3 P1 的五条验收）：
//   1. 纯函数表驱动：17 个 tf-* 命令的 flow 判定 + 未知命令保守归 barrier；
//   2. 驱动：一条消息 2 条 tf-write + tf-final → 请求数 1，且后续请求无写回执块；
//   3. 驱动：tf-write 失败 → 下一请求必须出现 [tf-stream:error]（失败可见，不变量 3）；
//   4. 装配开关 toolFlow: 'barrier-all' = 0.5.3 语义（同一脚本下回执块照旧出现）；
//   5. 对照组：每条 auto 断言都有同脚本的 barrier-all 反例——开关不生效时断言必红。
//
// 判定口径（"写回执块"）：`[tf-stream:observation handle=obs:write…` / `[tf-stream:receipt` /
// `[tf-stream:replay` 三类模型可见块。**不**把 `[tf-stream:step]` 摘要行与句柄目录增量算进去
// ——那两条是历史/目录记账（append-only 前缀），不是"为这次写付出的回执"（P2 另议）。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type { DriverPorts, StreamChunkLike, StreamDriverConfig, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';
import {
  DEFAULT_TOOL_FLOW,
  TOOL_FLOW_COMMANDS,
  TOOL_FLOW_TABLE,
  isSilentSuccess,
  shouldInjectCommandResult,
  shouldInjectResult,
  toolFlowOf,
} from '../src/kernel/tool-flow.ts';
import type { ToolFlow } from '../src/kernel/tool-flow.ts';

// ---------------------------------------------------------------------------
// A. 纯函数表驱动（零 IO）
// ---------------------------------------------------------------------------

/** 规格表（与 plan §3 P1「范围」逐条对应；改这里等于改协议语义）。 */
const EXPECTED_FLOW: Readonly<Record<string, ToolFlow>> = {
  'tf-write': 'delayed',
  'tf-edit': 'delayed',
  'tf-append': 'delayed',
  'tf-revert': 'delayed',
  // 0.6.2：文件系统原语（副作用命令）
  'tf-mv': 'delayed',
  'tf-rm': 'delayed',
  'tf-mkdir': 'delayed',
  'tf-read': 'blocking',
  'tf-grep': 'blocking',
  'tf-glob': 'blocking',
  'tf-stat': 'blocking',
  'tf-peek': 'blocking',
  // v0.6.6（P1-3）：已压缩区间回查——命中直接决定下一步（blocking）
  'tf-history': 'blocking',
  'tf-call': 'blocking',
  'tf-skill': 'blocking',
  'tf-changes': 'blocking',
  'tf-diff': 'blocking',
  // 0.5.4（P6）：声明式批量执行——N 个只读操作合成 1 次调用，一个观测块返回
  'tf-batch': 'blocking',
  // 0.5.4-P8 批次二（H2-⑥）：内容寻址校验——一行匹配/失配结果（结果决定下一步）
  'tf-verify': 'blocking',
  'tf-bash': 'barrier',
  'tf-code': 'barrier',
  'tf-ask': 'barrier',
  'tf-final': 'barrier',
  'tf-yield': 'barrier',
  'tf-plan': 'barrier',
};

describe('A. tool-flow 纯函数（表驱动）', () => {
  it('A1. 25 个 tf-* 命令的 flow 判定符合规格（auto；0.6.2 文件原语 + v0.6.6 tf-history）', () => {
    assert.equal(Object.keys(EXPECTED_FLOW).length, 25, '规格表必须恰好 25 条（与 parser COMMAND_NAMES 一致）');
    for (const [name, flow] of Object.entries(EXPECTED_FLOW)) {
      assert.equal(toolFlowOf(name), flow, `${name} 应判为 ${flow}`);
    }
    // 表与规格逐键相等（不许漏登记，也不许多登记）
    assert.deepEqual({ ...TOOL_FLOW_TABLE }, EXPECTED_FLOW, 'TOOL_FLOW_TABLE 与规格表必须逐键一致');
    assert.deepEqual([...TOOL_FLOW_COMMANDS].sort(), Object.keys(EXPECTED_FLOW).sort(), 'TOOL_FLOW_COMMANDS 即表内命令全集');
  });

  it('A2. 未知命令 / 宿主工具名 / 空串一律 barrier（保守，不静默吞输出）', () => {
    for (const name of ['tf-whatever', 'tf-', 'grep', 'bash', 'run_code', 'ask_user_question', '', '  ']) {
      assert.equal(toolFlowOf(name), 'barrier', `未登记的名字 "${name}" 必须保守归 barrier`);
      assert.equal(toolFlowOf(name), DEFAULT_TOOL_FLOW, '未知名字的缺省即 DEFAULT_TOOL_FLOW');
    }
    // 大小写/空白归一（协议解析已归一，这里只防脏输入）
    assert.equal(toolFlowOf('  TF-WRITE '), 'delayed');
    assert.equal(toolFlowOf('TF-ReAd'), 'blocking');
  });

  it('A3. barrier-all（回退点）= 全部 barrier = 0.5.3 语义', () => {
    for (const name of [...Object.keys(EXPECTED_FLOW), 'tf-whatever', 'grep', '']) {
      assert.equal(toolFlowOf(name, 'barrier-all'), 'barrier', `${name} 在 barrier-all 下必须是 barrier`);
    }
  });

  it('A4. shouldInjectResult：delayed 且成功 → 不注入；其余一律注入（失败必须可见）', () => {
    assert.equal(shouldInjectResult('delayed', true), false, 'delayed 成功 = 零回执');
    assert.equal(shouldInjectResult('delayed', false), true, 'delayed 失败必须可见（不变量 3）');
    for (const flow of ['blocking', 'barrier'] as const) {
      assert.equal(shouldInjectResult(flow, true), true, `${flow} 成功必须可见`);
      assert.equal(shouldInjectResult(flow, false), true, `${flow} 失败必须可见`);
    }
    // 组合便捷式的两个方向
    assert.equal(shouldInjectCommandResult('tf-write', true), false);
    assert.equal(shouldInjectCommandResult('tf-write', false), true);
    assert.equal(shouldInjectCommandResult('tf-write', true, 'barrier-all'), true, 'barrier-all 下写回执照旧注入');
    assert.equal(isSilentSuccess('tf-write', true), true);
    assert.equal(isSilentSuccess('tf-write', false), false);
    assert.equal(isSilentSuccess('tf-read', true), false, '读结果永远不静默');
    assert.equal(isSilentSuccess('tf-write', true, 'barrier-all'), false);
  });
});

// ---------------------------------------------------------------------------
// B. 驱动（脚本化 chunk：调用序号 = 请求序号）
// ---------------------------------------------------------------------------

type Chunk = StreamChunkLike;

const text = (t: string): Chunk => ({ type: 'text-delta', index: 0, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;
const say = (t: string): readonly Chunk[] => [text(`${t}\n`), stop()];

async function* scripted(chunks: readonly Chunk[]): AsyncGenerator<Chunk> {
  for (const c of chunks) yield c;
}

interface Harness {
  driver: SingleStreamDriver;
  /** 每次请求的**非 system** 消息文本（任务 + 追加区 + 易变尾），用于断言"下一请求里有什么" */
  prompts: string[];
  /** 变更回执账本（onChangeReceipt 端口）：tf-revert 用例需要 id + expected 哈希 */
  receipts: Array<{ id: string; afterHash: string }>;
  root: string;
  cleanup: () => void;
}

function makeHarness(opts: {
  task: string;
  /** call = 第几次请求（0 基）；返回本次请求要吐的 chunk 序列 */
  script: (call: number) => readonly Chunk[];
  config?: Partial<StreamDriverConfig>;
  /** 路径含该子串 → 写入失败（模拟执行失败） */
  failPathsMatching?: string;
}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-tool-flow-'));
  const prompts: string[] = [];
  const receipts: Array<{ id: string; afterHash: string }> = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      // 只记非 system 消息：协议文本本身会提到 `[tf-stream:receipt` 等字样，
      // 把它算进来会让"回执块缺席"的断言失去意义。
      prompts.push(options.messages.filter((m) => m.role !== 'system').map((m) => m.content.map((b) => b.text ?? '').join('')).join('\n'));
      const chunks = opts.script(call);
      call += 1;
      return normalizeStreamShim(scripted(chunks) as never) as AsyncIterable<Chunk>;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
        const args = JSON.parse(c.arguments) as Record<string, unknown>;
        const rel = String(args['file_path'] ?? '');
        const file = join(root, rel);
        try {
          if (opts.failPathsMatching !== undefined && rel.includes(opts.failPathsMatching)) {
            throw new Error(`EFAIL: sandbox policy rejected path "${rel}"`);
          }
          if (c.name === 'write') {
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, String(args['content'] ?? ''), 'utf8');
            return { callId: c.id, result: { content: [{ type: 'text', text: `written ${rel}` }], isError: false } };
          }
          if (c.name === 'read') {
            return { callId: c.id, result: { content: [{ type: 'text', text: readFileSync(file, 'utf8') }], isError: false } };
          }
        } catch (error) {
          return { callId: c.id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
        }
        return { callId: c.id, result: { content: [{ type: 'text', text: `ok:${c.name}` }], isError: false } };
      }),
    }),
    onChangeReceipt: (entry) => { receipts.push({ id: entry.id, afterHash: entry.afterHash }); },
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
  return { driver, prompts, receipts, root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** 模型可见的"写回执块"三类形态（见文件头口径；用块头字面量，避免与协议说明文字混淆）。 */
const WRITE_RECEIPT_MARKERS = ['[tf-stream:observation handle=obs:write', '[tf-stream:receipt handle=', '[tf-stream:replay id='] as const;

function writeReceiptBlocks(prompt: string): string[] {
  return WRITE_RECEIPT_MARKERS.filter((m) => prompt.includes(m));
}

describe('B. 驱动：delayed 成功零回执（auto）', () => {
  it('B1. 一条消息 2 条 tf-write + tf-final → 请求数 1，落盘正确，wire 上零写回执', async () => {
    const h = makeHarness({
      task: '写两个文件然后收尾',
      script: () => say('<tf-write path="a.txt" id="w1">AAA</tf-write>\n<tf-write path="b.txt" id="w2">BBB</tf-write>\n<tf-final id="f1" summary="已写 a.txt 与 b.txt"/>'),
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const snap = h.driver.snapshot();
      assert.equal(snap.requestCount, 1, `2 写 + final 必须收敛在 1 次请求内，实际 ${snap.requestCount}`);
      assert.equal(h.prompts.length, 1);
      // 写序/副作用不变：两个文件都在盘上，内容为各自正文
      assert.equal(readFileSync(join(h.root, 'a.txt'), 'utf8'), 'AAA');
      assert.equal(readFileSync(join(h.root, 'b.txt'), 'utf8'), 'BBB');
      assert.deepEqual(writeReceiptBlocks(h.prompts[0]!), [], '首请求不得凭空出现写回执块');
      // 账本如实：两条写都记 ok（静默的是回执，不是事实）
      const cmds = h.driver.snapshot().records.filter((r) => r.kind === 'command') as Array<{ id?: string; status?: string }>;
      for (const id of ['w1', 'w2']) {
        assert.ok(cmds.some((r) => r.id === id && r.status === 'ok'), `ledger:${id} 必须记 ok`);
      }
    } finally {
      h.cleanup();
    }
  });

  it('B2. 有下一请求时（写→读→nudge→final）：读结果可见，写回执块缺席', async () => {
    const h = makeHarness({
      task: '先写再读回来',
      // 第 1 请求：写 a.txt（不带 depends_on），随后读 a.txt —— 隐式写序必须让读看到新内容
      script: (call) => (call === 0
        ? say('<tf-write path="a.txt" id="w1">V1-CONTENT</tf-write>\n<tf-read path="a.txt" id="r1"/>')
        : say('<tf-final id="f1" summary="读到 V1-CONTENT"/>')),
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.ok(h.prompts.length >= 2, '无 final 的第一段流必须重入一次（nudge）');
      const req2 = h.prompts[1]!;
      // 读的正文必须注入（blocking 语义不变）
      assert.ok(req2.includes('V1-CONTENT'), '请求 2 必须含 tf-read 的正文（读结果可见）');
      assert.ok(req2.includes('[tf-stream:observation handle=obs:read:'), '请求 2 必须有读观测块');
      // 写的回执块必须缺席
      assert.deepEqual(writeReceiptBlocks(req2), [], `请求 2 不得含写回执块，实际命中：${writeReceiptBlocks(req2).join(', ')}`);
      // 写序证明：读到的是新内容
      assert.equal(readFileSync(join(h.root, 'a.txt'), 'utf8'), 'V1-CONTENT');
    } finally {
      h.cleanup();
    }
  });

  it('B3. tf-write 失败 → 下一请求必须出现 [tf-stream:error]（失败可见）', async () => {
    const h = makeHarness({
      task: '写 fail.txt（沙箱会拒绝）',
      failPathsMatching: 'fail',
      script: (call) => (call === 0
        ? say('<tf-write path="ok.txt" id="w0">OK</tf-write>\n<tf-write path="fail.txt" id="wf">F</tf-write>')
        : say('<tf-final id="f1" summary="ok.txt 已写，fail.txt 被拒"/>')),
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      const req2 = h.prompts[1]!;
      assert.ok(req2.includes('[tf-stream:error id=wf cmd=tf-write target=fail.txt]'), `请求 2 必须含 wf 的结构化错误块，实际尾部：\n${req2.slice(-1200)}`);
      assert.ok(req2.includes('EFAIL'), '错误块必须带失败原因');
      assert.ok(req2.includes('建议：'), '错误块必须带可改写建议');
      // 成功的写依旧静默（同批成功/失败分流互不影响）
      assert.deepEqual(writeReceiptBlocks(req2), [], '成功的写不得因为同批有失败就变成回执');
      // 账本如实：wf failed、w0 ok
      const cmds = h.driver.snapshot().records.filter((r) => r.kind === 'command') as Array<{ id?: string; status?: string }>;
      assert.ok(cmds.some((r) => r.id === 'wf' && r.status === 'failed'), 'ledger:wf 必须记 failed');
      assert.ok(cmds.some((r) => r.id === 'w0' && r.status === 'ok'), 'ledger:w0 必须记 ok');
    } finally {
      h.cleanup();
    }
  });

  it('B4. 饥饿防线不把 delayed 成功观测升格成写回执块（对照组：barrier-all 会）', async () => {
    // 同脚本、同阈值，只换开关：auto 静默 / barrier-all 照旧升格（= 0.5.3）。
    const script = (call: number): readonly Chunk[] => (call === 0
      ? say('<tf-write path="only.txt" id="w1">独苗内容</tf-write>')
      : say('<tf-final id="f1" summary="only.txt 已写"/>'));

    const auto = makeHarness({ task: '写一个文件然后收尾', script, config: { starvationThreshold: 1 } });
    const legacy = makeHarness({ task: '写一个文件然后收尾', script, config: { starvationThreshold: 1, toolFlow: 'barrier-all' } });
    try {
      assert.equal((await auto.driver.runTurn()).kind, 'completed');
      assert.equal((await legacy.driver.runTurn()).kind, 'completed');
      assert.ok(auto.prompts.length >= 2 && legacy.prompts.length >= 2, '两种开关下都必须重入一次');

      const autoReq2 = auto.prompts[1]!;
      assert.ok(!autoReq2.includes('key=starvation-promoted'), `auto 下不得把写回执升格注入：\n${autoReq2.slice(-800)}`);
      assert.ok(autoReq2.includes('[tf-stream:nudge]'), 'auto 下由 final 提示（nudge）收场，不是信息真空');

      const legacyReq2 = legacy.prompts[1]!;
      assert.ok(legacyReq2.includes('key=starvation-promoted'), `barrier-all（0.5.3 语义）必须照旧升格：\n${legacyReq2.slice(-800)}`);
      assert.ok(!legacyReq2.includes('[tf-stream:nudge]'), 'barrier-all 下有升格注入就不走 nudge');

      // 对照组证据：开关是唯一变量，断言方向相反 → 接线缺失时 auto 断言必红
      assert.notEqual(autoReq2.includes('key=starvation-promoted'), legacyReq2.includes('key=starvation-promoted'));
    } finally {
      auto.cleanup();
      legacy.cleanup();
    }
  });

  it('B5. tf-revert 成功不回执（对照组：barrier-all 下回执块照旧出现，回滚动作两边都真发生）', async () => {
    const build = (mode: 'auto' | 'barrier-all') => {
      const h: Harness = makeHarness({
        task: '写两次同一文件再回滚',
        config: { toolFlow: mode },
        script: (call) => {
          if (call === 0) return say('<tf-write path="f.txt" id="w1">v1\n</tf-write>');
          if (call === 1) return say('<tf-write path="f.txt" id="w2">v2\n</tf-write>');
          if (call === 2) {
            const last = h.receipts[h.receipts.length - 1];
            assert.ok(last !== undefined, '回滚前必须已有写回执');
            return say(`<tf-revert change="${last.id}" expected="${last.afterHash}" id="r1"/>`);
          }
          return say('<tf-final id="f1" summary="已回滚到 v1"/>');
        },
      });
      return h;
    };

    const auto = build('auto');
    const legacy = build('barrier-all');
    try {
      assert.equal((await auto.driver.runTurn()).kind, 'completed');
      assert.equal((await legacy.driver.runTurn()).kind, 'completed');
      // 回滚动作本身两边都发生了（静默的是回执，不是副作用）
      assert.equal(readFileSync(join(auto.root, 'f.txt'), 'utf8'), 'v1\n', 'auto 下文件必须真的回滚到 v1');
      assert.equal(readFileSync(join(legacy.root, 'f.txt'), 'utf8'), 'v1\n', 'barrier-all 下同样回滚');
      const autoReqs = auto.prompts.join('\n');
      const legacyReqs = legacy.prompts.join('\n');
      assert.ok(legacyReqs.includes('[tf-stream:revert'), `barrier-all 下 revert 回执块必须出现：\n${legacyReqs.slice(-1200)}`);
      assert.ok(!autoReqs.includes('[tf-stream:revert'), `auto 下 revert 成功不得回执：\n${autoReqs.slice(-1200)}`);
      // 回滚的失败面仍然可见：两边都记 ok（失败用例见 B3 的失败通道；这里只确认成功静默）
      const autoCmds = auto.driver.snapshot().records.filter((r) => r.kind === 'command') as Array<{ id?: string; status?: string }>;
      assert.ok(autoCmds.some((r) => r.id === 'r1' && r.status === 'ok'), 'ledger:r1 必须记 ok');
    } finally {
      auto.cleanup();
      legacy.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// C. 账本与 wire 一致：升格被丢弃时必须回补 injected 计数
// ---------------------------------------------------------------------------

describe('C. 升格丢弃与计数一致性', () => {
  it('C1. auto：写回执被升格又被丢弃 → injected 不虚增（0 块即 0 计数）', async () => {
    const h = makeHarness({
      task: '写一个文件然后停下（本流不带 tf-final）',
      script: (call) => (call === 0
        ? say('<tf-write path="a.txt" id="w1">AAA</tf-write>')
        : say('<tf-final id="f1" summary="已写 a.txt，内容 AAA"/>')),
      config: { starvationThreshold: 1 },
    });
    try {
      await h.driver.runTurn();
      assert.equal(h.prompts.length, 2, '无 final 的首段流必须重入一次');
      assert.ok(!h.prompts[1]!.includes('key=starvation-promoted'), 'auto 下写回执不得被升格成观测块');
      assert.equal(h.driver.snapshot().counters().injected, 0, 'injected 必须与 wire 一致（实发 0 块）');
    } finally {
      h.cleanup();
    }
  });

  it('C2. barrier-all：同一场景保留升格块，计数为 1（对照组，证明 C1 不是恒 0）', async () => {
    const h = makeHarness({
      task: '写一个文件然后停下（本流不带 tf-final）',
      script: (call) => (call === 0
        ? say('<tf-write path="a.txt" id="w1">AAA</tf-write>')
        : say('<tf-final id="f1" summary="已写 a.txt，内容 AAA"/>')),
      config: { starvationThreshold: 1, toolFlow: 'barrier-all' },
    });
    try {
      await h.driver.runTurn();
      assert.ok(h.prompts[1]!.includes('key=starvation-promoted'), 'barrier-all 下写回执照旧可被升格');
      assert.equal(h.driver.snapshot().counters().injected, 1, '实发 1 块 → 计数 1');
    } finally {
      h.cleanup();
    }
  });
});
