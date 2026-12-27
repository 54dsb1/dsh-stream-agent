// test/desktop-ui.test.ts —— 桌面控制页的静态契约与宿主路由（v0.2.1）
//
// 这组测试盯的是两个"装错就整页起不来"的点：
//   1. dsh-client-modules 以包为单位扫描 dsh.client。主包已有七个 entry，
//      若主包声明 dsh.client 会抛多源错误，整个客户端 boot 失败。
//   2. ui/client.js 由宿主原样拼接进 boot 包，语法错误同样会炸 boot。
//      这里用 new Function 只编译不执行（顶层 window 由浏览器提供）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { handleControlRequest } from '../ui/index.js';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function readJson(path: string): any {
  return JSON.parse(readFileSync(join(pkgRoot, path), 'utf8'));
}

function makeRes(): any {
  return {
    status: 0,
    headers: {},
    payload: '',
    writeHead(status: number, headers?: Record<string, string>) {
      this.status = status;
      this.headers = headers ?? {};
    },
    end(chunk?: string) {
      this.payload = chunk ?? '';
    },
  };
}

function makeReq(options: {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  remoteAddress?: string;
} = {}): any {
  const req = new EventEmitter() as any;
  req.method = options.method ?? 'GET';
  req.headers = options.headers ?? {};
  req.socket = { remoteAddress: options.remoteAddress ?? '127.0.0.1' };
  req.body = options.body;
  return req;
}

async function invoke(ctx: any, req: any): Promise<any> {
  const res = makeRes();
  const promise = handleControlRequest(ctx, req, res);
  if (req.body !== undefined) {
    req.emit('data', Buffer.from(req.body));
    req.emit('end');
  }
  await promise;
  return res;
}

function runtimeStub(overrides: Record<string, unknown> = {}): any {
  const calls: string[] = [];
  const status = {
    version: '0.5.0',
    takeover: true,
    channel: 'standard',
    channelSource: 'file',
    channelLocked: false,
    tier: 'standard',
    tierSource: 'file',
    tierLocked: false,
    lang: 'zh',
    langSource: 'file',
    langLocked: false,
    effective: {
      maxSteps: 24,
      maxInputTokens: 20000,
      compactAggressiveness: 'balanced',
      surfacePolicy: 'reserved-only',
    },
    channels: [],
    tiers: [],
    legacyModes: [],
    updatedAt: '2026-11-22T00:00:00.000Z',
    stateFile: '/tmp/control.json',
    ...overrides,
  };
  return {
    calls,
    status: () => status,
    setChannel(channel: string) {
      calls.push(`channel:${channel}`);
      return { ok: true, persisted: true };
    },
    setTier(tier: string) {
      calls.push(`tier:${tier}`);
      return { ok: true, persisted: true };
    },
    setLang(lang: string) {
      calls.push(`lang:${lang}`);
      return { ok: true, persisted: true };
    },
  };
}

function ctxWith(services: Record<string, unknown>): any {
  return {
    get(name: string) {
      if (name === 'connection') return { admit: () => ({ peer: {} }) };
      return services[name];
    },
  };
}

test('包声明：主包不得有 dsh.client，UI 子包必须声明 web + ./client', () => {
  const root = readJson('package.json');
  const ui = readJson('ui/package.json');
  assert.equal(root.dsh.client, undefined, '主包声明 dsh.client 会让 dsh-client-modules 抛多源错误');
  assert.equal(ui.dsh?.client?.platform, 'web');
  assert.equal(ui.exports?.['./client'], './client.js');
  assert.ok(ui.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-layout'));
  assert.ok(ui.dsh.client.external.includes('react'));
  assert.ok(root.files.includes('ui/'), 'npm 包必须带上 ui/');
});

test('客户端 bundle：__ModuleLoader__ 包装、id、apply/inject 全部合规', () => {
  const source = readFileSync(join(pkgRoot, 'ui', 'client.js'), 'utf8');
  let captured: any;
  const fakeWindow = { __ModuleLoader__: { load(definition: any) { captured = definition; } } };
  const fakeRequire = () => ({
    createElement() {},
    useState() {},
    useEffect() {},
    useCallback() {},
    useMemo() {},
  });

  assert.doesNotThrow(() => new Function('window', 'require', source)(fakeWindow, fakeRequire));
  assert.equal(captured?.id, '@hugesb/dsh-stream-agent-ui');

  const exports = captured.factory(fakeRequire);
  assert.equal(typeof exports.apply, 'function');
  assert.deepEqual(exports.inject, ['slots']);
  assert.equal(exports.ROUTE, '/stream-agent/control');
});

test('文案表：中英键集合完全一致，且没有空串或遗漏翻译', () => {
  const source = readFileSync(join(pkgRoot, 'ui', 'client.js'), 'utf8');
  let captured: any;
  const fakeWindow = { __ModuleLoader__: { load(definition: any) { captured = definition; } } };
  new Function('window', 'require', source)(fakeWindow, () => ({}));
  const TEXT = captured.factory(() => ({})).TEXT;

  const flatten = (node: any, prefix = ''): Map<string, unknown> => {
    const out = new Map<string, unknown>();
    for (const [key, value] of Object.entries(node)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (value && typeof value === 'object') {
        for (const [k, v] of flatten(value, path)) out.set(k, v);
      } else {
        out.set(path, value);
      }
    }
    return out;
  };

  const zh = flatten(TEXT.zh);
  const en = flatten(TEXT.en);
  // 专有名词与命令行示例在两语言里本来就该一样（tf-code 是产品内部叫法，命令不能翻译）。
  const sameOnPurpose = new Set(['params.enableCode', 'cliHint']);
  assert.deepEqual([...en.keys()].sort(), [...zh.keys()].sort(), '两个语言表的键路径必须一一对应');
  for (const [path, value] of zh) {
    assert.equal(typeof value, 'string', `zh.${path} 必须是字符串`);
    assert.notEqual(value.trim(), '', `zh.${path} 不能为空`);
    const other = en.get(path);
    assert.equal(typeof other, 'string', `en.${path} 必须是字符串`);
    assert.notEqual(String(other).trim(), '', `en.${path} 不能为空`);
    if (!sameOnPurpose.has(path)) {
      assert.notEqual(String(other), value, `en.${path} 与中文完全相同，疑似漏翻`);
    }
  }
});

test('路由 GET：运行时在位时返回接管状态与两轴目录', async () => {
  const runtime = runtimeStub();
  const res = await invoke(ctxWith({ streamAgentRuntime: runtime }), makeReq());
  assert.equal(res.status, 200);
  const body = JSON.parse(res.payload);
  assert.equal(body.ok, true);
  assert.equal(body.status.takeover, true);
  assert.equal(body.status.channel, 'standard');
  assert.equal(body.status.channelSource, 'file');
  assert.equal(body.status.tier, 'standard');
});

test('路由 GET：降级分支的目录投影带通道/档位/旧别名（页面据此渲染，不自己编）', async () => {
  // 运行时缺席时走 fallbackStatus()，它自己拼 channels/tiers/legacyModes——
  // 专门在降级分支上断言，避免"有 loop 时页面有目录、没 loop 时没有"。
  const res = await invoke(ctxWith({}), makeReq());
  const body = JSON.parse(res.payload);
  assert.equal(body.status.channels.length, 2);
  assert.equal(body.status.tiers.length, 3);
  assert.ok(body.status.tiers.every((x) => x.values && typeof x.values.maxSteps === 'number'), '档位目录带实际数值');
  assert.equal(body.status.legacyModes.length, 4);
  assert.ok(body.status.legacyModes.every((m) => 'aliasTarget' in m && !('removal' in m)), '旧模式目录只带别名映射，不带版本标注');
});

test('路由 POST：切通道/档位/语言走运行时服务，并回报 persisted', async () => {
  const runtime = runtimeStub();
  const ctx = ctxWith({ streamAgentRuntime: runtime });

  const channelRes = await invoke(
    ctx,
    makeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'code', tier: 'light', expectedUpdatedAt: '2026-11-22T00:00:00.000Z' }),
    }),
  );
  assert.equal(channelRes.status, 200);
  assert.equal(JSON.parse(channelRes.payload).persisted, true);
  assert.deepEqual(runtime.calls, ['channel:code', 'tier:light']);

  const langRes = await invoke(
    ctx,
    makeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lang: 'en', expectedUpdatedAt: '2026-11-22T00:00:00.000Z' }),
    }),
  );
  assert.equal(langRes.status, 200);
  assert.deepEqual(runtime.calls, ['channel:code', 'tier:light', 'lang:en']);
});

test('路由 POST：过期 expectedUpdatedAt 返回 409 + 最新状态（多窗口不互相覆盖）', async () => {
  const runtime = runtimeStub();
  const res = await invoke(
    ctxWith({ streamAgentRuntime: runtime }),
    makeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'code', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' }),
    }),
  );
  assert.equal(res.status, 409);
  const body = JSON.parse(res.payload);
  assert.equal(body.error.code, 'stale');
  assert.equal(body.status.channel, 'standard');
  assert.deepEqual(runtime.calls, []);
});

test('路由 POST：expectedUpdatedAt=null 只在文件尚未写入时放行（首次写入不加锁）', async () => {
  // 客户端总是发送 expectedUpdatedAt = status.updatedAt ?? null。
  // null 的语义是"我以为这文件还不存在"，所以只有真正未写入时才该放行；
  // 若别人已经写过，null 必须被判为过期，否则两个窗口的首次点击会互相覆盖。
  const virgin = runtimeStub({ updatedAt: null });
  const first = await invoke(
    ctxWith({ streamAgentRuntime: virgin }),
    makeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'code', expectedUpdatedAt: null }),
    }),
  );
  assert.equal(first.status, 200);
  assert.deepEqual(virgin.calls, ['channel:code']);

  const written = runtimeStub();
  const late = await invoke(
    ctxWith({ streamAgentRuntime: written }),
    makeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'code', expectedUpdatedAt: null }),
    }),
  );
  assert.equal(late.status, 409);
  assert.equal(JSON.parse(late.payload).error.code, 'stale');
  assert.deepEqual(written.calls, [], '被判过期时不得触碰运行时');

  // 不发送该字段 = 显式放弃栅栏（终端 curl 手改场景），保持向后兼容。
  const bare = runtimeStub();
  const unfenced = await invoke(
    ctxWith({ streamAgentRuntime: bare }),
    makeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lang: 'en' }),
    }),
  );
  assert.equal(unfenced.status, 200);
  assert.deepEqual(bare.calls, ['lang:en']);
});

test('路由 POST：装配配置/环境变量锁定时拒绝修改', async () => {
  const runtime = runtimeStub({ channelSource: 'config', channelLocked: true });
  const res = await invoke(
    ctxWith({ streamAgentRuntime: runtime }),
    makeReq({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'code' }),
    }),
  );
  assert.equal(res.status, 409);
  assert.equal(JSON.parse(res.payload).error.code, 'locked');
  assert.deepEqual(runtime.calls, []);
});

test('路由边界：未鉴权 401、跨站 403、非 JSON 415、非法通道/档位 400', async () => {
  const deniedCtx = { get: () => ({ admit: () => ({ rejection: 401 }) }) };
  assert.equal((await invoke(deniedCtx, makeReq())).status, 401);

  const cross = await invoke(
    ctxWith({}),
    makeReq({ method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }, body: '{}' }),
  );
  assert.equal(cross.status, 403);

  const notJson = await invoke(
    ctxWith({}),
    makeReq({ method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'channel=code' }),
  );
  assert.equal(notJson.status, 415);

  const badChannel = await invoke(
    ctxWith({}),
    makeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ channel: 'turbo' }) }),
  );
  assert.equal(badChannel.status, 400);
  assert.equal(JSON.parse(badChannel.payload).error.code, 'invalid-channel');

  const badTier = await invoke(
    ctxWith({}),
    makeReq({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tier: 'ultra' }) }),
  );
  assert.equal(badTier.status, 400);
  assert.equal(JSON.parse(badTier.payload).error.code, 'invalid-tier');
});

test('降级路径：运行时缺席时写状态文件（旧 mode 值按别名映射），并明确告知需要重启', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tf-ui-fallback-'));
  const previous = process.env.STREAM_AGENT_STATE_DIR;
  process.env.STREAM_AGENT_STATE_DIR = dir;
  try {
    const res = await invoke(
      ctxWith({}),
      makeReq({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel: 'standard', tier: 'deep', lang: 'en' }),
      }),
    );
    assert.equal(res.status, 200);
    const body = JSON.parse(res.payload);
    assert.equal(body.degraded, true);
    assert.equal(body.status.takeover, false);
    assert.equal(body.status.channel, 'standard');
    assert.equal(body.status.tier, 'deep');
    assert.equal(body.status.lang, 'en');
    assert.ok(body.notice.includes('重启'));
    assert.ok(existsSync(join(dir, 'control.json')));
  } finally {
    if (previous === undefined) delete process.env.STREAM_AGENT_STATE_DIR;
    else process.env.STREAM_AGENT_STATE_DIR = previous;
  }
});

test('降级路径：mode a|b|c 落 agentMode 并按模式写 channel/tier', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tf-ui-mode-fallback-'));
  const previous = process.env.STREAM_AGENT_STATE_DIR;
  process.env.STREAM_AGENT_STATE_DIR = dir;
  try {
    const res = await invoke(
      ctxWith({}),
      makeReq({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'a' }),
      }),
    );
    assert.equal(res.status, 200);
    const body = JSON.parse(res.payload);
    assert.equal(body.degraded, true);
    const saved = JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8'));
    assert.equal(saved.agentMode, 'a');
    assert.equal(saved.channel, 'standard');
    assert.equal(saved.tier, 'light');
  } finally {
    if (previous === undefined) delete process.env.STREAM_AGENT_STATE_DIR;
    else process.env.STREAM_AGENT_STATE_DIR = previous;
  }
});

test('降级路径：未知 mode 值返回 400，不写状态文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tf-ui-mode-bad-'));
  const previous = process.env.STREAM_AGENT_STATE_DIR;
  process.env.STREAM_AGENT_STATE_DIR = dir;
  try {
    const res = await invoke(
      ctxWith({}),
      makeReq({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'z' }),
      }),
    );
    assert.equal(res.status, 400);
    assert.equal(existsSync(join(dir, 'control.json')), false);
  } finally {
    if (previous === undefined) delete process.env.STREAM_AGENT_STATE_DIR;
    else process.env.STREAM_AGENT_STATE_DIR = previous;
  }
});

test('降级视图的生效参数来自用户 limits（0 = 不限），不拿档位参考值冒充', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tf-ui-effective-'));
  const previous = process.env.STREAM_AGENT_STATE_DIR;
  process.env.STREAM_AGENT_STATE_DIR = dir;
  try {
    // 先落一份带 limits 的状态（deep 档的参考值 = 40/48000，若被冒充就会露馅）
    writeFileSync(
      join(dir, 'control.json'),
      JSON.stringify({ schema: 3, channel: 'standard', tier: 'deep', lang: 'zh', limits: { maxSteps: 9 } }),
      'utf8',
    );

    const res = await invoke(ctxWith({}), makeReq({ method: 'GET', headers: {} }));
    assert.equal(res.status, 200);
    const body = JSON.parse(res.payload);
    assert.equal(body.status.degraded, true, '运行时缺席 → 降级视图');

    // ① 用户设过的键如实回报
    assert.equal(body.status.effective.maxSteps, 9);
    // ② 未设过的键 = thinkflow 对齐默认层（0.6.1：keepRecent 30 / maxSummaryChars 16k）；
    //    token 默认层 = 1M 上下文窗口（0.7.2）；取回无默认层 → 0（不限制）
    assert.equal(body.status.effective.maxInputTokens, 1_000_000, '默认工作预算 1000000（thinkflow 对齐默认层）');
    assert.equal(body.status.effective.peekBudgetChars, 0);
    assert.equal(body.status.effective.keepRecent, 30);
    assert.equal(body.status.effective.maxSummaryChars, 16_000);
    // ③ 非 limits 的两项仍要给出（来自档位/装配）
    assert.equal(typeof body.status.effective.compactAggressiveness, 'string');
    assert.equal(typeof body.status.effective.surfacePolicy, 'string');
    // ④ 原始 limits（纯用户层）一并投影，供控制页展示"你设了什么"
    assert.deepEqual(body.status.limits, { maxSteps: 9 });
  } finally {
    if (previous === undefined) delete process.env.STREAM_AGENT_STATE_DIR;
    else process.env.STREAM_AGENT_STATE_DIR = previous;
  }
});

// ---------------------------------------------------------------- 区块 C 用户上限（0.5.3）

function postBody(body: unknown): any {
  return makeReq({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('路由 POST limits：走 setLimits（23 键全落点），并把 accepted/ignored 原样回报', async () => {
  const runtime = runtimeStub();
  const seen: any[] = [];
  runtime.setLimits = (patch: unknown, options: unknown) => {
    seen.push({ patch, options });
    return { ok: true, accepted: patch, ignored: ['stray=1'] };
  };
  const ctx = ctxWith({ streamAgentRuntime: runtime });
  const res = await invoke(ctx, postBody({ limits: { maxSteps: 40, maxInputTokens: 48000 }, limitsReplace: true }));
  assert.equal(res.status, 200);
  const payload = JSON.parse(res.payload);
  assert.equal(payload.ok, true);
  assert.deepEqual(seen, [{ patch: { maxSteps: 40, maxInputTokens: 48000 }, options: { replace: true } }]);
  assert.ok(Array.isArray(payload.warnings) && payload.warnings.includes('stray=1'), 'ignored 键必须回报');
});

test('路由 POST limits：非法/未知/负数被内核校验拒绝（400），不落盘也不调运行时', async () => {
  const runtime = runtimeStub();
  const seen: any[] = [];
  runtime.setLimits = (patch: unknown) => { seen.push(patch); return { ok: true }; };
  const ctx = ctxWith({ streamAgentRuntime: runtime });

  const unknown = await invoke(ctx, postBody({ limits: { nosuch: 3 } }));
  assert.equal(unknown.status, 400, JSON.parse(unknown.payload).error.message);
  const negative = await invoke(ctx, postBody({ limits: { maxSteps: -1 } }));
  assert.equal(negative.status, 400);
  const notObject = await invoke(ctx, postBody({ limits: [1, 2] }));
  assert.equal(notObject.status, 400);
  assert.deepEqual(seen, [], '被拒的补丁不得进入运行时');
});

test('路由 POST limits：limits:null + limitsReplace = 清空为"全部不限制"', async () => {
  const runtime = runtimeStub();
  const seen: any[] = [];
  runtime.setLimits = (patch: unknown, options: unknown) => { seen.push({ patch, options }); return { ok: true, persisted: {} }; };
  const ctx = ctxWith({ streamAgentRuntime: runtime });
  const res = await invoke(ctx, postBody({ limits: null }));
  assert.equal(res.status, 200);
  assert.deepEqual(seen, [{ patch: {}, options: { replace: true } }]);
});

test('降级分支不再抹掉用户上限：只改通道时 limits 原样保留（0.5.2 真 bug 回归）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tf-ui-limits-'));
  const prev = process.env.STREAM_AGENT_STATE_DIR;
  process.env.STREAM_AGENT_STATE_DIR = dir;
  try {
    const { writePersistedControl, readPersistedControl } = await import('../dist/entry/control-state.js');
    writePersistedControl({ channel: 'standard', tier: 'standard', lang: 'zh', limits: { maxSteps: 40 } });
    const ctx = ctxWith({}); // 无 streamAgentRuntime → 降级分支
    const res = await invoke(ctx, postBody({ channel: 'code' }));
    assert.equal(res.status, 200);
    const after = readPersistedControl();
    assert.equal(after.state.channel, 'code');
    assert.deepEqual(after.limits, { maxSteps: 40 }, '改通道不得抹掉用户定义的上限');
  } finally {
    if (prev === undefined) delete process.env.STREAM_AGENT_STATE_DIR;
    else process.env.STREAM_AGENT_STATE_DIR = prev;
  }
});

test('路由 POST 降级分支：改通道保留 contextFold，并清除旧 finalCheck', async () => {
  // 0.6.0：writePersistedControl 对缺字段按默认 true 落盘，降级分支若只写
  // channel/tier/lang，就把用户关掉的开关整个抹掉（与 0.5.3 "改通道丢 limits" 同源）。
  const dir = mkdtempSync(join(tmpdir(), 'tf-ui-degrade-'));
  const saved = process.env['STREAM_AGENT_STATE_DIR'];
  try {
    process.env['STREAM_AGENT_STATE_DIR'] = dir;
    writeFileSync(join(dir, 'control.json'), JSON.stringify({
      schema: 4, channel: 'standard', tier: 'standard', lang: 'zh', contextFold: false, finalCheck: false,
    }), 'utf8');
    // 无 streamAgentRuntime = loop 未接管的降级分支
    const res = await invoke(
      ctxWith({}),
      makeReq({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel: 'code' }),
      }),
    );
    assert.equal(res.status, 200);
    const raw = JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(raw['channel'], 'code', '通道要写对');
    assert.equal(raw['contextFold'], false, '降级分支不得把 contextFold 写回 true');
    assert.ok(!('finalCheck' in raw));
  } finally {
    if (saved === undefined) delete process.env['STREAM_AGENT_STATE_DIR'];
    else process.env['STREAM_AGENT_STATE_DIR'] = saved;
  }
});

test('0.8.1 fallback retains the selected agent mode through edits, and clears it on a manual tier change',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'tf-ui-081-'));
  const previous=process.env.STREAM_AGENT_STATE_DIR;
  process.env.STREAM_AGENT_STATE_DIR=dir;
  try {
    const ctx=ctxWith({});
    const stored=()=>JSON.parse(readFileSync(join(dir,'control.json'),'utf8'));
    for (const patch of [{mode:'a'},{lang:'en'},{limits:{maxSteps:21}},{contextFold:false}]) {
      assert.equal((await invoke(ctx,postBody(patch))).status,200);
      assert.equal(stored().agentMode,'a');
    }
    const rev=stored().updatedAt;
    await invoke(ctx,postBody({tier:'deep'}));
    assert.equal(stored().agentMode,undefined);
    assert.equal(stored().tier,'deep');
    assert.equal((await invoke(ctx,postBody({expectedUpdatedAt:rev,limits:null}))).status,409);
    assert.equal(stored().limits.maxSteps,21);
  } finally {
    if (previous===undefined) delete process.env.STREAM_AGENT_STATE_DIR;
    else process.env.STREAM_AGENT_STATE_DIR=previous;
    rmSync(dir,{recursive:true,force:true});
  }
});

test('0.8.1 invalid limit replacements and unsupported controls refuse before any mutation',async()=>{
  const runtime=runtimeStub();
  const calls:unknown[]=[];
  runtime.setLimits=(p:unknown)=>{calls.push(p);return {ok:true};};
  const ctx=ctxWith({streamAgentRuntime:runtime});
  for(const limits of [{maxSteps:2,keepRecent:-1},{maxSteps:1,typo:7},{compactionHighPercent:101},
    {compactionHighPercent:50,compactionLowPercent:50},{maxSteps:1e23}]) {
    assert.equal((await invoke(ctx,postBody({limits,limitsReplace:true}))).status,400);
  }
  assert.deepEqual(calls,[]);
  const legacy=ctxWith({streamAgentRuntime:{status:()=>({lang:'en'}),setLang:()=>({ok:true})}});
  assert.equal((await invoke(legacy,postBody({mode:'a'}))).status,400);
  assert.equal((await invoke(legacy,postBody({limits:null}))).status,400);
});

test('真实运行时一次提交模式、语言、开关和上限，旧页面冲突不修改活动会话', async t => {
  const { default: applyLoop } = await import('../src/entry/loop.ts');
  const { updatePersistedControl, readPersistedControl } = await import('../src/entry/control-state.ts');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-control-tx-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'control.json');
  const original = '2099-01-01T00:00:00.000Z';
  writeFileSync(file, JSON.stringify({ updatedAt: original, limits: { maxInputTokens: 1_000_000 } }));
  const services: Record<string, any> = {
    agents: { setFactory: () => () => {} },
    tools: { execute: async () => ({ results: [] }) },
    llm: { async *stream() { throw new Error('test must not make any model request'); } },
    sessions: {
      prepare(id: string) {
        return { id, header: { id }, append() {}, snapshotEvents: () => [] };
      },
    },
    logger: { warn() {} },
  };
  const ctx = { ...ctxWith(services), provide(key: string, value: unknown) { services[key] = value; } };
  const loop = applyLoop(ctx, { stateDir: dir, persistFallback: false });
  t.after(() => loop.dispose());
  const session = await loop.factory.createAgent(ctx, { sessionId: 'live', agentOptions: { provider: 'offline', model: 'test' } });
  t.after(() => session.dispose());
  const runtime = services.streamAgentRuntime;
  const first = await invoke(ctx, postBody({
    mode: 'b', contextFold: false, lang: 'en', limits: { maxSteps: 23 }, expectedUpdatedAt: original,
  }));
  assert.equal(first.status, 200, first.payload);
  const a = readPersistedControl(dir);
  assert.equal(a.updatedAt, '2099-01-01T00:00:00.001Z');
  assert.equal(a.state.mode, 'b');
  assert.equal(a.state.lang, 'en');
  assert.equal(a.state.contextFold, false);
  assert.deepEqual(a.limits, { maxSteps: 23, maxInputTokens: 1_000_000 });
  assert.equal(runtime.status().runtime.effective.maxSteps, 23);

  // Deterministically insert a competing CLI change after the HTTP read.
  const submit = runtime.applyControlPatch;
  runtime.applyControlPatch = (...args: unknown[]) => {
    updatePersistedControl({ lang: 'zh' }, { stateDir: dir });
    return submit(...args);
  };
  const conflict = await invoke(ctx, postBody({
    lang: 'en', limits: { maxSteps: 7 }, tier: 'deep', expectedUpdatedAt: a.updatedAt,
  }));
  assert.equal(conflict.status, 409);
  const latest = JSON.parse(conflict.payload);
  assert.equal(latest.error.code, 'stale');
  assert.equal(latest.status.lang, 'zh');
  assert.equal(latest.status.updatedAt, '2099-01-01T00:00:00.002Z');
  assert.equal(runtime.status().runtime.effective.maxSteps, 23);
  assert.equal(readPersistedControl(dir).state.mode, 'b');
  runtime.applyControlPatch = submit;

  const before = readFileSync(file);
  for (const patch of [
    { mode: 'c', lang: 'en' },
    { lang: 'en', tier: 'deep', limits: { maxSteps: 25, bogus: 3 } },
    { lang: 'en', budget: { maxSteps: -1 } },
  ]) {
    const rejected = await invoke(ctx, postBody(patch));
    assert.equal(rejected.status, 400, rejected.payload);
    assert.deepEqual(readFileSync(file), before);
    assert.equal(runtime.status().runtime.effective.maxSteps, 23);
  }
  assert.equal(runtime.setMode('lean').ok, true);
  assert.equal(readPersistedControl(dir).updatedAt, '2099-01-01T00:00:00.003Z', 'legacy is one write too');
});

test('控制状态不泄漏配置覆盖值，卸载只释放一次，注册生命周期失败能撤销接管', async t => {
  const { default: applyLoop } = await import('../src/entry/loop.ts');
  const { updatePersistedControl, readPersistedControl } = await import('../src/entry/control-state.ts');
  const dir = mkdtempSync(join(tmpdir(), 'dsh-control-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  updatePersistedControl({ lang: 'en', mode: 'a', contextFold: false }, { stateDir: dir });
  let calls = 0;
  let runtime: any;
  const host = {
    agents: { setFactory: () => () => { calls++; } },
    tools: { execute: async () => ({ results: [] }) },
    llm: { async *stream() {} },
    logger: { warn() {} },
    provide(name: string, service: unknown) { if (name === 'streamAgentRuntime') runtime = service; },
  };
  const config = { stateDir: dir, lang: 'zh', contextFold: true, limits: { maxSteps: 55 } };
  const loop = applyLoop(host, config);
  try {
    assert.equal(runtime.applyControlPatch({ lang: 'en', limits: { maxSteps: 1 } }).code, 'locked');
    assert.equal(runtime.setSwitches({ contextRaw: true }).code, 'locked');
    assert.equal(runtime.setLimits({ keepRecent: 20 }).ok, true);
    const saved = readPersistedControl(dir);
    assert.equal(saved.state.lang, 'en');
    assert.equal(saved.state.contextFold, false);
    assert.equal(saved.state.mode, 'a');
    assert.deepEqual(saved.limits, { keepRecent: 20 });
    assert.equal(runtime.status().effective.maxSteps, 55);
  } finally { loop.dispose(); loop.dispose(); }
  assert.equal(calls, 1);
  assert.throws(() => applyLoop({ ...host, effect() { throw new Error('registration failed'); } }, config), /registration failed/);
  assert.equal(calls, 2);
});
