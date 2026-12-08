// test/v062-r11-posttest-reverify.test.ts —— 0.6.2 第十一轮：跑过测试之后又改文件，却没重跑测试
//
// 真机形态（benchmark round3）：
//   code-poly-javascript-tournament：自测打印 FAIL（空输入）→ 第 8 步重写 tournament.js +
//     test_tmp.mjs → turn_end completed，测试再没跑过；判分 0/12。
//   code-poly-python-grade-school：_t.py AssertionError → 又两个 write 步骤 → completed。
//   code-poly-python-rest-api：跑过 test_tmp.py → 重写 test_tmp.py → completed。
//   code-lcb-abc396_f：跑过一次 check → 最后一步写 solution → completed。
// 第八轮的 script-run-nudge / test-run-nudge 只覆盖"写了/读了但从没跑过"，不覆盖
// "跑过测试 → 之后又改脏 → 直接收尾"。
//
// 本文件钉住修复后的不变量：
//   1. 跑测试 → 再写文件 → 零命令收尾步：注入一条 post-test-mutation-nudge 并续跑。
//   2. 本回合没有任何测试命令 → 不回执（原有行为不变）。
//   3. 测试命令在最后一次写入之后执行 → 不回执（当前状态已被测试覆盖）。
//   4. 每回合最多 2 次回执；第 3 次收尾步放行 completed（不无限循环）。
//   5. 同一请求里"先跑测试、再改文件"也算测试后改脏（按派发序取水位）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SingleStreamDriver, isTestRunCommand, normalizeStreamShim } from '../src/entry/loop.ts';
import type {
  DriverPorts,
  StreamChunkLike,
  StreamDriverConfig,
  StreamRequestOptions,
  ToolBatchInputLike,
  ToolBatchResultLike,
} from '../src/entry/loop.ts';

type Chunk = StreamChunkLike;
const text = (t: string): Chunk => ({ type: 'text-delta', index: 0, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;

function harness(opts: {
  chunks: (call: number) => Chunk[];
  config?: Partial<StreamDriverConfig>;
}) {
  const root = mkdtempSync(join(tmpdir(), 'tf-r11-'));
  const requests: StreamRequestOptions[] = [];
  const finalAnswers: string[] = [];
  const dispatched: string[] = [];
  const ledger: { type: string; data: unknown }[] = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      requests.push(options);
      const list = opts.chunks(call++);
      return normalizeStreamShim((async function* () { for (const c of list) yield c; })());
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => {
      for (const c of input.calls) dispatched.push(c.name);
      return {
        results: input.calls.map((c) => ({
          callId: c.id,
          result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false },
        })),
      };
    },
    events: {
      turnStart: () => {}, stepStart: () => {},
      assistantMessage: () => ({ eventType: 'assistant/message' as const }),
      stepEnd: () => {}, turnEnd: () => {}, toolLog: () => undefined,
      finalAnswer: (_turn, _step, answer) => { finalAnswers.push(answer); },
      advertiseToolCalls: () => undefined,
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock',
    model: 'mock-r11',
    projectDir: root,
    finalCheck: false,
    writeReceiptReentry: true,
    taskState: false,
    stallReentries: 0,
    maxReentries: 40,
    ...opts.config,
  });
  driver.setIdentity('s-r11', 't');
  driver.setAgent({ session: { id: 's-r11', header: { id: 's-r11' }, append() { return { seq: 1 }; } }, id: 'a' });
  driver.attachLedger({ record: (type, data) => { ledger.push({ type, data }); } });
  return {
    driver, requests, finalAnswers, root, dispatched, ledger,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function requestText(options: StreamRequestOptions): string {
  return options.messages.map((m) => {
    const c = m.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      return c.map((b) => (typeof b === 'object' && b !== null && 'text' in b ? String((b as { text?: unknown }).text ?? '') : '')).join('\n');
    }
    return '';
  }).join('\n');
}

function faults(h: ReturnType<typeof harness>, name: string) {
  return h.driver.snapshot().records.filter((r) => r.kind === 'fault' && r.fault === name);
}

// ---------------------------------------------------------------- 1. 跑过测试后改脏

test('R11-1 跑测试 → 再写文件 → 零命令收尾：注入回执并续跑', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) {
        return [
          text('<tf-write path="output.txt" id="w1">v1</tf-write>\n'),
          text('<tf-bash cmd="python -m pytest -q" id="b1"/>\n'),
          stop(),
        ];
      }
      if (n === 1) {
        // 测试之后重写实现（测试结果已过期）
        return [text('<tf-write path="output.txt" id="w2">v2</tf-write>\n'), stop()];
      }
      if (n === 2) return [stop()]; // 零命令收尾尝试
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('Implement the module and save the result to output.txt');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const nudges = faults(h, 'post-test-mutation-nudge');
    assert.equal(nudges.length, 1, `必须记一条 post-test-mutation-nudge（实际 ${nudges.length} 条）`);
    assert.ok(String(nudges[0]!.detail ?? '').includes('mutations=1'), '回执必须记下测试后的写入次数');
    assert.equal(h.requests.length, 4, `回执必须让回合续跑一次（实际 ${h.requests.length} 次请求）`);
    const follow = requestText(h.requests[3]!);
    assert.ok(follow.includes('[tf-stream:receipt]'), '回执必须送达模型');
    assert.ok(follow.includes('修改了文件'), '回执必须说明测试后文件被改过');
    assert.ok(follow.includes('重新运行'), '回执必须要求重跑测试');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 2. 没有测试命令

test('R11-2 本回合没有任何测试命令 → 不回执', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('<tf-write path="output.txt" id="w1">v1</tf-write>\n'), stop()];
      if (n === 1) return [text('<tf-write path="output.txt" id="w2">v2</tf-write>\n'), stop()];
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('Implement the module and save the result to output.txt');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'post-test-mutation-nudge').length, 0, '没跑过测试不得触发复验回执');
    for (const req of h.requests.slice(1)) {
      assert.ok(!requestText(req).includes('修改了文件'), '不得注入测试后改脏回执');
    }
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 3. 测试在最后一次写入之后

test('R11-3 测试命令在最后一次写入之后执行 → 不回执', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) {
        return [
          text('<tf-write path="output.txt" id="w1">v1</tf-write>\n'),
          text('<tf-bash cmd="python -m pytest -q" id="b1"/>\n'),
          stop(),
        ];
      }
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('Implement the module and save the result to output.txt');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'post-test-mutation-nudge').length, 0, '测试覆盖了最后一次写入，不得回执');
    assert.equal(h.requests.length, 2, `只有命令步静默续接一次（实际 ${h.requests.length} 次请求）`);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 4. 每回合预算

test('R11-4 每回合最多 2 次回执；第 3 次零命令收尾放行 completed', async () => {
  const h = harness({
    chunks: (n) => {
      // 三轮：跑测试 → 改文件 → 零命令收尾
      if (n === 0) return [text('<tf-bash cmd="pytest -q" id="b1"/>\n'), stop()];
      if (n === 1) return [text('<tf-write path="f1.txt" id="w1">v1</tf-write>\n'), stop()];
      if (n === 2) return [stop()];
      if (n === 3) return [text('<tf-bash cmd="pytest -q" id="b2"/>\n'), stop()];
      if (n === 4) return [text('<tf-write path="f2.txt" id="w2">v2</tf-write>\n'), stop()];
      if (n === 5) return [stop()];
      if (n === 6) return [text('<tf-bash cmd="pytest -q" id="b3"/>\n'), stop()];
      if (n === 7) return [text('<tf-write path="f3.txt" id="w3">v3</tf-write>\n'), stop()];
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('Run the requested steps.');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', `预算用尽后必须放行 completed：${JSON.stringify(reason)}`);
    assert.equal(faults(h, 'post-test-mutation-nudge').length, 2, '每回合最多 2 次测试后改脏回执');
    assert.equal(h.requests.length, 9, `2 次回执 + 收尾放行（实际 ${h.requests.length} 次请求）`);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 5. 同一请求内测试后改文件

test('R11-5 同一请求先跑测试、再改文件 → 也算测试后改脏', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) {
        return [
          text('<tf-bash cmd="pytest -q" id="b1"/>\n'),
          text('<tf-write path="f.txt" id="w1">v1</tf-write>\n'),
          stop(),
        ];
      }
      if (n === 1) return [stop()];
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('Run the requested steps.');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const nudges = faults(h, 'post-test-mutation-nudge');
    assert.equal(nudges.length, 1, `同一步测试后写入也必须回执（实际 ${nudges.length} 条）`);
    assert.ok(String(nudges[0]!.detail ?? '').includes('mutations=1'), '水位必须按派发序取测试执行前的写入数');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 6. 测试命令识别（第十一轮 A）

test('R11-6 isTestRunCommand：裸自检脚本算测试运行', () => {
  for (const cmd of [
    'python _t.py',            // grade-school
    'python test_tmp.py',      // rest-api
    'node test_tmp.mjs',       // tournament
    'node check-trio.cjs',     // resistor
    'python check_pov.py',     // pov
    'py -3 test_tmp.py',      // Windows 启动器（py -3）
    'python scripts/test_tmp.py', // 路径参数照常识别
    'python -X utf8 test_tmp.py',
    'python -m pytest -q',     // 既有测试族口径不回退
  ]) {
    assert.equal(isTestRunCommand(cmd), true, `应判为测试运行：${cmd}`);
  }
});

test('R11-7 isTestRunCommand：普通脚本 / 只是提到测试文件不算测试运行', () => {
  for (const cmd of [
    'python analyze.py',
    'python solution.py --input data.json',
    'node main.js',
    'Get-Content test_tmp.py',
    'grep -n foo test_tmp.py',
    'cat test_tmp.py',
    'type test_tmp.py',
    '',
  ]) {
    assert.equal(isTestRunCommand(cmd), false, `不得判为测试运行：${cmd}`);
  }
});

test('R11-8 裸脚本 python _t.py 也武装复验闸（测试后改文件 → 回执）', async () => {
  const h = harness({
    chunks: (n) => {
      if (n === 0) return [text('<tf-bash cmd="python _t.py" id="b1"/>\n'), stop()];
      if (n === 1) return [text('<tf-write path="sol.py" id="w1">print(2)</tf-write>\n'), stop()];
      return [stop()];
    },
  });
  try {
    h.driver.pushUserTask('Implement the module and save the solution to sol.py');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.equal(faults(h, 'post-test-mutation-nudge').length, 1, 'bare 自检脚本必须武装测试运行水位');
    assert.equal(h.requests.length, 4, `回执必须让回合续跑一次（实际 ${h.requests.length} 次请求）`);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 7. 空正文覆盖守卫（第十一轮 B）

test('R11-9 空正文覆盖已有非空文件 → 拒绝派发、文件不变、台账留痕', async () => {
  const h = harness({
    chunks: (n) => (n === 0 ? [text('<tf-write path="config.json" id="w1">\n</tf-write>\n'), stop()] : [stop()]),
  });
  try {
    const target = join(h.root, 'config.json');
    const original = '{"a":1,"b":[1,2,3]}\n';
    writeFileSync(target, original);
    h.driver.pushUserTask('Rewrite config.json with the cleaned JSON.');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const failed = h.driver.snapshot().records.filter(
      (r) => r.kind === 'command' && r.name === 'tf-write' && r.status === 'failed',
    );
    assert.equal(failed.length, 1, '空正文覆盖必须落一条 failed command');
    assert.ok(String(failed[0]!.detail ?? '').startsWith('empty-overwrite-rejected:'), '失败事由必须点名空正文覆盖');
    assert.ok(String(failed[0]!.detail ?? '').includes('截断'), '失败事由必须提示参数被截断');
    assert.ok(!h.dispatched.includes('write'), '被守卫拦下的写不得派发到宿主');
    assert.equal(readFileSync(target, 'utf8'), original, '目标文件必须原样保留');
    assert.equal(faults(h, 'empty-overwrite-guard').length, 1, '必须记一条 empty-overwrite-guard');
    assert.ok(
      h.ledger.some((e) => e.type === 'plugin:tf-agent/command'
        && typeof e.data === 'object' && e.data !== null
        && (e.data as { kind?: string }).kind === 'empty-overwrite'),
      '台账必须留下空正文覆盖记录',
    );
  } finally {
    h.cleanup();
  }
});

test('R11-10 空正文写缺失文件 → 允许（新建空文件）', async () => {
  const h = harness({
    chunks: (n) => (n === 0 ? [text('<tf-write path="fresh.json" id="w1"></tf-write>\n'), stop()] : [stop()]),
  });
  try {
    h.driver.pushUserTask('Rewrite config.json with the cleaned JSON.');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(h.dispatched.includes('write'), '目标缺失时新建空文件必须照常派发');
    assert.equal(faults(h, 'empty-overwrite-guard').length, 0, '新建空文件不得触发守卫');
    assert.equal(
      h.driver.snapshot().records.filter((r) => r.kind === 'command' && r.name === 'tf-write' && r.status === 'failed').length,
      0,
      '新建空文件不得落 failed',
    );
  } finally {
    h.cleanup();
  }
});

test('R11-11 非空正文覆盖已有文件 → 允许', async () => {
  const h = harness({
    chunks: (n) => (n === 0 ? [text('<tf-write path="config.json" id="w1">{"a":2}</tf-write>\n'), stop()] : [stop()]),
  });
  try {
    const target = join(h.root, 'config.json');
    writeFileSync(target, '{"a":1}\n');
    h.driver.pushUserTask('Rewrite config.json with the cleaned JSON.');
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    assert.ok(h.dispatched.includes('write'), '非空正文必须照常派发');
    assert.equal(faults(h, 'empty-overwrite-guard').length, 0, '非空正文不得触发守卫');
    const ok = h.driver.snapshot().records.filter((r) => r.kind === 'command' && r.name === 'tf-write' && r.status === 'ok');
    assert.equal(ok.length, 1, '正常写入必须成功落定');
  } finally {
    h.cleanup();
  }
});
