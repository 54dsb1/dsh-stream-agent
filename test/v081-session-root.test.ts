// test/v081-session-root.test.ts —— 桌面端未配置 projectDir 时会话 cwd 必须作为文件根
//
// 回归事故：DSH profile 未显式设置 projectDir 时，driver 的 #fileRoot 与 revisionFacts
// 回退到进程 cwd（桌面端 = DSH profile 目录），导致：
//   1. profile 里恰好存在的同名文件（package.json / pnpm-workspace.yaml）让工作区同名新文件
//      的 tf-write 被 read_required 误拒；
//   2. 变更回执的 workspace 变成 profile 目录，快照/回退/台账错位。
// 期望：projectDir 未配置时回落会话 cwd；显式 projectDir 时仍以 projectDir 为准。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim, resolveSessionDirectory } from '../src/entry/loop.ts';
import type { DriverPorts, StreamChunkLike, StreamDriverConfig, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';
import type { ChangeEntry } from '../src/kernel/change-store.ts';

type Chunk = StreamChunkLike;
const text = (t: string): Chunk => ({ type: 'text-delta', index: 1, text: t }) as Chunk;
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } }) as Chunk;
async function* scripted(chunks: readonly Chunk[]): AsyncGenerator<Chunk, void, undefined> {
  for (const c of chunks) yield c;
}

interface Harness {
  driver: SingleStreamDriver;
  workspace: string;
  receipts: ChangeEntry[];
  outputs: () => Array<{ name?: string; status?: string; detail?: string }>;
  cleanup: () => void;
}

function makeHarness(responses: ReadonlyArray<readonly Chunk[]>, config: Partial<StreamDriverConfig> = {}): Harness {
  const workspace = mkdtempSync(join(tmpdir(), 'tf-session-root-'));
  const targetRoot = typeof config.projectDir === 'string' && config.projectDir !== '' ? resolve(config.projectDir) : workspace;
  const receipts: ChangeEntry[] = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: () => {
      const chunks = responses[Math.min(call, responses.length - 1)]!;
      call += 1;
      return normalizeStreamShim(scripted(chunks) as never) as AsyncIterable<Chunk>;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
        const args = JSON.parse(c.arguments) as Record<string, unknown>;
        try {
          if (c.name === 'write') {
            const file = join(targetRoot, String(args['file_path'] ?? ''));
            writeFileSync(file, String(args['content'] ?? ''), 'utf8');
            return { callId: c.id, result: { content: [{ type: 'text', text: 'Created' }], isError: false } };
          }
          if (c.name === 'read') {
            return { callId: c.id, result: { content: [{ type: 'text', text: 'raw' }], isError: false } };
          }
        } catch (error) {
          return { callId: c.id, result: { content: [{ type: 'text', text: String(error) }], isError: true } };
        }
        return { callId: c.id, result: { content: [{ type: 'text', text: `ok:${c.name}` }], isError: false } };
      }),
    }),
    revisionFacts: {
      revision(path: string): string | null {
        try {
          const file = resolve(targetRoot, path);
          if (!statSync(file).isFile()) return null;
          return createHash('sha256').update(readFileSync(file)).digest('hex');
        } catch {
          return null;
        }
      },
    },
    onChangeReceipt: (entry) => { receipts.push(entry); },
    events: {
      turnStart: () => {}, stepStart: () => {}, stepEnd: () => {}, turnEnd: () => {},
      assistantMessage: () => ({ eventType: 'assistant/message', seq: 0 }),
      toolLog: () => undefined,
      finalAnswer: () => {},
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock', model: 'mock', streamIdleTimeoutMs: 30_000, mode: 'b', ...config,
  });
  driver.setSessionCwd(workspace);
  return {
    driver, workspace, receipts,
    outputs: () => {
      const recs = driver.snapshot().records as Array<{ kind?: string; id?: string; name?: string; status?: string; detail?: string }>;
      const byId = new Map<string, { name?: string; status?: string; detail?: string }>();
      for (const r of recs) if (r.kind === 'command' && typeof r.id === 'string') byId.set(r.id, r);
      return [...byId.values()];
    },
    cleanup: () => rmSync(workspace, { recursive: true, force: true }),
  };
}

test('projectDir 未配置：文件根随 session cwd，profile 同名文件不触发 read_required/回执错位', async () => {
  const h = makeHarness([
    [text('<tf-write path="package.json" id="w1">{"name":"x"}\n</tf-write>\n'), stop()],
    [text('<tf-final id="f1" summary="完成"/>\n'), stop()],
  ]);
  try {
    const before = existsSync(join(h.workspace, 'package.json'));
    assert.equal(before, false);
    h.driver.pushUserTask('新建 package.json');
    await h.driver.runTurn();
    const cmd = h.outputs().find((r) => r.id === 'w1');
    assert.equal(cmd?.status, 'ok', `不得因 profile 目录同名文件被 read_required 误拒：${cmd?.detail ?? ''}`);
    assert.equal(h.receipts.length, 1);
    assert.equal(h.receipts[0]!.workspace, resolve(h.workspace), '回执 workspace 必须是会话工作区，而不是进程 cwd');
    assert.equal(h.receipts[0]!.beforeHash, 'missing');
    assert.notEqual(h.receipts[0]!.afterHash, 'missing');
  } finally {
    h.cleanup();
  }
});

test('宿主 workingDirectory.get(session) 优先于 header.cwd 与部署默认目录（0.4.0 环境目录）', () => {
  const session = { header: { cwd: 'C:/stale/header' } };
  assert.equal(resolveSessionDirectory(session, { defaultDirectory: 'C:/default', get: () => '/workspace/environment' }), '/workspace/environment');
  assert.equal(resolveSessionDirectory(session, { defaultDirectory: 'C:/default' }), 'C:/stale/header');
  assert.equal(resolveSessionDirectory({ header: {} }, { defaultDirectory: 'C:/default', get: () => { throw new Error('not ready'); } }), 'C:/default');
  assert.equal(resolveSessionDirectory({ header: { cwd: '' } }, { get: () => '' }), undefined);
});

test('显式 projectDir 与 session cwd 不同：仍以 projectDir 作为文件根（既有语义保持）', async () => {
  const proj = mkdtempSync(join(tmpdir(), 'tf-project-root-'));
  const h = makeHarness([
    [text('<tf-write path="a.txt" id="w1">a\n</tf-write>\n'), stop()],
    [text('<tf-final id="f1" summary="完成"/>\n'), stop()],
  ], { projectDir: proj });
  try {
    // 空字符串 cwd 必须归一为未提供，不能压过显式 projectDir。
    h.driver.setSessionCwd('');
    h.driver.pushUserTask('写文件');
    await h.driver.runTurn();
    assert.equal(existsSync(join(proj, 'a.txt')), true, '写入必须落到显式 projectDir');
    assert.equal(h.receipts.length, 1);
    assert.equal(h.receipts[0]!.workspace, resolve(proj));
    assert.equal(h.receipts[0]!.beforeHash, 'missing');
    assert.notEqual(h.receipts[0]!.afterHash, 'missing');
  } finally {
    h.cleanup();
    rmSync(proj, { recursive: true, force: true });
  }
});
