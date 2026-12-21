// test/v062-r3-fixes.test.ts —— 0.6.2 第三轮：文件原语 / 字符级续读 / yield 语义
//
// 覆盖用户实测反馈：
//   tf-append 指向不存在的 apply_patch（P0）→ fs.appendFileSync
//   tf-read 单行 2000 字符截断不可续读（P0）→ offset_chars/limit_chars + select_key
//   tf-mv/tf-rm/tf-mkdir/tf-stat（P1）
//   tf-yield / tf-final status="partial" 与 tf-final 分离（P1）
//   重复 peek [unchanged] / glob recursive 计数 / 骨架样本 / 错误全文 / 首请求 shell 提示

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import type { DriverPorts, StreamDriverConfig, StreamRequestOptions, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';
import { renderSkeleton, skeletonToText } from '../src/kernel/obs.ts';

const text = (t: string): unknown => ({ type: 'text-delta', index: 0, text: t });
const stop = (): unknown => ({ type: 'finish', reason: { kind: 'stop' } });

function requestText(options: StreamRequestOptions): string {
  const messages = options.messages as readonly { content?: unknown }[];
  return messages.map((m) => {
    const c = m.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map((b) => (typeof b === 'object' && b !== null && 'text' in b ? String((b as { text?: unknown }).text ?? '') : '')).join('\n');
    return '';
  }).join('\n');
}

function harness(root: string, opts: {
  stream: (options: StreamRequestOptions) => AsyncIterable<unknown>;
  config?: Partial<StreamDriverConfig>;
  execute?: (input: ToolBatchInputLike) => Promise<ToolBatchResultLike>;
}): { driver: SingleStreamDriver; requests: StreamRequestOptions[] } {
  const requests: StreamRequestOptions[] = [];
  const execute = opts.execute ?? (async (input) => ({
    results: input.calls.map((c) => ({ callId: c.id, result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false } })),
  }));
  const ports: DriverPorts = {
    stream: (options) => {
      requests.push(options);
      return normalizeStreamShim(opts.stream(options));
    },
    executeTools: async (input) => execute(input),
    events: {
      turnStart: () => {},
      stepStart: () => {},
      assistantMessage: () => ({ eventType: 'assistant/message' as const }),
      stepEnd: () => {},
      turnEnd: () => {},
      toolLog: () => undefined,
      finalAnswer: () => {},
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock',
    model: 'mock',
    projectDir: root,
    streamIdleTimeoutMs: 30_000,
    toolsHint: true,
    ...opts.config,
  });
  return { driver, requests };
}

function withRoot(fn: (root: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'tf-r3-'));
    try {
      await fn(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test('tf-append 无 anchor 直接写文件（不再映射未知 apply_patch），跨行自动补换行', withRoot(async (root) => {
  const h = harness(root, {
    stream: async function* () {
      if (h.requests.length > 1) { yield text('done'); yield stop(); return; }
      yield text('<tf-append path="progress.log" id="a1">step 1</tf-append>\n');
      yield text('<tf-append path="progress.log" id="a2">step 2</tf-append>\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('append progress');
  const reason = await h.driver.runTurn();
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));
  assert.equal(readFileSync(join(root, 'progress.log'), 'utf8'), 'step 1\nstep 2');
  const statuses = new Map<string, string>();
  for (const r of h.driver.snapshot().records) {
    if (r.kind === 'command' && r.id !== undefined) statuses.set(r.id, String(r.status));
  }
  assert.equal(statuses.get('a1'), 'ok');
  assert.equal(statuses.get('a2'), 'ok');
  assert.ok(!h.driver.snapshot().records.some((r) => r.kind === 'fault' && r.fault === 'unknown-tool'));
}));

test('tf-edit mode=append / anchor=eof 等价追加', withRoot(async (root) => {
  writeFileSync(join(root, 'log.txt'), 'A\n');
  const h = harness(root, {
    stream: async function* () {
      if (h.requests.length > 1) { yield text('done'); yield stop(); return; }
      yield text('<tf-edit path="log.txt" id="e1" mode="append">B</tf-edit>\n');
      yield text('<tf-edit path="log.txt" id="e2" anchor="eof">C</tf-edit>\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('append via edit');
  const reason = await h.driver.runTurn();
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));
  assert.equal(readFileSync(join(root, 'log.txt'), 'utf8'), 'A\nB\nC');
}));

test('tf-read offset_chars/limit_chars：2600 字符单行可按字符续读', withRoot(async (root) => {
  const long = 'x'.repeat(2600);
  writeFileSync(join(root, 'task.json'), JSON.stringify({ prompt: long }));
  const h = harness(root, {
    stream: async function* () {
      if (h.requests.length > 1) { yield text('done'); yield stop(); return; }
      yield text('<tf-read path="task.json" id="r1" select_key="prompt" offset_chars="2000" limit_chars="500"/>\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('read the long prompt tail');
  await h.driver.runTurn();
  const injected = requestText(h.requests[1]!);
  assert.match(injected, /chars 2000-2500 of 2600/);
  assert.match(injected, /续读：<tf-read path="task\.json" offset_chars="2500"/);
  assert.ok(injected.includes('x'.repeat(100)), '必须包含第 2000 字符之后的正文');
}));

test('tf-peek offset_chars/limit_chars：按字符窗口从句柄续读', withRoot(async (root) => {
  writeFileSync(join(root, 'one-line.txt'), 'y'.repeat(2600));
  let n = 0;
  const h = harness(root, {
    execute: async (input) => ({
      results: input.calls.map((c) => {
        if (c.name === 'read') {
          const args = JSON.parse(c.arguments) as { file_path: string };
          return { callId: c.id, result: { content: [{ type: 'text', text: readFileSync(join(root, args.file_path), 'utf8') }], isError: false } };
        }
        return { callId: c.id, result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false } };
      }),
    }),
    stream: async function* () {
      n += 1;
      if (n === 1) {
        yield text('<tf-read path="one-line.txt" id="r1"/>\n');
        yield stop();
        return;
      }
      if (n > 2) { yield text('done'); yield stop(); return; }
      yield text('<tf-peek handle="obs:read:r1@v1" id="p1" offset_chars="2000" limit_chars="300"/>\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('read then peek by chars');
  await h.driver.runTurn();
  const last = requestText(h.requests[h.requests.length - 1]!);
  assert.match(last, /chars 2000-2300/);
  assert.ok(last.includes('y'.repeat(100)));
}));

test('tf-mkdir / tf-mv / tf-stat / tf-rm 直接操作文件系统', withRoot(async (root) => {
  writeFileSync(join(root, 'a.txt'), 'A');
  const h = harness(root, {
    stream: async function* () {
      if (h.requests.length > 1) { yield text('done'); yield stop(); return; }
      yield text('<tf-mkdir path="sub" id="m1"/>\n');
      yield text('<tf-mv from="a.txt" to="sub/b.txt" id="m2"/>\n');
      yield text('<tf-stat path="sub/b.txt" id="s1"/>\n');
      yield text('<tf-rm path="sub" id="d1" recursive="true"/>\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('move then remove');
  await h.driver.runTurn();
  assert.ok(!existsSync(join(root, 'a.txt')));
  assert.ok(!existsSync(join(root, 'sub')));
  const injected = requestText(h.requests[1]!);
  assert.match(injected, /"exists": true/);
  const cmds = new Map<string, string>();
  for (const r of h.driver.snapshot().records) {
    if (r.kind === 'command' && r.id !== undefined) cmds.set(r.id, String(r.status));
  }
  assert.deepEqual(['m1', 'm2', 's1', 'd1'].map((id) => cmds.get(id)), ['ok', 'ok', 'ok', 'ok']);
}));

test('tf-yield 兼容旧调用，正常结束回合', withRoot(async (root) => {
  const h = harness(root, {
    config: { finalCheck: true },
    stream: async function* () {
      yield text('<tf-write path="a.txt" id="w1">A</tf-write>\n');
      yield text('<tf-yield id="y1" summary="step 3 done, more to go"/>\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('long task');
  const reason = await h.driver.runTurn();
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));
  assert.ok(!h.driver.snapshot().records.some((r) => r.kind === 'fault' && r.fault === 'turn-yielded'));
}));

test('tf-final status=partial 兼容旧调用', withRoot(async (root) => {
  const partial = harness(root, {
    config: { finalCheck: true },
    stream: async function* () {
      yield text('<tf-final id="f1" summary="half done" status="partial"/>\n');
      yield stop();
    },
  });
  partial.driver.pushUserTask('partial task');
  const reason = await partial.driver.runTurn();
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));

  const done = harness(root, {
    stream: async function* () {
      yield text('<tf-final id="f2" summary="all done"/>\n');
      yield stop();
    },
  });
  done.driver.pushUserTask('done task');
  const ok = await done.driver.runTurn();
  assert.equal(ok.kind, 'completed', JSON.stringify(ok));
}));

test('同区间重复 peek 第二次回 [unchanged]（不重发正文）', withRoot(async (root) => {
  writeFileSync(join(root, 'three.txt'), 'L1\nL2\nL3\n');
  let n = 0;
  const h = harness(root, {
    execute: async (input) => ({
      results: input.calls.map((c) => {
        if (c.name === 'read') {
          const args = JSON.parse(c.arguments) as { file_path: string };
          return { callId: c.id, result: { content: [{ type: 'text', text: readFileSync(join(root, args.file_path), 'utf8') }], isError: false } };
        }
        return { callId: c.id, result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false } };
      }),
    }),
    stream: async function* () {
      n += 1;
      if (n === 1) {
        yield text('<tf-read path="three.txt" id="r1"/>\n');
        yield stop();
        return;
      }
      if (n === 2) {
        yield text('<tf-peek handle="obs:read:r1@v1" id="p1" from_line="2" to_line="2"/>\n');
        yield text('<tf-peek handle="obs:read:r1@v1" id="p2" from_line="2" to_line="2"/>\n');
        yield stop();
        return;
      }
      yield text('done\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('read then peek twice');
  await h.driver.runTurn();
  const p2 = [...h.driver.snapshot().records].reverse().find((r) => r.kind === 'command' && r.id === 'p2');
  assert.equal(p2?.status, 'ok');
  assert.ok(h.requests.some((r) => requestText(r).includes('[unchanged]')));
}));

test('tf-glob recursive="true"：显式递归并标注已显示/总数；false 只扫一层', withRoot(async (root) => {
  writeFileSync(join(root, 'a.md'), 'a');
  writeFileSync(join(root, 'b.txt'), 'b');
  // sub/c.md
  const sub = join(root, 'sub');
  // 用 tf-mkdir 自己建目录也可以，但这里直接 fs 建
  const { mkdirSync } = await import('node:fs');
  mkdirSync(sub);
  writeFileSync(join(sub, 'c.md'), 'c');

  const h = harness(root, {
    stream: async function* () {
      if (h.requests.length > 1) { yield text('done'); yield stop(); return; }
      yield text('<tf-glob pattern="**/*.md" path="." recursive="true" max="1" id="g1"/>\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('glob recursive');
  await h.driver.runTurn();
  const injected = requestText(h.requests[1]!);
  assert.match(injected, /已显示 1\/2/);
  assert.match(injected, /a\.md|c\.md/);

  const h2 = harness(root, {
    stream: async function* () {
      if (h2.requests.length > 1) { yield text('done'); yield stop(); return; }
      yield text('<tf-glob pattern="*.md" path="." recursive="false" max="10" id="g2"/>\n');
      yield stop();
    },
  });
  h2.driver.pushUserTask('glob flat');
  await h2.driver.runTurn();
  const flat = requestText(h2.requests[1]!);
  assert.match(flat, /已显示 1\/1/);
  assert.match(flat, /a\.md/);
  assert.ok(!flat.includes('sub/c.md'));
}));

test('首请求注入 [tf-stream:tools]/[tf-stream:shell]（写明 shell 与合法分隔符）', withRoot(async (root) => {
  const h = harness(root, {
    stream: async function* () {
      yield text('ok\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('hello');
  await h.driver.runTurn();
  const first = requestText(h.requests[0]!);
  assert.match(first, /\[tf-stream:tools\]/);
  assert.match(first, /tf-mv from=/);
  assert.match(first, /tf-read offset_chars=/);
  assert.match(first, /\[tf-stream:shell\]/);
  assert.match(first, /PowerShell|bash|cmd\.exe/);
}));

test('工具失败详情不被截到 217/500 字符（保留诊断尾部）', withRoot(async (root) => {
  const tail = 'END-OF-DIAGNOSTIC';
  const h = harness(root, {
    execute: async (input) => ({
      results: input.calls.map((c) => ({
        callId: c.id,
        result: { content: [{ type: 'text', text: `${'x'.repeat(1200)} ${tail}` }], isError: true },
      })),
    }),
    stream: async function* () {
      if (h.requests.length > 1) { yield text('done'); yield stop(); return; }
      yield text('<tf-bash cmd="node -v" id="b1"/>\n');
      yield stop();
    },
  });
  h.driver.pushUserTask('run a command');
  await h.driver.runTurn();
  const injected = requestText(h.requests[1]!);
  assert.ok(injected.includes(tail), '错误诊断尾部必须保留');
}));

test('骨架摘要带前 3 行样本（关键行为空时不再只回"关键行:(无)"）', () => {
  const s = renderSkeleton('alpha\nbeta\ngamma\ndelta\n');
  assert.equal(s.samples.length, 3);
  assert.deepEqual(s.samples.map((x) => x.text), ['alpha', 'beta', 'gamma']);
  const rendered = skeletonToText(s);
  assert.match(rendered, /样本（前 3 行）/);
  assert.match(rendered, /alpha/);
});
