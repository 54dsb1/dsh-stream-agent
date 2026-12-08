// test/v062-r6-fixes.test.ts —— 0.6.2 第六轮回归：headless 单回合的 yield + 自写文件改写
//
// Bug A（code-lcb-3779）：finalCheck=false 的评测臂是单回合 `--json` 形态，没有"下一回合"。
//   模型已解题，却在流末发 tf-yield / tf-final status="partial"，旧实现把它判成
//   turn_end blocked（"任务未完成；下一回合继续"），DSH 进程 exit 1。
//   修复：finalCheck=false 时 yield 视为正常收束（bench 对工作区评分）；finalCheck=true
//   保留 blocked 语义。
//
// Bug B（office-ssb-41-47）：模型先 tf-write 了 build.py，随后想整文件重写同一路径，
//   被 revision guard 判 read_required（写后 noteWrite 在无读观察时是空操作）。
//   修复：本任务自写路径在守卫判定前按当前 revision 登记全文读观察；模型没写过的
//   已存在文件仍必须先 tf-read。

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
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
  withRevisionFacts?: boolean;
}) {
  const root = mkdtempSync(join(tmpdir(), 'tf-r6-'));
  const requests: StreamRequestOptions[] = [];
  let call = 0;
  const revisionOf = (path: string): string | null => {
    try {
      return createHash('sha256').update(readFileSync(join(root, path))).digest('hex');
    } catch {
      return null;
    }
  };
  const ports: DriverPorts = {
    stream: (options) => {
      requests.push(options);
      const list = opts.chunks(call++);
      return normalizeStreamShim((async function* () { for (const c of list) yield c; })());
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
        const args = JSON.parse(c.arguments || '{}') as Record<string, unknown>;
        if (c.name === 'write' || c.name === 'append') {
          const target = String(args['file_path'] ?? args['path'] ?? '');
          const body = String(args['content'] ?? args['text'] ?? '');
          if (target !== '') {
            mkdirSync(dirname(join(root, target)), { recursive: true });
            writeFileSync(join(root, target), body, 'utf8');
          }
          return { callId: c.id, result: { content: [{ type: 'text', text: `Wrote ${body.length} bytes to ${target}` }], isError: false } };
        }
        return { callId: c.id, result: { content: [{ type: 'text', text: `${c.name}:ok` }], isError: false } };
      }),
    }),
    events: {
      turnStart: () => {}, stepStart: () => {},
      assistantMessage: () => ({ eventType: 'assistant/message' as const }),
      stepEnd: () => {}, turnEnd: () => {}, toolLog: () => undefined, finalAnswer: () => {},
      advertiseToolCalls: () => undefined,
    },
    ...(opts.withRevisionFacts === true ? { revisionFacts: { revision: revisionOf } } : {}),
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock',
    model: 'mock-r6',
    projectDir: root,
    finalCheck: false,
    writeReceiptReentry: false,
    taskState: false,
    ...opts.config,
  });
  driver.setIdentity('s-r6', 't');
  driver.setAgent({ session: { id: 's-r6', header: { id: 's-r6' }, append() { return { seq: 1 }; } }, id: 'a' });
  driver.pushUserTask('按步骤执行后收尾');
  return {
    driver, requests, root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function statuses(h: ReturnType<typeof harness>): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of h.driver.snapshot().records) {
    if (r.kind === 'command' && r.id !== undefined) out.set(r.id, String(r.status));
  }
  return out;
}

// ---------------------------------------------------------------- A. yield 语义

test('A1. finalCheck=false：tf-yield 收束为 completed，不再 blocked/exit1', async () => {
  const h = harness({
    chunks: () => [text('<tf-yield id="y1" summary="solution.py 已写好；单回合到此"/>\n'), stop()],
  });
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
  } finally {
    h.cleanup();
  }
});

test('A2. finalCheck=false：tf-final status="partial" 同样收束为 completed', async () => {
  const h = harness({
    chunks: () => [text('<tf-final id="f1" summary="half done" status="partial"/>\n'), stop()],
  });
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
  } finally {
    h.cleanup();
  }
});

test('A3. finalCheck=true：tf-yield 仍保持 blocked（既有语义不回退）', async () => {
  const h = harness({
    config: { finalCheck: true },
    chunks: () => [text('<tf-yield id="y1" summary="still working"/>\n'), stop()],
  });
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'blocked', JSON.stringify(reason));
    assert.match(reason.kind === 'blocked' ? (reason.detail ?? '') : '', /yielded/);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- B. 自写文件改写

test('B1. 本任务自写文件可再次整文件改写（不再 read_required）', async () => {
  const h = harness({
    withRevisionFacts: true,
    chunks: () => [
      text('<tf-write path="build.py" id="w1">print("v1")\n</tf-write>\n'),
      text('<tf-write path="build.py" id="w2">print("v2")\n</tf-write>\n'),
      stop(),
    ],
  });
  try {
    const reason = await h.driver.runTurn();
    assert.equal(reason.kind, 'completed', JSON.stringify(reason));
    const st = statuses(h);
    assert.equal(st.get('w1'), 'ok');
    assert.equal(st.get('w2'), 'ok', `自写文件改写不得被拒：${JSON.stringify([...st])}`);
    assert.equal(readFileSync(join(h.root, 'build.py'), 'utf8'), 'print("v2")\n');
    assert.ok(!h.driver.snapshot().records.some((r) => r.kind === 'command' && r.id === 'w2' && String(r.detail ?? '').includes('read_required')));
  } finally {
    h.cleanup();
  }
});

test('B2. 非自写已存在文件仍必须先读（read_required 未被削弱）', async () => {
  const h = harness({
    withRevisionFacts: true,
    chunks: () => [text('<tf-write path="existing.py" id="w1">print("hijack")\n</tf-write>\n'), stop()],
  });
  try {
    writeFileSync(join(h.root, 'existing.py'), 'print("original")\n', 'utf8');
    const reason = await h.driver.runTurn();
    const st = statuses(h);
    assert.equal(st.get('w1'), 'rejected', `未读改写必须被拒：${JSON.stringify([...st])}`);
    assert.equal(readFileSync(join(h.root, 'existing.py'), 'utf8'), 'print("original")\n');
    const rec = [...h.driver.snapshot().records].reverse()
      .find((r) => r.kind === 'command' && r.id === 'w1' && r.status === 'rejected');
    assert.match(String(rec?.detail ?? ''), /read_required/);
    // blocked/completed 不是本测重点；unread 改写不得改动文件即可。
    assert.ok(reason.kind === 'completed' || reason.kind === 'blocked');
  } finally {
    h.cleanup();
  }
});
