// test/v082-speculative-prefetch.test.ts —— 0.5.4（P7a）：投机预取 + 置信门控
//
// 覆盖（plan §3-P7a 验收 + 对照组纪律）：
//   1. 开启 + 门控命中：模型下一消息声明的读取已被预取——**省一次执行**
//      （命中读取不走宿主工具 executeTools；对照组：开关关闭时同一读取必须走完整
//      executeTools，验收断言在还原旧行为的副本上失败）；
//   2. 门控命中：下一请求尾部固定位置（tail-order 层 2，恒在观测块之后）给 <200 字符
//      「预取可用」指针块；不灌全文；指针块字节按 handle 类计（#noteFeedback，不虚报）；
//   3. 门控不命中（模型没声明读）：零注入（无指针块）+ 台账 drop 可复核（零干扰判定）；
//   4. 投机失败（import 目标不存在）：静默——无 [tf-stream:error]、台账 batch stored=0
//      可复核；
//   5. 关闭（默认）：逐字节现状——无 prefetch 台账、无指针块、读取照常执行；且
//      `speculativePrefetch: { enabled: false }` 与无配置两个装配的请求序列逐字节一致。
//
// 场景：src/index.ts 内 `import { helper } from './helper'`；下一消息声明读 src/helper.ts。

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

interface LedgerRecord { type: string; data: unknown }

interface Harness {
  root: string;
  driver: SingleStreamDriver;
  prompts: string[];
  ledger: LedgerRecord[];
  /** 宿主 read 工具实际执行的相对路径（"省一次执行"的可测口径） */
  executedReads: string[];
  cleanup: () => void;
}

function makeHarness(opts: { task: string; script: Script; files: Record<string, string>; config?: Partial<StreamDriverConfig> }): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-p7a-prefetch-'));
  for (const [rel, content] of Object.entries(opts.files)) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
  }
  const prompts: string[] = [];
  const ledger: LedgerRecord[] = [];
  const executedReads: string[] = [];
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
            const rel = String(args['file_path'] ?? '');
            executedReads.push(rel);
            try {
              return { callId: c.id, result: { content: [{ type: 'text', text: readFileSync(join(root, rel), 'utf8') }], isError: false } };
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
  driver.attachLedger({ record: (type, data) => ledger.push({ type: type as string, data }) });
  driver.pushUserTask(opts.task);
  return { root, driver, prompts, ledger, executedReads, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const FILES = {
  'src/index.ts': "import { helper } from './helper';\nexport const main = (): string => helper();\n",
  'src/helper.ts': 'HELPER-LINE-1\nHELPER-LINE-2\n',
};

/** 命中剧本：r1 读 index.ts（预取源）→ r2 读 helper.ts（门控命中）→ final。 */
const HIT_SCRIPT: Script = (call) => {
  if (call === 0) return say('<tf-read path="src/index.ts" id="r1"/>');
  if (call === 1) return say('<tf-read path="src/helper.ts" id="r2"/>');
  return say('<tf-final id="f1" summary="预取演练完成"/>');
};

/** 未命中剧本：r1 读 index.ts → 纯 prose（不声明读 helper.ts）→ final。 */
const MISS_SCRIPT: Script = (call) => {
  if (call === 0) return say('<tf-read path="src/index.ts" id="r1"/>');
  if (call === 1) return say('<tf-peek id="p1" handle="obs:read:r1@v1" from_line="1" to_line="1"/>');
  return say('<tf-final id="f1" summary="未命中演练完成"/>');
};

describe('P7a 投机预取：验收（默认关闭的实验特性）', () => {

  it('投影请求不能被整文件预取替换', async () => {
    const h = makeHarness({
      task: '读 index 和 helper 的首行',
      script: call => call === 1 ? say('<tf-read path="src/helper.ts" head="1" id="r2"/>') : HIT_SCRIPT(call),
      files: FILES, config: { speculativePrefetch: { enabled: true }, projection: { enabled: true } },
    });
    try {
      await h.driver.runTurn();
      assert.deepEqual(h.executedReads, ['src/index.ts', 'src/helper.ts']);
      assert.match(h.prompts[2]!, /HELPER-LINE-1/);
      assert.doesNotMatch(h.prompts[2]!, /HELPER-LINE-2/);
    } finally { h.cleanup(); }
  });

  it('外部修改预取文件后，丢弃缓存并由宿主读取新版本', async () => {
    const h: Harness = makeHarness({
      task: '读 index 和 helper',
      script(call) {
        if (call === 1) writeFileSync(join(h.root, 'src/helper.ts'), 'NEW-EXTERNAL-CONTENT');
        return HIT_SCRIPT(call);
      },
      files: FILES, config: { speculativePrefetch: { enabled: true } },
    });
    try {
      await h.driver.runTurn();
      assert.deepEqual(h.executedReads, ['src/index.ts', 'src/helper.ts']);
      assert.match(h.prompts[2]!, /NEW-EXTERNAL-CONTENT/);
    } finally { h.cleanup(); }
  });

  it('A1. 开启 + 门控命中：声明的读取被预取——省一次宿主工具执行；对照组（关）同读取必须走 executeTools', async () => {
    const on = makeHarness({
      task: '预取演练：读 index 后读它 import 的 helper。',
      script: HIT_SCRIPT,
      files: FILES,
      config: { speculativePrefetch: { enabled: true } },
    });
    try {
      const reason = await on.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      // 核心断言：helper.ts 的读取被缓存服务——宿主 read 只执行过 src/index.ts 一次
      assert.deepEqual(on.executedReads, ['src/index.ts'],
        '门控命中的读取不得再走 executeTools（省一次执行）');
      // 读取结果进上下文（r2 观测块含预取内容，注入面零特判）
      assert.ok(on.prompts.some((p) => p.includes('HELPER-LINE-1')), '预取内容经标准观测块回灌');
      assert.ok(!on.prompts.some((p) => p.includes('[tf-stream:error')), '全流程无错误块');
      // 台账可复核
      const prefetch = on.ledger.filter((r) => r.type === 'plugin:tf-agent/prefetch').map((r) => r.data as Record<string, unknown>);
      assert.ok(prefetch.some((d) => d['event'] === 'batch' && d['stored'] === 1), JSON.stringify(prefetch));
      const hit = prefetch.find((d) => d['event'] === 'hit') as Record<string, unknown> | undefined;
      assert.ok(hit !== undefined, '命中必须落台账');
      assert.equal(hit['path'], 'src/helper.ts');
    } finally {
      on.cleanup();
    }

    // 对照组：还原旧行为（开关关）——同一剧本 helper.ts 必须走完整 executeTools，
    // 上面的 `deepEqual(executedReads, ['src/index.ts'])` 在此副本上失败。
    const off = makeHarness({
      task: '预取演练：读 index 后读它 import 的 helper。',
      script: HIT_SCRIPT,
      files: FILES,
    });
    try {
      await off.driver.runTurn();
      assert.deepEqual(off.executedReads, ['src/index.ts', 'src/helper.ts'],
        '对照组：关闭预取时两次读取都走宿主工具（旧行为）');
      assert.equal(off.ledger.filter((r) => r.type === 'plugin:tf-agent/prefetch').length, 0,
        '关闭时零 prefetch 台账');
    } finally {
      off.cleanup();
    }
  });

  it('A2. 门控命中：下一请求尾部固定位置给 <200 字符指针块；不灌全文；排在观测块之后', async () => {
    const h = makeHarness({
      task: '预取演练：读 index 后读它 import 的 helper。',
      script: HIT_SCRIPT,
      files: FILES,
      config: { speculativePrefetch: { enabled: true } },
    });
    try {
      await h.driver.runTurn();
      const pointerReq = h.prompts.find((p) => p.includes('[tf-stream:prefetch hits='));
      assert.ok(pointerReq !== undefined, '门控命中 → 指针块必须进请求');
      const m = /\[tf-stream:prefetch hits=1\][^\n]*/.exec(pointerReq)!;
      const pointer = m[0]!;
      assert.ok(pointer.length < 200, `指针块 <200 字符（实测 ${pointer.length}）`);
      assert.ok(pointer.includes('src/helper.ts'), '指针块含命中路径');
      assert.ok(pointer.includes('tf-peek'), '指针块含取回指引');
      assert.ok(!pointer.includes('HELPER-LINE-1'), '指针块不灌全文');
      // 尾部固定位置：tail-order 层 2 → 恒在本请求观测块之后
      const atPointer = pointerReq.indexOf('[tf-stream:prefetch');
      const atObs = pointerReq.indexOf('[tf-stream:observation handle=obs:read:r2');
      assert.ok(atObs !== -1 && atPointer > atObs, '指针块固定排在观测块之后（层 2）');
      const pointerLedger = h.ledger.filter((r) => r.type === 'plugin:tf-agent/prefetch').map((r) => r.data as Record<string, unknown>);
      assert.ok(pointerLedger.some((d) => d['event'] === 'pointer'), '指针块注入必须落台账（与 wire 一致）');
    } finally {
      h.cleanup();
    }
  });

  it('A3. 门控不命中：零注入（无指针块）+ 台账 drop 可复核（零干扰判定）', async () => {
    const h = makeHarness({
      task: '预取演练：读 index 后不读别的。',
      script: MISS_SCRIPT,
      files: FILES,
      config: { speculativePrefetch: { enabled: true } },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.ok(!h.prompts.some((p) => p.includes('[tf-stream:prefetch')), '门控不命中 → 指针块零注入');
      assert.ok(!h.prompts.some((p) => p.includes('HELPER-LINE-1')), '预取内容不泄漏进任何请求');
      assert.equal(h.executedReads.length, 1, '未命中时读取不消失也不重复');
      const prefetch = h.ledger.filter((r) => r.type === 'plugin:tf-agent/prefetch').map((r) => r.data as Record<string, unknown>);
      const drop = prefetch.find((d) => d['event'] === 'drop') as Record<string, unknown> | undefined;
      assert.ok(drop !== undefined, '过期条目必须落 drop 台账（可复核）');
      assert.equal(drop['path'], 'src/helper.ts');
      assert.ok(String(drop['reason']).includes('gating-miss'));
    } finally {
      h.cleanup();
    }
  });

  it('A4. 投机失败（import 目标不存在）：静默——无错误块、无注入，台账 stored=0 可复核', async () => {
    const h = makeHarness({
      task: '预取演练：读 index（其 import 目标缺失）。',
      files: { 'src/index.ts': "import { ghost } from './missing';\nexport const main = (): string => ghost();\n" },
      script: MISS_SCRIPT,
      config: { speculativePrefetch: { enabled: true } },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed');
      assert.ok(!h.prompts.some((p) => p.includes('[tf-stream:error')), '投机失败不进 [tf-stream:error]（非模型命令）');
      assert.ok(!h.prompts.some((p) => p.includes('[tf-stream:prefetch')), '无命中 → 无指针块');
      const prefetch = h.ledger.filter((r) => r.type === 'plugin:tf-agent/prefetch').map((r) => r.data as Record<string, unknown>);
      const batch = prefetch.find((d) => d['event'] === 'batch') as Record<string, unknown> | undefined;
      assert.ok(batch !== undefined, '预取批次必须落台账（静默 ≠ 不可复核）');
      assert.equal(batch['stored'], 0);
    } finally {
      h.cleanup();
    }
  });

  it('A5. 默认关闭：逐字节现状——无配置与显式 enabled:false 两个装配的请求序列逐字节一致', async () => {
    const run = async (config?: Partial<StreamDriverConfig>): Promise<string[]> => {
      const h = makeHarness({ task: '预取演练：读 index 后读它 import 的 helper。', script: HIT_SCRIPT, files: FILES, config });
      try {
        await h.driver.runTurn();
        return h.prompts;
      } finally {
        h.cleanup();
      }
    };
    const baseline = await run();
    const explicitOff = await run({ speculativePrefetch: { enabled: false } });
    assert.deepEqual(explicitOff, baseline, '关闭 = 零代码路径，请求序列逐字节现状');
    // 逐字节现状的另一面：两次读取都执行、无指针块、无 prefetch 台账
    const h = makeHarness({ task: '预取演练：读 index 后读它 import 的 helper。', script: HIT_SCRIPT, files: FILES });
    try {
      await h.driver.runTurn();
      assert.deepEqual(h.executedReads, ['src/index.ts', 'src/helper.ts']);
      assert.ok(!h.prompts.some((p) => p.includes('[tf-stream:prefetch')));
      assert.equal(h.ledger.filter((r) => r.type === 'plugin:tf-agent/prefetch').length, 0);
    } finally {
      h.cleanup();
    }
  });
});
