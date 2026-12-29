// test/streambash-routing.test.ts —— tf-bash → streambash 路由与方言回归
//
// 0.6.6 起：工具面里有 `streambash`（本插件的真 Git Bash）时，Windows 上的 tf-bash
// 默认走它，而不是 pwsh/名字叫 bash 的未知执行器。显式 shellTool 优先；首选工具缺席时
// 按 streambash > pwsh > bash 回退（不把调用打到不存在的工具上）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import applyStreambash, { resolveBash, type BashResult } from '../src/entry/streambash.ts';
import {
  SingleStreamDriver,
  normalizeStreamShim,
  type DriverPorts,
  type StreamDriverConfig,
  type ToolBatchInputLike,
  type ToolBatchResultLike,
} from '../src/entry/loop.ts';

type Chunk = { type: string; [key: string]: unknown };

async function* scripted(chunks: readonly Chunk[]): AsyncGenerator<Chunk, void, undefined> {
  for (const chunk of chunks) yield chunk;
}
const text = (value: string): Chunk => ({ type: 'text-delta', index: 1, text: value });
const stop = (): Chunk => ({ type: 'finish', reason: { kind: 'stop' } });

interface Harness {
  driver: SingleStreamDriver;
  prompts: string[];
  dispatched: { name: string; args: Record<string, unknown> }[];
  cleanup: () => void;
}

function makeHarness(
  responses: ReadonlyArray<readonly Chunk[]>,
  config: Partial<StreamDriverConfig>,
  toolNames: readonly string[],
): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-streambash-route-'));
  const prompts: string[] = [];
  const dispatched: { name: string; args: Record<string, unknown> }[] = [];
  let call = 0;
  const ports: DriverPorts = {
    stream: (options) => {
      prompts.push(options.messages.map((m) => m.content.map((b) => b.text ?? '').join('')).join('\n'));
      const chunks = responses[Math.min(call, responses.length - 1)]!;
      call += 1;
      return normalizeStreamShim(scripted(chunks) as never) as never;
    },
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: input.calls.map((c) => {
        dispatched.push({ name: c.name, args: JSON.parse(c.arguments) as Record<string, unknown> });
        return { callId: c.id, result: { content: [{ type: 'text', text: 'ok' }], isError: false } };
      }),
    }),
    toolsService: {
      resolve: async () => ({ ok: true }),
      schemas: () => toolNames.map((name) => ({ name, description: 'd', parameters: { type: 'object' } })),
    } as unknown as DriverPorts['toolsService'],
    events: {
      turnStart: () => {}, stepStart: () => {}, stepEnd: () => {}, turnEnd: () => {},
      assistantMessage: () => ({ eventType: 'assistant/message', seq: 0 }),
      toolLog: () => undefined,
      finalAnswer: () => {},
    },
  };
  const driver = new SingleStreamDriver(ports, { provider: 'mock', model: 'mock', projectDir: root, ...config });
  return { driver, prompts, dispatched, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const bashTurn: readonly Chunk[] = [text('<tf-bash cmd="ls -la" id="b1"/>\n'), stop()];
const finalTurn: readonly Chunk[] = [text('<tf-final id="f1" summary="done"/>\n'), stop()];

async function runOne(config: Partial<StreamDriverConfig>, toolNames: readonly string[]): Promise<Harness> {
  const harness = makeHarness([bashTurn, finalTurn], { requireFinal: true, ...config }, toolNames);
  harness.driver.pushUserTask('列出目录');
  await harness.driver.runTurn();
  return harness;
}

test('显式 shellTool=streambash：tf-bash 派发到 streambash（即使 pwsh 也在工具面）', async () => {
  const harness = await runOne({ shellTool: 'streambash' }, ['pwsh', 'streambash']);
  try {
    assert.equal(harness.dispatched.length, 1);
    assert.equal(harness.dispatched[0]!.name, 'streambash');
    assert.equal(harness.dispatched[0]!.args['command'], 'ls -la');
    assert.match(String(harness.dispatched[0]!.args['description']), /tf-bash/);
  } finally {
    harness.cleanup();
  }
});

test('auto：工具面有 streambash 时优先它（不猜测 bash 名字背后的执行器）', async () => {
  const harness = await runOne({ shellTool: 'auto' }, ['pwsh', 'streambash']);
  try {
    assert.equal(harness.dispatched[0]!.name, 'streambash');
  } finally {
    harness.cleanup();
  }
});

test('显式 shellTool=streambash 但工具面没有它：回退 pwsh（不产生 unknown tool）', async () => {
  const harness = await runOne({ shellTool: 'streambash' }, ['pwsh']);
  try {
    assert.equal(harness.dispatched[0]!.name, 'pwsh');
  } finally {
    harness.cleanup();
  }
});

test('显式 shellTool=pwsh：显式意志优先（streambash 在场也不改）', async () => {
  const harness = await runOne({ shellTool: 'pwsh' }, ['pwsh', 'streambash']);
  try {
    assert.equal(harness.dispatched[0]!.name, 'pwsh');
  } finally {
    harness.cleanup();
  }
});

test('streambash 下 python -c 保持原样（不再落 .tf-py，PowerShell 剥引号问题不存在）', async () => {
  const command = "python -c 'print(1)'";
  const harness = makeHarness(
    [[text(`<tf-bash cmd="${command}" id="b1"/>\n`), stop()], finalTurn],
    { requireFinal: true, shellTool: 'streambash' },
    ['streambash'],
  );
  try {
    harness.driver.pushUserTask('跑一行 Python');
    await harness.driver.runTurn();
    assert.equal(harness.dispatched[0]!.args['command'], command);
  } finally {
    harness.cleanup();
  }
});

test('端到端：注册 streambash 后 tf-bash 的入参被接受并真的执行（无 unknown/参数错）', async (t) => {
  const located = resolveBash();
  if (located === undefined) {
    t.skip('本机没有可用的 Git Bash');
    return;
  }
  const registry = new Map<string, Record<string, unknown>>();
  const tools = {
    register(definition: Record<string, unknown>) {
      registry.set(String(definition['name']), definition);
      return () => registry.delete(String(definition['name']));
    },
    get(name: string) {
      return registry.get(name);
    },
    schemas() {
      return [...registry.keys()].map((name) => ({ name, description: 'd', parameters: { type: 'object' } }));
    },
    resolve: async () => ({ ok: true }),
  };
  const warnings: string[] = [];
  const host = {
    get(service: string) {
      if (service === 'tools') return tools;
      if (service === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: process.cwd() }) };
      if (service === 'logger') return { warn: (m: string) => warnings.push(m), info: () => {} };
      return undefined;
    },
  };
  const handle = applyStreambash(host as never, { bashPath: located.bashPath });
  const executed: { name: string; args: Record<string, unknown>; value?: BashResult }[] = [];
  const root = mkdtempSync(join(tmpdir(), 'tf-streambash-e2e-'));
  const ports = {
    stream: () => normalizeStreamShim(scripted([
      text('<tf-bash cmd="printf hi" description="smoke" timeout="5000" id="b1"/>\n'),
      stop(),
      text('<tf-final id="f1" summary="ok"/>\n'),
      stop(),
    ]) as never) as never,
    executeTools: async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => ({
      results: await Promise.all(input.calls.map(async (c) => {
        const definition = registry.get(c.name);
        if (definition === undefined) throw new Error(`missing tool ${c.name}`);
        const args = JSON.parse(c.arguments) as Record<string, unknown>;
        executed.push({ name: c.name, args });
        const value = await (definition['execute'] as (a: unknown, e: unknown) => Promise<BashResult>)(args, { signal: input.signal });
        executed.at(-1)!.value = value;
        return { callId: c.id, result: { content: [{ type: 'text', text: value.stdout }], isError: false } };
      })),
    }),
    toolsService: tools as never,
    events: {
      turnStart: () => {}, stepStart: () => {}, stepEnd: () => {}, turnEnd: () => {},
      assistantMessage: () => ({ eventType: 'assistant/message', seq: 0 }),
      toolLog: () => undefined,
      finalAnswer: () => {},
    },
  } as never;
  const driver = new SingleStreamDriver(ports as never, {
    provider: 'mock', model: 'mock', projectDir: root, shellTool: 'streambash', requireFinal: true,
  });
  try {
    driver.pushUserTask('跑一条命令');
    await driver.runTurn();
    assert.equal(executed.length, 1);
    assert.equal(executed[0]!.name, 'streambash');
    assert.equal(executed[0]!.args['command'], 'printf hi');
    assert.match(String(executed[0]!.args['description']), /tf-bash: printf hi/);
    assert.equal(executed[0]!.args['timeoutMs'], 5000);
    assert.equal(executed[0]!.value?.exitCode, 0);
    assert.equal(executed[0]!.value?.stdout, 'hi');
  } finally {
    handle();
    rmSync(root, { recursive: true, force: true });
  }
});

test('streambash 的 POSIX 方言事实进入 no-final 稳定前缀', async () => {
  if (process.platform !== 'win32') return; // 方言前缀只在 Windows 注入（源码 shellHintOn 平台闸）
  const harness = makeHarness(
    [[text('已经完成。\n'), stop()]],
    { shellTool: 'streambash', finalCheck: false },
    ['streambash'],
  );
  try {
    harness.driver.pushUserTask('看看目录');
    await harness.driver.runTurn();
    assert.ok(harness.prompts.length > 0);
    assert.match(harness.prompts[0]!, /tf-bash 由 POSIX shell（bash）执行/);
    assert.doesNotMatch(harness.prompts[0]!, /tf-bash 由 PowerShell 5\.1 执行/);
  } finally {
    harness.cleanup();
  }
});

for (const [shellTool, names, expected, dialect] of [
  ['auto', ['pwsh', 'streambash'], 'streambash', 'bash'],
  ['pwsh', ['streambash', 'pwsh'], 'pwsh', 'PowerShell 5.1'],
  ['streambash', ['pwsh'], 'pwsh', 'PowerShell 5.1'],
] as const) {
  test(`${shellTool} → ${expected} 的实际路由、首步提示和 python -c 处理一致`, async () => {
    const command = "python -c 'print(1)'";
    const h = makeHarness([[text(`<tf-bash cmd="${command}" id="b"/>\n`), stop()], finalTurn],
      { shellTool, toolsHint: true, functionTools: false }, names);
    try {
      h.driver.pushUserTask('检查实际 shell');
      await h.driver.runTurn();
      assert.equal(h.dispatched[0]?.name, expected);
      assert.ok(h.prompts[0]!.includes(`tf-bash 由 ${dialect} 执行`));
      if (expected === 'streambash') {
        assert.equal(h.dispatched[0]!.args.command, command);
        assert.doesNotMatch(h.prompts[0]!, /宿主 shell 是 PowerShell/);
      } else {
        assert.match(String(h.dispatched[0]!.args.command), /\.tf-py/);
        assert.doesNotMatch(h.prompts[0]!, /tf-bash 由 POSIX shell/);
      }
    } finally { h.cleanup(); }
  });
}

test('PowerShell 复合命令不作为单个 Python 脚本落盘', async () => {
  const cmd = "python -c 'print(1)'; echo 'next'";
  const h = makeHarness([[text(`<tf-bash cmd="${cmd}" id="b"/>\n`), stop()], finalTurn], { shellTool: 'pwsh' }, ['pwsh']);
  try {
    h.driver.pushUserTask('两条命令');
    await h.driver.runTurn();
    assert.equal(h.dispatched[0]!.args.command, cmd);
  } finally { h.cleanup(); }
});
