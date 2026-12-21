// test/activation.test.ts —— v0.2.1 装载期回归（事故：桌面端 "1 entry did not activate stream-agent"）
//
// 现场两行报错：
//   dsh: warning: 1 entry did not activate stream-agent
//   Error: cannot get property "ptcRuntime" without inject
//
// 两个独立缺陷，本文件分别钉住：
//   缺陷 1｜可选服务裸读：Cordis 4.x 的 ctx 是 Proxy，未 inject 的属性读取直接抛错。
//            这里用 strictCtx 复刻该行为（未声明的属性读取抛同款错误）。
//   缺陷 2｜返回值契约：函数式插件的返回值被当作 effect 收集，普通对象 = Invalid effect。
//            这里断言每个 entry 的返回值可调用。
//
// 断言口径：apply() 在"严格 ctx（会抛 inject 错）+ 无 ptcRuntime"下必须装载成功，
// 且不得因为可选服务缺失而抛错——这是 v0.2.0 完全不可用的直接原因。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import applyLoop, { authorizeSessionDataScope } from '../src/entry/loop.ts';
import applyStateHandle from '../src/entry/state-handle.ts';
import applyObsBroker from '../src/entry/obs-broker.ts';
import applyActionGate from '../src/entry/action-gate.ts';
import applyContextRender from '../src/entry/context-render.ts';
import applyControlBar from '../src/entry/control-bar.ts';
import { asPluginEffect, getService } from '../src/entry/cordis-compat.ts';

/**
 * 复刻 Cordis 4.x 的 context proxy：
 *   · 方法面（get/provide/on/effect）直接可读；
 *   · 服务只能通过 ctx.get(name) 取（无 inject 要求）；
 *   · **未声明注入**的属性读取一律抛 `cannot get property "X" without inject`。
 */
function strictCtx(services: Record<string, unknown>, injected: readonly string[] = []): Record<string, unknown> {
  const base: Record<string, unknown> = {
    get(name: string): unknown {
      return services[name];
    },
    provide(): void {},
    on(): void {},
    effect(): void {},
  };
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver);
      if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
      if (injected.includes(prop) && services[prop] !== undefined) return services[prop];
      throw new Error(`cannot get property "${prop}" without inject`);
    },
    has(target, prop) {
      if (Reflect.has(target, prop)) return true;
      return injected.includes(String(prop)) && services[String(prop)] !== undefined;
    },
  });
}

function makeServices(): { services: Record<string, unknown>; factory: () => unknown } {
  let registered: unknown = null;
  return {
    services: {
      llm: { stream: () => (async function* () {})() },
      tools: { execute: async () => ({ results: [] }), guard: () => () => {} },
      agents: {
        setFactory: (factory: unknown) => {
          registered = factory;
          return () => { registered = null; };
        },
      },
      sessions: { prepare: async () => ({}) },
      logger: { warn: () => {}, error: () => {} },
      storage: {
        backend: {
          get: () => ({
            kv: {
              open: async () => ({
                loadAll: async () => ({ tables: {}, global: null }),
                putRecord: async () => {},
                close: async () => {},
              }),
            },
          }),
        },
      },
    },
    factory: () => registered,
  };
}

test('strictCtx 复刻了 Cordis 的 inject 守卫（负向对照）', () => {
  const ctx = strictCtx({}, []);
  assert.throws(() => (ctx as Record<string, unknown>)['ptcRuntime'], /cannot get property "ptcRuntime" without inject/);
  assert.equal(ctx.get('ptcRuntime'), undefined, 'ctx.get 不要求 inject，缺失时返回 undefined');
});

test('getService：可选服务缺失 / 守卫抛错 / 桩对象属性三条路径都降级为 undefined', () => {
  const strict = strictCtx({ llm: { stream: () => {} } }, []);
  assert.equal(getService(strict, 'ptcRuntime'), undefined);
  assert.notEqual(getService(strict, 'llm'), undefined, 'ctx.get 命中的服务必须返回');

  // 非 Cordis 测试桩：服务直接挂在 ctx 上（历史用法），属性回退仍要能用
  const stub = { llm: { stream: () => {} } };
  assert.notEqual(getService(stub, 'llm'), undefined);

  // 极端桩：get 自己抛错 → 仍然不能冒泡
  const broken = { get() { throw new Error('boom'); } };
  assert.equal(getService(broken, 'anything'), undefined);
});

test('缺陷 1 回归：无 ptcRuntime 时 loop entry 必须装载成功（不再裸读属性）', () => {
  const { services, factory } = makeServices();
  const ctx = strictCtx(services, ['llm', 'tools', 'agents', 'sessions']);
  const handle = applyLoop(ctx as never, { announceTakeover: false, maxParallelToolCalls: 3, maxReentries: 8, streamIdleTimeoutMs: 30000 });
  assert.notEqual(handle, undefined);
  assert.notEqual(factory(), null, 'setFactory 必须被调用（接管才算成立）');
  assert.equal(typeof handle, 'function', '缺陷 2：返回值必须是可调用 disposer');
  handle();
  assert.equal(factory(), null, 'disposer 必须卸载 factory');
});

test('0.3.0 回归：tools 只有 getAll 时 loop entry 照常装载（resolve/schemas 已移除）', () => {
  const { services, factory } = makeServices();
  services['tools'] = {
    execute: async () => ({ results: [] }),
    guard: () => () => {},
    // 0.3.0 宿主：ToolRegistry.getAll(scope)，resolve/schemas/executable 均不存在
    getAll: () => [{ name: 'read' }, { name: 'run_code', isConcurrencySafe: () => true }],
  };
  const ctx = strictCtx(services, ['llm', 'tools', 'agents', 'sessions']);
  const handle = applyLoop(ctx as never, { announceTakeover: false });
  assert.equal(typeof handle, 'function', '返回值必须是 Cordis 合法 effect');
  assert.notEqual(factory(), null, 'setFactory 必须照常完成（工具面 API 变化不影响接管）');
  handle();
});

test('缺陷 1 回归：ptcRuntime / sessionProjections / loader / agentDefaultModel 全部缺失也不抛错', () => {
  const { services } = makeServices();
  const ctx = strictCtx(services, ['llm', 'tools', 'agents', 'sessions']);
  assert.doesNotThrow(() => {
    const handle = applyLoop(ctx as never, {});
    assert.equal(typeof handle, 'function');
  });
});

test('缺陷 1 回归：ptcRuntime 形状不符只告警、不阻断（tf-code 通道关闭）', () => {
  const { services } = makeServices();
  services['ptcRuntime'] = { notARuntime: true };
  const warnings: string[] = [];
  services['logger'] = { warn: (m: string) => warnings.push(m), error: () => {} };
  const ctx = strictCtx(services, ['llm', 'tools', 'agents', 'sessions']);
  assert.doesNotThrow(() => applyLoop(ctx as never, {}));
  assert.ok(warnings.some((w) => w.includes('ptcRuntime')), '形状不符必须告警，不静默');
});

test('缺陷 2 回归：五个 entry 的返回值都是 Cordis 合法 effect（function / null）', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tf-activation-'));
  const { services } = makeServices();
  const handles: unknown[] = [
    applyStateHandle(strictCtx(services, ['storage']) as never, { unit: 'tfAgentState', stateDir, announce: false }),
    applyObsBroker(strictCtx(services, ['tools']) as never, { announce: false }),
    applyActionGate(strictCtx(services, ['tools', 'storage']) as never, { announce: false }),
    applyContextRender(strictCtx(services, []) as never, { announce: false }),
    applyControlBar(strictCtx(services, []) as never, { announce: false, stateDir }),
  ];
  for (const handle of handles) {
    assert.equal(typeof handle, 'function', `entry 返回值必须是函数（实际 ${typeof handle}）`);
    assert.doesNotThrow(() => (handle as () => void)());
  }
});

test('asPluginEffect：句柄属性照旧可读，调用即执行 dispose', () => {
  let disposed = 0;
  const handle = asPluginEffect({ service: 'x', dispose: () => { disposed += 1; } });
  assert.equal(typeof handle, 'function');
  assert.equal(handle.service, 'x');
  handle();
  assert.equal(disposed, 1);
});

test('asPluginEffect：没有 dispose 字段时调用不抛错', () => {
  const handle = asPluginEffect({ value: 1 });
  assert.equal(handle.value, 1);
  assert.doesNotThrow(() => handle());
});

test('loop entry 兼容老式测试桩（服务直接挂在 ctx 上）', () => {
  const { services, factory } = makeServices();
  // 老桩：没有 get 方法，服务是普通属性
  const plain = { llm: services['llm'], tools: services['tools'], agents: services['agents'] };
  const handle = applyLoop(plain as never, {});
  assert.equal(typeof handle, 'function');
  assert.notEqual(factory(), null);
});

test('issue #2 回归：全部装配模板的 stream-agent inject 含 systemPrompt/sessionProjections 且不静态要求 sessionData', () => {
  const files = [
    'cordis.patch.yml',
    'preset.yml',
    'patches/takeover.yml',
    'patches/adapters-smoke.yml',
    'patches/eval-stream.yml',
    'patches/eval-stream-code-on.yml',
    'patches/eval-stream-code-off.yml',
    'patches/eval-stream-ptc.yml',
  ];
  for (const file of files) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const lines = text.split(/\r?\n/);
    const start = lines.findIndex((line) => /^\s*-\s+id:\s*stream-agent\s*$/.test(line));
    assert.notEqual(start, -1, `${file} 缺 stream-agent 行`);
    let inject: string[] | undefined;
    for (let i = start + 1; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (/^\s*-\s+id:/.test(line)) break;
      const match = /^\s*inject:\s*\[([^\]]*)\]\s*$/.exec(line);
      if (match !== null) {
        inject = match[1]!.split(',').map((s) => s.trim()).filter(Boolean);
        break;
      }
    }
    assert.ok(inject !== undefined, `${file} stream-agent 缺 inject`);
    for (const key of ['llm', 'tools', 'agents', 'sessions', 'systemPrompt', 'sessionProjections']) {
      assert.ok(inject!.includes(key), `${file} stream-agent inject 缺 ${key}`);
    }
    assert.ok(!inject!.includes('sessionData'), `${file} 不得静态 inject sessionData（0.2.x 无该服务）`);
  }
});

test('issue #2 回归：sessionData 授权子作用域仅在服务存在时创建，缺失/失败时回退父上下文', async () => {
  const childCtx = { label: 'sessionData-child' };
  let called = 0;
  let requested: string[] = [];
  let disposeChild: void | (() => void);
  const withSession = {
    get(name: string) { return name === 'sessionData' ? {} : undefined; },
    inject(deps: string[], callback: (scopeCtx: unknown) => void | (() => void)) {
      called += 1;
      requested = deps;
      disposeChild = callback(childCtx);
      return disposeChild;
    },
  };
  const resolve = authorizeSessionDataScope(withSession, () => {});
  assert.equal(called, 1);
  assert.deepEqual(requested, ['sessionData']);
  assert.equal(await resolve(), childCtx);
  assert.equal(typeof disposeChild, 'function');
  disposeChild!();
  assert.equal(await resolve(), undefined, '子作用域卸载后必须回退父上下文');

  let absentInjectCalls = 0;
  const withoutSession = {
    get() { return undefined; },
    inject() { absentInjectCalls += 1; },
  };
  assert.equal(await authorizeSessionDataScope(withoutSession)(), undefined);
  assert.equal(absentInjectCalls, 0, '0.2.x 无 sessionData 时不得创建等待中的子 fiber');

  const warnings: string[] = [];
  const failing = {
    get(name: string) { return name === 'sessionData' ? {} : undefined; },
    inject() { throw new Error('inject failed'); },
  };
  assert.equal(await authorizeSessionDataScope(failing, (message) => warnings.push(message))(), undefined);
  assert.ok(warnings.some((w) => w.includes('sessionData')), '授权失败必须告警且回退');
});

test('版本常量与 package.json 一致（发版口径唯一）', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string; bin?: Record<string, string> };
  const source = readFileSync(new URL('../src/version.ts', import.meta.url), 'utf8');
  assert.match(source, new RegExp(`VERSION = '${pkg.version.replace(/\./g, '\\.')}'`), 'src/version.ts 必须与 package.json 同版本');
  assert.ok(pkg.bin?.['dsh-stream-agent'] !== undefined, 'package.json 必须暴露 dsh-stream-agent 命令');
});

test('控制面在驱动器接管前也显示原生窗口和显式配置', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'tf-window-'));
  try {
    for (const window of [undefined, 456_789]) {
      const { services } = makeServices();
      const ctx = strictCtx(services, ['llm', 'tools', 'agents', 'sessions']);
      let runtime: { status(): { effective: { maxInputTokens: number; maxSteps: number } } } | undefined;
      ctx.provide = (key: string, value: typeof runtime) => { if (key === 'streamAgentRuntime') runtime = value; };
      const handle = applyLoop(ctx as never, { stateDir, maxInputTokens: window, maxSteps: 7 });
      try {
        const p = runtime!.status().effective;
        assert.equal(p.maxInputTokens, window ?? 1_000_000);
        assert.equal(p.maxSteps, 7);
      } finally { handle.dispose(); }
    }
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});
