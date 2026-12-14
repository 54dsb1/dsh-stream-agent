// test/v078-result-store.test.ts —— 0.5.4 / P5：工具结果落文档，模型按需读取
//
// 覆盖（对应交付规格里的 5 条验收）：
//   S1. 39k 的 tf-bash 输出 → 注入块含 store= / lines= / bytes=，含前 40 行预览，
//       不含头尾裁剪的「中段省略 N 字符」标记；文件真实存在且内容完整（首尾标记都在）。
//   S2. 小输出（< 8192）→ 原样内联（既有形态），store= 不出现，不产生文件。
//   S3. resultStore.enabled=false → 回到 capFeedbackText 头尾裁剪（出现「中段省略 N 字符」）。
//   S4. 写失败（dir 指到项目内一个已存在的**文件**路径）→ 降级为裁剪 + 台账 result-store-failed。
//   S5. mergeBatchFeedback=true 时，落了文档的大结果仍独立成块（不并入 batch 块）。
//
// 对照组证据（报告里贴）：
//   - 把 assert 中的开关硬关（enabled:false）→ S1 的 store= 断言必红；
//   - 把 #storeResultIfLarge 的 catch 去掉（让异常冒泡）→ S4 必红。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import {
  countLines,
  normalizeResultStoreOptions,
  renderStoredResult,
  storeFileName,
  utf8Bytes,
} from '../src/kernel/result-store.ts';

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

type Chunk = StreamChunkLike;
const text = (t: string): Chunk => ({ type: 'text-delta', index: 0, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;
const say = (t: string): readonly Chunk[] => [text(`${t}\n`), stop()];
type Script = (call: number) => Iterable<Chunk> | AsyncIterable<Chunk>;

/** 39k 量级的 tf-bash 输出：每行都带 error（骨架会把所有行当关键行 → 骨架 ≈ 45k，
 *  正是 0.5.3 注释里"骨架比原文还大"的真实形态，也是裁剪面的最坏输入）。 */
const BIG_BASH = [
  'HEAD_MARK',
  ...Array.from({ length: 1000 }, (_v, i) => `error: failed step ${i} - detail text`),
  'TAIL_MARK',
].join('\n');

/** 0.6.1：文件名尾部固定附句柄哈希（清洗+截断不是单射）。测试从实现取名字，
 *  避免再次写死成不含哈希、与实现漂移的旧值。 */
const BASH_STORE_FILE = storeFileName('obs:bash:b1@v1');
const BASH_STORE_REL = `.dsh-stream/obs/${BASH_STORE_FILE}`;

interface Harness {
  driver: SingleStreamDriver;
  /** 每次请求的**非 system** 消息文本 */
  prompts: string[];
  ledger: Array<{ type: string; data: unknown }>;
  warnings: string[];
  root: string;
  cleanup: () => void;
}

interface ToolResult { text: string; isError?: boolean }

function makeHarness(opts: {
  task: string;
  script: Script;
  config?: Partial<StreamDriverConfig>;
  /** 按宿主工具名（bash / grep / read …）给结果；缺省 'ok' */
  result?: (call: { id: string; name: string; args: Record<string, unknown> }) => ToolResult;
  /** 预置文件（相对 root） */
  files?: Record<string, string>;
  /** true = 不注入 projectDir（模拟 headless 无工作区） */
  headless?: boolean;
}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-store-'));
  for (const [rel, content] of Object.entries(opts.files ?? {})) writeFileSync(join(root, rel), content, 'utf8');
  const prompts: string[] = [];
  const ledger: Array<{ type: string; data: unknown }> = [];
  const warnings: string[] = [];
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
      return normalizeStreamShim((async function* () {
        yield* source as AsyncIterable<Chunk>;
      })()) as never;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
        const args = JSON.parse(c.arguments) as Record<string, unknown>;
        const r = opts.result?.({ id: c.id, name: c.name, args }) ?? { text: 'ok' };
        return { callId: c.id, result: { content: [{ type: 'text', text: r.text }], isError: r.isError === true } };
      }),
    }),
    onWarning: (message: string) => { warnings.push(String(message)); },
  };

  const driver = new SingleStreamDriver(ports, {
    provider: 'mock',
    model: 'mock',
    streamIdleTimeoutMs: 30_000,
    requireFinal: true,
    ...(opts.headless === true ? {} : { projectDir: root }),
    ...opts.config,
  });
  driver.attachLedger({ record: (type, data) => ledger.push({ type: type as string, data }) });
  driver.pushUserTask(opts.task);
  return { driver, prompts, ledger, warnings, root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function countOf(haystack: string, needle: string): number {
  let n = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) { n += 1; at = haystack.indexOf(needle, at + needle.length); }
  return n;
}

const faults = (h: Harness, fault: string): Array<Record<string, unknown>> =>
  h.ledger
    .filter((r) => r.type === 'plugin:tf-agent/fault')
    .map((r) => r.data as Record<string, unknown>)
    .filter((d) => d['fault'] === fault);

/** 0.6.2（ISSUE-7）：无工程目录是平台事实，降级为 debug note（不再污染 fault 计数）。 */
const notes = (h: Harness, note: string): Array<Record<string, unknown>> =>
  h.ledger
    .filter((r) => r.type === 'plugin:tf-agent/note')
    .map((r) => r.data as Record<string, unknown>)
    .filter((d) => d['note'] === note);

// ---------------------------------------------------------------------------
// S0. 纯函数契约（文件名 / 渲染 / 归一）
// ---------------------------------------------------------------------------

describe('S0. result-store 纯函数契约', () => {
  it('S0.1 storeFileName：只留 [a-z0-9._-]，其余替换 -，空则 result.txt，总长 ≤ 80', () => {
    // 基名保持可读，尾部 8 位 FNV-1a 哈希保证清洗/截断后仍单射（不区分大小写的
    // win32 文件系统上，仅靠小写基名会互相覆盖）。
    assert.match(storeFileName('obs:bash:b1@v1'), /^obs-bash-b1-v1-[0-9a-f]{8}\.txt$/);
    assert.match(storeFileName('obs:read:/a/b@v1'), /^obs-read-a-b-v1-[0-9a-f]{8}\.txt$/);
    assert.match(storeFileName(''), /^result-[0-9a-f]{8}\.txt$/);
    assert.match(storeFileName('@#$'), /^result-[0-9a-f]{8}\.txt$/);
    const long = storeFileName(`obs:${'x'.repeat(200)}@v1`);
    assert.ok(long.length <= 80, `文件名必须 ≤ 80，实际 ${long.length}`);
    assert.ok(long.endsWith('.txt'));
  });

  it('S0.2 renderStoredResult：首行是 [tf-stream:observation … store= lines= bytes=]，预览有界', () => {
    const body = 'a'.repeat(10) + '\n' + 'b'.repeat(5000) + '\ntail';
    const block = renderStoredResult({
      handle: 'obs:bash:b1@v1', key: 'echo big', store: BASH_STORE_REL,
      text: body, previewLines: 40, previewChars: 2000,
    });
    const first = block.split('\n')[0]!;
    assert.ok(first.startsWith('[tf-stream:observation'), first);
    assert.match(first, /handle=obs:bash:b1@v1/);
    assert.ok(first.includes(`store=${BASH_STORE_REL}`));
    assert.match(first, /lines=3/);
    assert.match(first, new RegExp(`bytes=${utf8Bytes(body)}`));
    assert.match(block, /中段省略：全文已落盘，共 3 行/);
    assert.ok(block.includes(`tf-read path="${BASH_STORE_REL}"`));
    assert.match(block, /tf-grep pattern="\.\.\." path=/);
    assert.match(block, /tf-peek handle="obs:bash:b1@v1"/);
    // 预览不得整段带出原文中段（预览字符上限生效）
    assert.ok(!block.includes('b'.repeat(2100)), '预览必须有字符上限');
  });

  it('S0.3 normalizeResultStoreOptions：默认值 / 非法值回默认并告警（不抛错）', () => {
    const d = normalizeResultStoreOptions(undefined);
    assert.deepEqual(d.options, { enabled: true, dir: '.dsh-stream/obs', thresholdChars: 8192, previewLines: 40, previewChars: 2000 });
    assert.deepEqual(d.warnings, []);

    const bad = normalizeResultStoreOptions({
      enabled: 'yes', dir: '../escape', thresholdChars: -1, previewLines: 1.5, previewChars: 'x',
    } as never);
    assert.equal(bad.options.dir, '.dsh-stream/obs', '含 ".." 的目录必须回默认（不得写出工作区）');
    assert.equal(bad.options.enabled, true);
    assert.equal(bad.options.thresholdChars, 8192);
    assert.equal(bad.options.previewLines, 40);
    assert.equal(bad.options.previewChars, 2000);
    assert.equal(bad.warnings.length, 5, bad.warnings.join(' | '));

    const ok = normalizeResultStoreOptions({ enabled: false, dir: 'tmp/obs/', thresholdChars: 100, previewLines: 5, previewChars: 300 });
    assert.deepEqual(ok.options, { enabled: false, dir: 'tmp/obs', thresholdChars: 100, previewLines: 5, previewChars: 300 });
    assert.deepEqual(ok.warnings, []);
  });
});

// ---------------------------------------------------------------------------
// S1. 大结果落盘：注入只给预览 + 指针，文件里是完整原文
// ---------------------------------------------------------------------------

describe('S1. 39k bash 输出 → store= 块 + 文件完整', () => {
  it('S1. 注入块含 store=/lines=/bytes= 与前 40 行，不含裁剪标记；文件首尾标记都在', async () => {
    const h = makeHarness({
      task: '跑一条大输出命令',
      script: (call) => (call === 0 ? say('<tf-bash cmd="echo big" id="b1"/>') : say('<tf-final id="f1" summary="完成"/>')),
      result: () => ({ text: BIG_BASH }),
    });
    try {
      assert.ok(BIG_BASH.length > 30_000, `前置条件：夹具必须是 ~39k 量级，实际 ${BIG_BASH.length}`);
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed', JSON.stringify(reason));
      assert.ok(h.prompts.length >= 2, '观测在下一请求注入');
      const req2 = h.prompts[1]!;

      // 块头：store / lines / bytes 三字段 + 原有 handle/key（首行前缀不变）
      const header = req2.split('\n').find((l) => l.startsWith('[tf-stream:observation handle=obs:bash:b1@v1'));
      assert.ok(header !== undefined, `必须注入观测块：\n${req2.slice(-2000)}`);
      assert.ok(header!.includes(`store=${BASH_STORE_REL}`));
      assert.match(header!, new RegExp(`lines=${countLines(BIG_BASH)}`));
      assert.match(header!, new RegExp(`bytes=${utf8Bytes(BIG_BASH)}`));

      // 前 40 行预览（含 HEAD_MARK，故最后一行是 step 38），第 41 行起属于"中段省略"
      const previewStart = req2.indexOf(header!) + header!.length + 1;
      const previewEnd = req2.indexOf('\n…（中段省略', previewStart);
      assert.ok(previewEnd > previewStart, '必须有"中段省略"行（证明注入有界）');
      const previewLines = req2.slice(previewStart, previewEnd).split('\n');
      assert.equal(previewLines.length, 40, '预览必须恰好 40 行');
      assert.equal(previewLines[0], 'HEAD_MARK');
      assert.equal(previewLines[39], 'error: failed step 38 - detail text');
      assert.ok(!req2.includes('error: failed step 39 - detail text'), '第 41 行起属于"中段省略"');

      // 不是头尾裁剪形态（那是 S3 的回退面）
      assert.ok(!/中段省略 \d+ 字符/.test(req2), '落盘形态不得出现头尾裁剪标记');
      assert.match(req2, /中段省略：全文已落盘/);
      assert.ok(req2.includes(`tf-read path="${BASH_STORE_REL}"`));

      // 文件真实存在且内容完整（头尾标记都在，长度逐字节相等）
      const stored = join(h.root, BASH_STORE_REL);
      assert.ok(existsSync(stored), '落盘文件必须存在');
      const content = readFileSync(stored, 'utf8');
      assert.equal(content, BIG_BASH, '文件内容必须与工具原文逐字节一致（中段一行不丢）');
      assert.ok(content.startsWith('HEAD_MARK'));
      assert.ok(content.endsWith('TAIL_MARK'));

      // `.dsh-stream/.gitignore` = '*'（会话中间产物不该被提交）
      const ignore = join(h.root, '.dsh-stream', '.gitignore');
      assert.ok(existsSync(ignore), '.dsh-stream/.gitignore 必须生成');
      assert.equal(readFileSync(ignore, 'utf8').trim(), '*');

      // 台账：落盘成功有记录（可复算），且没有 fault
      const storeEvents = h.ledger
        .filter((r) => r.type === 'plugin:tf-agent/cache')
        .map((r) => r.data as Record<string, unknown>)
        .filter((d) => d['cause'] === 'tool-result-stored');
      assert.equal(storeEvents.length, 1, '成功落盘必须有一条 tool-result-stored 台账');
      assert.equal(storeEvents[0]!['bytes'], utf8Bytes(BIG_BASH));
      assert.equal(faults(h, 'result-store-failed').length, 0);

      // 注入体积被压下来（这就是本项的目的：单请求不再付 39k）
      assert.ok(req2.length < 8000, `注入体积必须有界，实际 ${req2.length}`);
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S2. 小结果：原样内联，不落盘
// ---------------------------------------------------------------------------

describe('S2. 小输出 → 不落盘', () => {
  it('S2. 4 字符输出：store= 不出现，不产生文件', async () => {
    const h = makeHarness({
      task: '跑一条小命令',
      script: (call) => (call === 0 ? say('<tf-bash cmd="echo ok" id="b1"/>') : say('<tf-final id="f1" summary="完成"/>')),
      result: () => ({ text: 'fine' }),
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed', JSON.stringify(reason));
      const req2 = h.prompts[1]!;
      assert.ok(req2.includes('[tf-stream:observation handle=obs:bash:b1@v1'), '小结果照常注入观测块');
      assert.equal(countOf(req2, 'store='), 0, '未超阈值不得出现 store=');
      assert.ok(!existsSync(join(h.root, '.dsh-stream')), '未超阈值不得创建落盘目录');
      assert.equal(
        h.ledger.filter((r) => r.type === 'plugin:tf-agent/cache').map((r) => r.data as Record<string, unknown>)
          .filter((d) => d['cause'] === 'tool-result-stored').length,
        0,
      );
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S3. 开关关闭：回到 capFeedbackText 头尾裁剪
// ---------------------------------------------------------------------------

describe('S3. resultStore.enabled=false → 回退到头尾裁剪', () => {
  it('S3. 大输出出现「中段省略 N 字符」，无 store=、无文件', async () => {
    const h = makeHarness({
      task: '跑一条大输出命令（落盘关闭）',
      script: (call) => (call === 0 ? say('<tf-bash cmd="echo big" id="b1"/>') : say('<tf-final id="f1" summary="完成"/>')),
      result: () => ({ text: BIG_BASH }),
      config: { resultStore: { enabled: false } },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed', JSON.stringify(reason));
      const req2 = h.prompts[1]!;
      assert.match(req2, /…（省略 \d+ 行）…/, '关闭落盘必须回到头尾裁剪形态');
      assert.match(req2, /tf-peek handle=/);
      assert.equal(countOf(req2, 'store='), 0);
      assert.ok(!existsSync(join(h.root, '.dsh-stream')), '关闭后不得创建落盘目录');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S4. 写失败：降级为裁剪 + 台账 result-store-failed（不静默）
// ---------------------------------------------------------------------------

describe('S4. 落盘失败 → 降级 + 台账', () => {
  it('S4. dir 指到一个已存在的**文件**路径 → 裁剪 + result-store-failed + 告警', async () => {
    const h = makeHarness({
      task: '跑一条大输出命令（落盘失败）',
      script: (call) => (call === 0 ? say('<tf-bash cmd="echo big" id="b1"/>') : say('<tf-final id="f1" summary="完成"/>')),
      result: () => ({ text: BIG_BASH }),
      // blocked 是**文件**：mkdir blocked/obs 必然失败（ENOTDIR）
      files: { blocked: 'not a directory' },
      config: { resultStore: { dir: 'blocked/obs' } },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed', `落盘失败不得毁掉任务：${JSON.stringify(reason)}`);
      const req2 = h.prompts[1]!;
      assert.match(req2, /…（省略 \d+ 行）…/, '写失败必须降级为头尾裁剪（结果仍可见）');
      assert.equal(countOf(req2, 'store='), 0, '写失败时不得注入指向不存在文件的指针');

      const failed = faults(h, 'result-store-failed');
      assert.equal(failed.length, 1, `必须记 result-store-failed，实际 ${JSON.stringify(failed)}`);
      assert.equal(failed[0]!['cmdId'], 'b1');
      assert.equal(failed[0]!['dir'], 'blocked/obs');
      assert.ok(typeof failed[0]!['detail'] === 'string' && (failed[0]!['detail'] as string).length > 0, '故障细节不得为空');
      assert.ok(h.warnings.some((w) => w.includes('落盘失败')), `必须告警，实际 ${JSON.stringify(h.warnings)}`);
    } finally {
      h.cleanup();
    }
  });

  it('S4b. 无 projectDir（headless）→ 不落盘、走裁剪，台账记一次 result-store-skipped', async () => {
    const h = makeHarness({
      task: '无工作区跑大输出',
      headless: true,
      script: (call) => (call === 0 ? say('<tf-bash cmd="echo big" id="b1"/>') : say('<tf-final id="f1" summary="完成"/>')),
      result: () => ({ text: BIG_BASH }),
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed', JSON.stringify(reason));
      const req2 = h.prompts[1]!;
      assert.match(req2, /…（省略 \d+ 行）…/);
      assert.equal(countOf(req2, 'store='), 0);
      const skipped = notes(h, 'result-store-skipped');
      assert.equal(skipped.length, 1, '无工作区必须如实记一次 skipped note（不静默跳过，但不计 fault）');
      assert.equal(skipped[0]!['reason'], 'no-project-dir');
      assert.equal(faults(h, 'result-store-skipped').length, 0, '平台事实不得混进 fault 计数');
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// S5. 与 mergeBatchFeedback 的交互：落盘条目独立成块
// ---------------------------------------------------------------------------

describe('S5. 合批开启时落盘条目仍独立', () => {
  it('S5. 同批 3 个 tf-grep（1 大 2 小）→ 大的独立成块，块内只有 2 个小结果', async () => {
    const h = makeHarness({
      task: '一次 grep 三个文件',
      files: { 'a.txt': 'A', 'b.txt': 'B', 'c.txt': 'C' },
      script: (call) => (call === 0
        ? say('<tf-grep pattern="x" path="a.txt" id="g1"/>\n<tf-grep pattern="x" path="b.txt" id="g2"/>\n<tf-grep pattern="x" path="c.txt" id="g3"/>')
        : say('<tf-final id="f1" summary="完成"/>')),
      result: ({ id }) => ({ text: id === 'g1' ? BIG_BASH : `${id}-match` }),
      config: { mergeBatchFeedback: true },
    });
    try {
      const reason = await h.driver.runTurn();
      assert.equal(reason.kind, 'completed', JSON.stringify(reason));
      const req2 = h.prompts[1]!;

      assert.equal(countOf(req2, '[tf-stream:observation'), 2, `应为"1 个落盘块 + 1 个合并块"：\n${req2.slice(-2500)}`);
      assert.equal(countOf(req2, 'store='), 1, '落盘块必须自成一块（store= 只出现一次）');

      const batchLines = req2.split('\n').filter((l) => l.startsWith('[tf-stream:observation batch='));
      assert.equal(batchLines.length, 1, '两个小结果合成一个合并块');
      assert.match(batchLines[0]!, /count=2/, '合并块只能包含 2 个小结果（大结果不并入）');

      // 合并块内不得出现落盘指针（指针块与正文块不混排）
      const mergedStart = req2.indexOf('[tf-stream:observation batch=');
      const merged = req2.slice(mergedStart, mergedStart + 1500);
      assert.ok(!merged.includes('store='), '合并块里不得混入 store= 指针');

      // 落盘文件仍完整（大结果确实落盘了）
      assert.equal(readFileSync(join(h.root, '.dsh-stream', 'obs', storeFileName('obs:grep:g1@v1')), 'utf8'), BIG_BASH);
    } finally {
      h.cleanup();
    }
  });
});
