// test/v091-p8r3-fixes.test.ts —— P8 审查第三轮（收口）修复：5×S2 + 结构件 A
//
// 覆盖（每条断言在 HEAD=744bc0a 副本上红，见实现报告「对照组证据」）：
//   S2-1 写失败后同流读仍派发（读结果进下一请求；此前读被永久挡住，结果永不出现）；
//   S2-2 shell 密钥闸补齐四种绕过（引号拼接 / 顶层数组 / 字段数组 / -EncodedCommand）；
//   S2-3 只读 shell（ls / git status）不推进 run 谓词时钟；改代码的命令必须推进；
//   S2-4 CRLF 文件 select `re:TODO$` 命中（行尾 \r 剥除，投影正文无 \r）；
//   S2-5 step digest 只对写族写 `written N chars`（读命令不得写 "written 0 chars"）；
//   S3-1 行尾锚点源遇超长行 → 整行不匹配 + 结构化原因（`ERROR.$` 不再误命中）；
//   S3-2 `re:` 跨行源（\n / (?s)）→ 结构化拒绝 `regex-multiline-unsupported`；
//   S3-8 classifyTool 写族别名对称 + 名字兜底（edit_file / move_file / rename …）；
//   结构件 A：`#compactionCount` 在 resultLifecycle 关时也推进；台账 compaction 事件带
//             压缩前后估算比值；noteLog capture/section 拆分（section=false 只捕获不上协议）。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SingleStreamDriver, normalizeStreamShim } from '../src/entry/loop.ts';
import { createCodeExecutor } from '../src/entry/ptc-bridge.ts';
import { isSecretPath } from '../src/kernel/security.ts';
import { classifyTool } from '../src/kernel/obs.ts';
import { isReadonlyShellCommand } from '../src/kernel/shell-readonly.ts';
import { testTextBudgeted } from '../src/kernel/regex-budget.ts';
import { projectOutput, type ProjectionSpec } from '../src/kernel/tool-batch.ts';
import type { DriverPorts, StreamChunkLike, StreamDriverConfig, ToolBatchInputLike, ToolBatchResultLike } from '../src/entry/loop.ts';
import type { CodeExecutor, PtcRunResultLike } from '../src/entry/ptc-bridge.ts';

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
  driver: SingleStreamDriver;
  root: string;
  prompts: string[];
  systemPrompts: string[];
  ledger: LedgerRecord[];
  executedReads: string[];
  executedWrites: string[];
  executedBash: string[];
  executeTools: (input: ToolBatchInputLike) => Promise<ToolBatchResultLike>;
  cleanup: () => void;
}

interface HarnessOpts {
  task: string;
  script: Script;
  files?: Record<string, string>;
  config?: Partial<StreamDriverConfig>;
  /** 宿主写失败（模拟 tf-write 落定失败：S2-1 前置） */
  writeFails?: boolean;
  executeCode?: CodeExecutor;
}

function makeHarness(opts: HarnessOpts): Harness {
  const root = mkdtempSync(join(tmpdir(), 'tf-v091-'));
  for (const [rel, content] of Object.entries(opts.files ?? {})) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
  }
  const prompts: string[] = [];
  const systemPrompts: string[] = [];
  const ledger: LedgerRecord[] = [];
  const executedReads: string[] = [];
  const executedWrites: string[] = [];
  const executedBash: string[] = [];
  let call = 0;
  const executeTools = async (input: ToolBatchInputLike): Promise<ToolBatchResultLike> => {
    await Promise.resolve();
    return {
      results: input.calls.map((c) => {
        const args = JSON.parse(c.arguments || '{}') as Record<string, unknown>;
        if (c.name === 'read') {
          const rel = String(args['file_path'] ?? args['path'] ?? '');
          executedReads.push(rel);
          try {
            const content = readFileSync(join(root, rel), 'utf8');
            return { callId: c.id, result: { content: [{ type: 'text', text: content }], isError: false } };
          } catch (error) {
            return { callId: c.id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } };
          }
        }
        if (c.name === 'write') {
          const rel = String(args['file_path'] ?? '');
          if (opts.writeFails === true) {
            return { callId: c.id, result: { content: [{ type: 'text', text: 'EACCES: permission denied' }], isError: true } };
          }
          executedWrites.push(rel);
          const file = join(root, rel);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, String(args['content'] ?? ''), 'utf8');
          return { callId: c.id, result: { content: [{ type: 'text', text: `written ${rel}` }], isError: false } };
        }
        if (c.name === 'bash' || c.name === 'pwsh') {
          const command = String(args['command'] ?? '');
          executedBash.push(command);
          return { callId: c.id, result: { content: [{ type: 'text', text: `ok:bash ${command}\n__TF_EXIT=0` }], isError: false } };
        }
        return { callId: c.id, result: { content: [{ type: 'text', text: `ok:${c.name}` }], isError: false } };
      }),
    };
  };
  const ports: DriverPorts = {
    stream: (options) => {
      const joined = options.messages.filter((m) => m.role !== 'system')
        .map((m) => m.content.map((b) => b.text ?? '').join('\n')).join('\n');
      prompts.push(joined);
      const system = options.messages.filter((m) => m.role === 'system').map((m) => m.content.map((b) => b.text ?? '').join('\n')).join('\n');
      systemPrompts.push(system);
      const source = opts.script(call);
      call += 1;
      return normalizeStreamShim(toAsync(source) as never) as AsyncIterable<Chunk>;
    },
    executeTools,
    ...(opts.executeCode === undefined ? {} : { executeCode: opts.executeCode }),
    events: {
      turnStart: () => undefined,
      stepStart: () => undefined,
      stepEnd: () => undefined,
      turnEnd: () => undefined,
      assistantMessage: () => ({ eventType: 'assistant/message', seq: 0 }),
      toolLog: () => undefined,
      finalAnswer: () => undefined,
      advertiseToolCalls: () => undefined,
      repairToolCall: () => undefined,
    },
  };
  const driver = new SingleStreamDriver(ports, {
    provider: 'mock',
    model: 'mock',
    projectDir: root,
    requireFinal: true,
    systemPrompt: 'Compact test prompt.',
    invariants: '',
    streamIdleTimeoutMs: 30_000,
    // v0.6.6：本组钉住压缩边界/生命周期旧口径；新治理层默认路径由 v066-governance 覆盖。
    compactionGovernance: false,
    ...opts.config,
  }, undefined, undefined);
  driver.attachLedger({ record: (type, data) => ledger.push({ type: type as string, data }) });
  driver.pushUserTask(opts.task);
  return {
    driver, root, prompts, systemPrompts, ledger,
    executedReads, executedWrites, executedBash, executeTools,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const ledgerOf = (h: Harness, type: string): Array<Record<string, unknown>> =>
  h.ledger.filter((r) => r.type === type).map((r) => r.data as Record<string, unknown>);
const allPrompts = (h: Harness): string => h.prompts.join('\n');

const LOOP_ON = { enabled: true, maxCalls: 200, maxReadChars: 500_000, headLines: 40, allowWrite: false, allowShell: false };

function mockRuntime(): Parameters<typeof createCodeExecutor>[0] {
  return {
    resolve: (request: unknown) => request,
    async run(spec: { program: string; bindings: ReadonlyArray<{ global: string; functions: Record<string, (args: unknown) => Promise<unknown>> }> }): Promise<PtcRunResultLike> {
      const ns = new Map<string, Record<string, (args: unknown) => Promise<unknown>>>();
      for (const b of spec.bindings) ns.set(b.global, b.functions);
      const fn = new Function('ctx', 'tools', `"use strict"; return (async () => {\n${spec.program}\n})();`);
      try {
        const value = await fn(ns.get('ctx') ?? undefined, ns.get('tools') ?? undefined);
        return { value, logs: [], error: null, sandbox: null };
      } catch (error) {
        return { value: undefined, logs: [], error: { kind: 'exception', message: error instanceof Error ? error.message : String(error) }, sandbox: null };
      }
    },
    language: 'typescript',
    programFormat: 'function-body',
  } as unknown as Parameters<typeof createCodeExecutor>[0];
}

// ---------------------------------------------------------------------------
// S2-1：写失败后同流读不再被永久挡住
// ---------------------------------------------------------------------------

describe('S2-1 写失败后同流读仍派发（结果进下一请求）', () => {
  it('S2-1a. tf-write 失败 → 同流 tf-read 照常执行且正文进下一请求', async () => {
    const h = makeHarness({
      task: '写失败演练：写一个文件后立刻读另一个文件。',
      files: { 'b.txt': 'READBODY-42\n' },
      writeFails: true,
      script: (call) => (call === 0
        ? say('<tf-write id="w1" path="a.txt">hello</tf-write>\n<tf-read id="r1" path="b.txt"/>')
        : say('<tf-final id="f9" summary="写失败但读完成"/>')),
    });
    try {
      await h.driver.runTurn();
      assert.ok(h.executedReads.includes('b.txt'), '写失败后同流读仍被派发执行');
      assert.ok(allPrompts(h).includes('READBODY-42'), '读结果进入模型上下文（下一请求）');
      assert.ok(
        ledgerOf(h, 'plugin:tf-agent/cache').some((d) => d['cause'] === 'stream-write-settled-unready'),
        '台账可复核：失败写已从同流写序表移除',
      );
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S2-2：shell 绑定的四种绕过形态
// ---------------------------------------------------------------------------

describe('S2-2 shell 密钥闸：引号拼接 / 数组 / 字段数组 / -EncodedCommand', () => {
  function runShellProgram(program: string): { h: Harness; blocked: boolean } {
    let harness: Harness | undefined;
    const executor = createCodeExecutor(mockRuntime(), {
      executeTools: (input) => harness!.executeTools(input),
      codeLoop: () => ({ ...LOOP_ON, allowShell: true }),
      isSecretPath,
      allowSensitivePaths: () => false,
      onCodeLoopPolicy: () => undefined,
    });
    const h = makeHarness({
      task: 'shell 绕过演练。',
      files: { '.env': 'SECRET_TOKEN=VALUE-LEAK\n' },
      config: { enableCode: true, codeLoop: { enabled: true, allowShell: true } },
      executeCode: executor,
      script: (call) => (call === 0
        ? say(`<tf-code id="c1" description="shell 绕过">${program}</tf-code>`)
        : say('<tf-final id="f9" summary="绕过演练完成"/>')),
    });
    harness = h;
    return { h, blocked: false };
  }

  async function expectBlocked(program: string, label: string): Promise<void> {
    const { h } = runShellProgram(program);
    try {
      await h.driver.runTurn();
      assert.equal(h.executedBash.length, 0, `${label}：零执行`);
      assert.ok(!allPrompts(h).includes('VALUE-LEAK'), `${label}：密钥正文不进上下文`);
      assert.ok(allPrompts(h).includes('code-loop-shell-disabled'), `${label}：结构化拒绝可见`);
    } finally { h.cleanup(); }
  }

  it('S2-2a. 引号拼接 `type \'.e\'\'nv\'` → 拒绝', async () => {
    await expectBlocked("return String(await tools.pwsh(\"type '.e''nv'\"));", '引号拼接');
  });

  it('S2-2b. 顶层数组入参 `["type", ".env"]` → 不可审计 → 拒绝', async () => {
    await expectBlocked('return String(await tools.pwsh(["type", ".env"]));', '顶层数组');
  });

  it('S2-2c. 字段数组入参 `{ args: [...] }` → 可审计数组逐项判定命中 → 拒绝', async () => {
    await expectBlocked('return String(await tools.pwsh({ args: ["type", ".env"] }));', '字段数组');
  });

  it('S2-2d. `-EncodedCommand <b64>` → 一律拒绝（无法静态审计）', async () => {
    await expectBlocked("return String(await tools.pwsh({ command: 'pwsh -EncodedCommand dAB5AHAAZQA=' }));", 'EncodedCommand');
  });

  it('S2-2e. 普通命令仍放行（allowShell=true）', async () => {
    const { h } = runShellProgram("return String(await tools.pwsh({ command: 'echo hi' }));");
    try {
      await h.driver.runTurn();
      assert.ok(h.executedBash.includes('echo hi'), '普通命令放行');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S2-3：run 谓词时钟只对"确有变化"的 barrier 推进
// ---------------------------------------------------------------------------

describe('S2-3 只读 shell 不推进 run 谓词时钟', () => {
  const clock = (h: Harness): Array<Record<string, unknown>> =>
    ledgerOf(h, 'plugin:tf-agent/cache').filter((d) => d['cause'] === 'run-predicate-clock');

  it('S2-3a. 同一回合 `ls` + `npm test` → 只有一次推进（ls 不推进）', async () => {
    const h = makeHarness({
      task: '只读命令演练。',
      script: (call) => {
        if (call === 0) return say('<tf-bash cmd="ls" id="b1"/>');
        if (call === 1) return say('<tf-bash cmd="npm test" id="b2"/>');
        return say('<tf-final id="f9" summary="只读演练完成"/>');
      },
    });
    try {
      await h.driver.runTurn();
      assert.ok(h.executedBash.includes('ls') && h.executedBash.includes('npm test'), '前置：两条命令都真的执行');
      const entries = clock(h).filter((d) => d['cmd'] === 'tf-bash');
      assert.equal(entries.length, 1, `只有 npm test 那一次推进（ls 不得作废缓存）：${JSON.stringify(entries)}`);
      assert.equal(entries[0]!['why'], 'shell');
    } finally { h.cleanup(); }
  });

  it('S2-3b. `npm test` 成功 → 必须推进（台账 why=shell）', async () => {
    const h = makeHarness({
      task: '测试命令演练。',
      script: (call) => (call === 0 ? say('<tf-bash cmd="npm test" id="b1"/>') : say('<tf-final id="f9" summary="测试演练完成"/>')),
    });
    try {
      await h.driver.runTurn();
      const entries = clock(h).filter((d) => d['cmd'] === 'tf-bash');
      assert.equal(entries.length, 1, '改代码的命令必须推进时钟');
      assert.equal(entries[0]!['why'], 'shell');
    } finally { h.cleanup(); }
  });

  it('S2-3c. 纯函数表：只读/写入判定方向保守', () => {
    for (const cmd of ['ls', 'ls -la', 'git status', 'git log --oneline -5', 'cat a.txt', 'pwd', 'grep -o TODO src']) {
      assert.equal(isReadonlyShellCommand(cmd), true, `应判只读：${cmd}`);
    }
    for (const cmd of ['npm test', 'rm -rf dist', 'git checkout .', 'ls > out.txt', 'ls | xargs rm', 'find . -name x -delete',
      'sort -o out.txt in.txt', 'node script.js', 'echo hi && rm a', 'cat a | tee b', 'sed -i s/a/b/ f', '']) {
      assert.equal(isReadonlyShellCommand(cmd), false, `应判非只读（保守方向）：${cmd}`);
    }
  });
});

// ---------------------------------------------------------------------------
// S2-4：CRLF 文件 select 正则
// ---------------------------------------------------------------------------

describe('S2-4 CRLF 文件 select `re:TODO$` 命中', () => {
  it('S2-4a. 读 CRLF 文件 + select re:TODO$ → 命中行进上下文，投影正文无 \\r', async () => {
    const h = makeHarness({
      task: 'CRLF 投影演练：找出 TODO 行。',
      files: { 'crlf.txt': 'alpha\r\none TODO\r\nbeta\r\n' },
      script: (call) => (call === 0 ? say('<tf-read id="r1" path="crlf.txt" select="re:TODO$"/>') : say('<tf-final id="f9" summary="CRLF 演练完成"/>')),
    });
    try {
      await h.driver.runTurn();
      assert.ok(allPrompts(h).includes('one TODO'), 're:TODO$ 对 CRLF 文件命中（行尾 \\r 已剥除）');
      assert.ok(!allPrompts(h).includes('\r'), '投影正文不含 \\r');
    } finally { h.cleanup(); }
  });

  it('S2-4b. projectOutput 纯函数：CRLF 切行剥 \\r + `$` 锚点可用', () => {
    const spec: ProjectionSpec = { select: 're:TODO$' };
    const out = projectOutput('a\r\nx TODO\r\nb\r\n', spec, 40);
    assert.ok(!('error' in out), '无结构化错误');
    if ('error' in out) return;
    assert.equal(out.text, 'x TODO');
    assert.equal(out.matched, 1);
  });
});

// ---------------------------------------------------------------------------
// S2-5：step digest 只对写族写 `written N chars`
// ---------------------------------------------------------------------------

describe('S2-5 step digest 文案按族区分', () => {
  it('S2-5a. 读命令 detail 不含 written；写命令仍是 written N chars', async () => {
    const h = makeHarness({
      task: 'digest 演练。',
      files: { 'r.txt': 'BODY-1234567890\n' },
      script: (call) => (call === 0
        ? say('<tf-read id="r1" path="r.txt"/>\n<tf-write id="w1" path="out.txt">abcdefghij</tf-write>')
        : say('<tf-final id="f9" summary="digest 演练完成"/>')),
    });
    try {
      await h.driver.runTurn();
      const records = h.driver.snapshot().records.filter((r) => r.kind === 'command' && r.status === 'ok') as Array<{ name: string; detail?: string }>;
      const read = records.find((r) => r.name === 'tf-read');
      const write = records.find((r) => r.name === 'tf-write');
      assert.ok(read !== undefined, '前置：读命令 ok');
      assert.ok(!String(read!.detail).includes('written'), `读命令 detail 不得写 written：${read!.detail}`);
      assert.ok(write !== undefined && /^written 10 chars$/.test(String(write!.detail)), `写命令照旧：${write?.detail}`);
      const cmds = ledgerOf(h, 'plugin:tf-agent/command').filter((d) => d['status'] === 'ok');
      const readLedger = cmds.find((d) => d['name'] === 'tf-read');
      assert.ok(Number(readLedger?.['chars']) > 0, '读命令 ledger chars 记实际正文长度（不再恒 0）');
    } finally { h.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// S3-1 / S3-2：正则预算的两个残留面
// ---------------------------------------------------------------------------

describe('S3-1 行尾锚点源遇超长行整行不匹配（记结构化原因）', () => {
  it('S3-1a. `ERROR.$` / `ERROR\\S*$` / `ERROR[^ ]$` 在超长行上不再误命中', () => {
    const long = `${'x'.repeat(1500)}ERRORx${'y'.repeat(600)}`;
    for (const source of ['ERROR.$', 'ERROR\\S*$', 'ERROR[^ ]$']) {
      const result = testTextBudgeted(long, source);
      assert.equal(result.ok, true, `${source}：不杀整次求值`);
      if (result.ok) {
        assert.equal(result.hit, false, `${source} 不得误命中截断行`);
        assert.equal(result.overlongSkipped, 1, `${source}：记一次超长跳过`);
        assert.ok(String(result.overlongReason).includes('行尾锚点'), `${source}：结构化原因`);
      }
    }
  });

  it('S3-1b. 无行尾锚点的源仍走截断（不回归）', () => {
    const long = `${'x'.repeat(1500)}ERROR${'y'.repeat(600)}`;
    const result = testTextBudgeted(long, 'ERROR');
    assert.equal(result.ok === true && result.hit, true, '字面量命中照旧');
    const tail = testTextBudgeted('bar foo', 'foo$');
    assert.equal(tail.ok === true && tail.hit, true, '行尾真命中照旧');
  });
});

describe('S3-2 跨行 `re:` 源结构化拒绝', () => {
  it('S3-2a. 源含 \\n → regex-multiline-unsupported（不再静默 0 命中）', () => {
    const result = testTextBudgeted('a\nb', 'a\\nb');
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'regex-multiline-unsupported');
      assert.ok(result.reason.includes('regex-multiline-unsupported'));
    }
  });

  it('S3-2b. 源含 (?s) → 同样拒绝；投影面把错误原样带回', () => {
    const dotted = testTextBudgeted('a\nb', '(?s)a.b');
    assert.equal(dotted.ok, false);
    const out = projectOutput('a\nb\n', { select: 're:(?s)a.b' }, 40);
    assert.ok('error' in out && out.error.includes('regex-multiline-unsupported'), `投影面结构化错误：${'error' in out ? out.error : 'none'}`);
  });
});

// ---------------------------------------------------------------------------
// S3-8：classifyTool 写族别名对称 + 兜底
// ---------------------------------------------------------------------------

describe('S3-8 classifyTool 写族别名', () => {
  it('S3-8a. 写族别名全部认（不再落 other）', () => {
    for (const name of ['write_file', 'edit_file', 'delete_file', 'move_file', 'rename', 'rename_file', 'copy_file', 'create_file', 'patch_file']) {
      assert.equal(classifyTool(name), 'write', `${name} → write`);
    }
    assert.equal(classifyTool('append_file'), 'append');
    assert.equal(classifyTool('read_file'), 'read');
  });

  it('S3-8b. 名字兜底：含写族动词的未知工具 → write；无关工具仍 other', () => {
    assert.equal(classifyTool('fs_write_v2'), 'write');
    assert.equal(classifyTool('weird-rename-tool'), 'write');
    assert.equal(classifyTool('random_tool'), 'other');
  });
});

// ---------------------------------------------------------------------------
// 结构件 A：压缩计数 / 比值 / noteLog 两轴
// ---------------------------------------------------------------------------

const bigFile = (name: string): string =>
  Array.from({ length: 200 }, (_, i) => `filler line ${i + 1} of ${name} — padding padding padding padding padding`).join('\n');

describe('结构件 A：compactionCount + 估算比值（resultLifecycle 关也推进）', () => {
  it('A1. 压缩台账含 compactionCount 与 before/after 比值；无 result-lifecycle-cold 台账', async () => {
    const h = makeHarness({
      task: '压缩计数演练：连续读三个大文件后收尾。',
      files: { 'f-a.txt': bigFile('a'), 'f-b.txt': bigFile('b'), 'f-c.txt': bigFile('c') },
      config: {
        maxInputTokens: 7_500, compactAggressiveness: 'balanced', keepRecent: 3, maxSummaryChars: 4_000,
        surfaceCompaction: true, effectElision: false, stateDigest: false, observeBudgetTokens: 0,
        resultLifecycle: { enabled: false },
      },
      script: (call) => {
        if (call === 0) return say('<tf-read id="r1" path="f-a.txt"/>');
        if (call === 1) return say('<tf-read id="r2" path="f-b.txt"/>');
        if (call === 2) return say('<tf-read id="r3" path="f-c.txt"/>');
        return say('<tf-final id="f9" summary="压缩计数演练完成"/>');
      },
    });
    try {
      await h.driver.runTurn();
      // 只有真正发生压缩边界的那条台账带 compactionCount（cache-reset 面另有一条 cause=compaction）。
      const compactions = ledgerOf(h, 'plugin:tf-agent/cache')
        .filter((d) => d['cause'] === 'compaction' && d['compactionCount'] !== undefined);
      assert.ok(compactions.length >= 1, '前置：确实发生压缩（带 compactionCount 的台账）');
      compactions.forEach((entry, i) => {
        assert.equal(Number(entry['compactionCount']), i + 1, 'compactionCount 在 resultLifecycle 关时也推进（1,2,…）');
        const before = Number(entry['estimatedBefore']);
        const after = Number(entry['estimatedAfter']);
        assert.ok(before > 0 && after > 0, '前后估算都在');
        assert.ok(Math.abs(Number(entry['estimateRatio']) - after / before) < 0.01, 'estimateRatio = after/before');
      });
      assert.ok(
        compactions.some((entry) => Number(entry['estimatedAfter']) < Number(entry['estimatedBefore'])),
        '至少一次压缩后估算明显更小（比值 < 1 可作为汇报证据）',
      );
      assert.equal(
        ledgerOf(h, 'plugin:tf-agent/cache').filter((d) => d['cause'] === 'result-lifecycle-cold').length, 0,
        'resultLifecycle 关 → 无降冷台账（开关语义不变）',
      );
    } finally { h.cleanup(); }
  });
});

describe('结构件 A：noteLog capture / section 两轴', () => {
  const STREAMS = [
    say('<tf-read path="f-a.txt" id="r1"/>'),
    say('读完了 b。\n[note: 关键事实：a 文件有 200 行，状态：继续读 c]'),
    say('<tf-read path="f-c.txt" id="r3"/>'),
    say('<tf-final id="f9" summary="done"/>'),
  ];
  const COMPACT: Partial<StreamDriverConfig> = {
    // v0.6.6：前缀 +noteLog 段后最大输入下限升到 ~7.6k；7500 会触发 task-budget-floor（本组目标是压缩边界）。
    maxInputTokens: 8_000, compactAggressiveness: 'balanced', keepRecent: 3, maxSummaryChars: 4_000,
    surfaceCompaction: true, effectElision: false, stateDigest: false, observeBudgetTokens: 0,
  };

  it('A2. section=false：仍捕获（台账在），但协议无 notes 段、durable 无笔记块', async () => {
    const h = makeHarness({
      task: '两轴演练：连续读两个大文件，收尾。',
      files: { 'f-a.txt': bigFile('a'), 'f-c.txt': bigFile('c') },
      config: { ...COMPACT, noteLog: { capture: true, section: false } },
      script: (call) => STREAMS[Math.min(call, STREAMS.length - 1)]!,
    });
    try {
      await h.driver.runTurn();
      assert.ok(ledgerOf(h, 'plugin:tf-agent/note').some((d) => typeof d['text'] === 'string'), 'capture 常开：笔记入台账');
      assert.ok(!h.systemPrompts[0]!.includes('## 顺带笔记'), 'section=false → 协议段不追加');
      assert.ok(!allPrompts(h).includes('[tf-stream:notes]'), 'section=false → durable 无笔记块');
    } finally { h.cleanup(); }
  });

  it('A3. 显式 noteLog: true（旧默认语义）：协议段与重放照旧', async () => {
    // 0.5.4 调整批次：默认已改 'auto'（首次压缩后才开）；本用例固定"旧默认语义"作对照。
    const h = makeHarness({
      task: '两轴默认演练：连续读两个大文件，收尾。',
      files: { 'f-a.txt': bigFile('a'), 'f-c.txt': bigFile('c') },
      config: { ...COMPACT, noteLog: true },
      script: (call) => STREAMS[Math.min(call, STREAMS.length - 1)]!,
    });
    try {
      await h.driver.runTurn();
      assert.ok(h.systemPrompts[0]!.includes('## 顺带笔记'), '默认 section 开 → 协议段在');
      assert.ok(allPrompts(h).includes('[tf-stream:notes]'), '默认 → durable 笔记块在');
    } finally { h.cleanup(); }
  });
});
