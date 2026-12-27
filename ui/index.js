// ui/index.js —— 桌面控制页的宿主半边（0.5.0：两区块）
//
// 为什么是独立子包：dsh-client-modules 以 **包** 为单位扫描 dsh.client，
// 同一个包被多个 Loader 行引用时会抛 "resolves from multiple active Loader sources"。
// 主包已经有六个 entry（loop / state / obs / gate / render / control-bar），
// 所以浏览器半边必须住在自己的包（ui/package.json）里，主包不能声明 dsh.client。
//
// 本文件只做三件事：
//   1. 注册同源路由 /stream-agent/control（GET 读状态，POST 改通道/档位/语言）
//   2. 复用宿主的 connection.admit 做鉴权（桌面端是 cookie，Web 端是同一套会话）
//   3. 优先调用 loop 提供的 streamAgentRuntime 服务；服务缺席时降级为只读诊断
//
// 0.5.3 区块 C：POST 面再增 {limits?: {k:v}, limitsReplace?: boolean}——
// 上限一律由用户在控制页定义（未定义/0 = 不限制），路由层只做校验与落盘，不注入任何默认值。
// 0.5.0 两区块（§3.3）：POST 面 = {channel?, tier?, lang?, mode?, budget?}——
// mode 自 0.6.4 起接受 a|b|c（三模式）；旧别名（balanced/lean/compat/power）继续兼容。
//
// 刻意不引入任何 npm 依赖：只 import 本包 dist/ 里已有的内核模块。

import { readPersistedControl, patchControlState, updatePersistedControl, parseSwitchValue } from '../dist/entry/control-state.js';
import { parseControlEdit } from '../dist/entry/control/control-edit.js';
import {
  isChannelId, isTierId, isLegacyModeId, normalizeAgentMode, publicChannelCatalog,
  publicTierCatalog, publicLegacyModeCatalog, publicModeCatalog, getTier,
} from '../dist/kernel/modes.js';
import { isLang, switchSummaryLine } from '../dist/kernel/control-bar.js';
// 0.5.2：降级视图要给"生效参数"报账，语义必须与运行时同源（0 = 不限制）
import { limitOf, mergeLimits, publicLimitCatalog, THINKFLOW_ALIGNED_LIMITS } from '../dist/kernel/limits.js';
// v0.4.0（P4）：预设路由（空白会话三向切换的唯一入口；locked 具名识别）
import { createPresetRouter, isPresetLockedError } from '../dist/entry/preset-router.js';
import { VERSION } from '../dist/version.js';

export const name = 'stream-agent-ui';
/** 宿主侧不需要任何服务才能装载；webServer 在 apply 里可选等待。 */
export const inject = [];
export const CONTROL_ROUTE = '/stream-agent/control';
const MAX_BODY_BYTES = 4096;

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

/** 可读的降级状态：loop 没接管时仍让用户看到文件里的值与 CLI 指引。 */
function fallbackStatus() {
  const persisted = readPersistedControl();
  const tierValues = getTier(persisted.state.tier).values;
  // 0.5.2：档位不再预设上限（`tier.values` 的数值位全是 0 = 不限制）。
  // 降级视图的"生效参数"必须由用户 limits 报账，不能继续拿档位参考值顶替——
  // 否则面板会显示 0（不限制）当上限，或把 reference 值说成已生效。
  // 0.6.1：状态文件 = 纯用户层（默认层不物化进盘）；"生效参数"投影 = thinkflow 对齐层 + 用户 limits
  const limits = persisted.limits ?? {};
  const effectiveLimits = mergeLimits(THINKFLOW_ALIGNED_LIMITS, limits);
  // 0.6.0 审查 P2：降级视图也要报告开关来源，否则 UI 无法禁用被 env 锁定的开关。
  // 0.6.1 审计 P3：只有**可解析**的 env 值才算锁定（垃圾值实际不生效，不能报成 env）。
  const switchEnv = {
    contextFold: parseSwitchValue(process.env.STREAM_AGENT_CONTEXT_FOLD) !== undefined,
    contextRaw: parseSwitchValue(process.env.STREAM_AGENT_CONTEXT_RAW) !== undefined,
  };
  const switchSource = (locked) => (locked ? 'env' : (persisted.found ? 'file' : 'default'));
  return {
    version: VERSION,
    takeover: false,
    degraded: true,
    channel: persisted.state.channel,
    channelSource: persisted.found ? 'file' : 'default',
    channelLocked: isChannelId(process.env.STREAM_AGENT_CHANNEL) || isLegacyModeId(process.env.STREAM_AGENT_MODE) || !!normalizeAgentMode(process.env.STREAM_AGENT_MODE),
    tier: persisted.state.tier,
    tierSource: persisted.found ? 'file' : 'default',
    tierLocked: isTierId(process.env.STREAM_AGENT_TIER) || isLegacyModeId(process.env.STREAM_AGENT_MODE) || !!normalizeAgentMode(process.env.STREAM_AGENT_MODE),
    mode: persisted.state.mode ?? null,
    modes: publicModeCatalog(),
    aliased: persisted.aliased === true,
    lang: persisted.state.lang,
    langSource: persisted.found ? 'file' : 'default',
    langLocked: isLang(process.env.STREAM_AGENT_LANG),
    // 0.6.0：降级视图也要暴露两个开关（否则面板无法显示"关了没有"，写回也拿不到现值）
    // 原样开启时折叠强制关（与 resolveControlState / 驱动器同一口径）。
    contextFold: persisted.state.contextRaw !== true && persisted.state.contextFold !== false,
    // 0.6.0 正式版：原样档（0.6.1：行为预设已移除——默认面 = thinkflow 对齐层）
    contextRaw: persisted.state.contextRaw === true,
    contextFoldSource: switchSource(switchEnv.contextFold),
    contextRawSource: switchSource(switchEnv.contextRaw),
    switchesLocked: switchEnv.contextFold || switchEnv.contextRaw,
    switchSummary: switchSummaryLine(persisted.state, persisted.state.lang),
    effective: {
      maxSteps: limitOf(effectiveLimits, 'maxSteps'),
      maxInputTokens: limitOf(effectiveLimits, 'maxInputTokens'),
      compactAggressiveness: tierValues.compactAggressiveness,
      peekBudgetChars: limitOf(effectiveLimits, 'peekBudgetChars'),
      keepRecent: limitOf(effectiveLimits, 'keepRecent'),
      maxSummaryChars: limitOf(effectiveLimits, 'maxSummaryChars'),
      // 与 loop 的派生同规则：未设 stallReentries 时跟随 maxReentries；都未设 = 0（不介入）。
      stallReentries: limits.stallReentries !== undefined
        ? limitOf(limits, 'stallReentries')
        : (limits.maxReentries !== undefined ? limitOf(limits, 'maxReentries') : 0),
      surfacePolicy: 'reserved-only',
    },
    limits,
    limitCatalog: publicLimitCatalog(limits, { defaults: THINKFLOW_ALIGNED_LIMITS, effective: effectiveLimits }),
    channels: publicChannelCatalog(),
    tiers: publicTierCatalog(),
    legacyModes: publicLegacyModeCatalog(),
    updatedAt: persisted.updatedAt ?? null,
    stateFile: persisted.file,
  };
}

function currentStatus(ctx) {
  const runtime = ctx.get?.('streamAgentRuntime');
  if (typeof runtime?.status === 'function') {
    try {
      return runtime.status();
    } catch {
      // 运行时服务坏了不该让页面 500：退回文件视图，保留诊断信息
      return { ...fallbackStatus(), degraded: true, runtimeError: true };
    }
  }
  return fallbackStatus();
}

/**
 * 复用宿主的连接鉴权：桌面端由 preload 注入 cookie，Web 端是同一套会话 cookie。
 * connection 缺席时只允许回环地址（测试/极简宿主）。
 *
 * 0.3.0-rc.2（Cordis 4.2）起，路由处理器第三个参数 `peer` 是 webServer 已经完成的
 * 鉴权结果；此时直接放行。旧宿主不传 peer 时才退回 connection.admit（经 ctx.get
 * 调用会触发 Cordis 的 inject 守卫——`connection.admit` 内部读 connection.authentication，
 * 入口未 inject 服务族；捕获后按回环地址兜底，不再把本地控制页打成 401）。
 */
function admitted(ctx, req, peer) {
  if (peer !== undefined) return true;
  const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined;
  if (connection !== undefined && typeof connection.admit === 'function') {
    try {
      const admission = connection.admit(req);
      return admission === undefined || admission === null || !('rejection' in admission);
    } catch {
      const address = req.socket?.remoteAddress ?? '';
      return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
    }
  }
  const address = req.socket?.remoteAddress ?? '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        reject(Object.assign(new Error('body too large'), { code: 'too-large' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text === '' ? {} : JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('invalid json'), { code: 'bad-json' }));
      }
    });
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function sameOriginOnly(req) {
  const site = req.headers?.['sec-fetch-site'];
  return site === undefined || site === 'same-origin' || site === 'none';
}

function expectedMatches(body, status) {
  if (!Object.prototype.hasOwnProperty.call(body, 'expectedUpdatedAt')) return true;
  const expected = body.expectedUpdatedAt;
  if (expected === null) return status.updatedAt === null || status.updatedAt === undefined;
  return expected === status.updatedAt;
}

function conflict(res, status) {
  sendJson(res, 409, {
    ok: false,
    error: { code: 'stale', message: '状态已被其他窗口或 CLI 修改，请刷新后重试' },
    status,
  });
}

/** 路由处理函数（导出供测试直接调用，不经过 http 服务器）。 */
export async function handleControlRequest(ctx, req, res, peer) {
  if (!admitted(ctx, req, peer)) {
    sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: 'unauthorized' } });
    return;
  }
  if (!sameOriginOnly(req)) {
    sendJson(res, 403, { ok: false, error: { code: 'origin', message: 'cross-origin request refused' } });
    return;
  }

  if (req.method === 'GET') {
    // v0.4.0（P4）：预设名册 + 默认值（只读展示）。切换面缺席（headless/旧宿主）→ presets: null。
    const router = createPresetRouter(ctx);
    let presets = null;
    if (router !== undefined) {
      try {
        presets = { items: await router.list(), defaultId: router.defaultId ?? null };
      } catch (error) {
        presets = { error: String(error?.message ?? error) };
      }
    }
    sendJson(res, 200, { ok: true, status: currentStatus(ctx), presets });
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'GET, POST', 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: { code: 'method', message: 'GET or POST only' } }));
    return;
  }

  const contentType = String(req.headers?.['content-type'] ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    sendJson(res, 415, { ok: false, error: { code: 'content-type', message: 'application/json required' } });
    return;
  }

  let body;
  try {
    body = await readJson(req);
  } catch (error) {
    const code = error?.code === 'too-large' ? 'too-large' : 'bad-json';
    sendJson(res, code === 'too-large' ? 413 : 400, {
      ok: false,
      error: { code, message: code === 'too-large' ? 'body too large' : 'invalid json' },
    });
    return;
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    sendJson(res, 400, { ok: false, error: { code: 'bad-body', message: 'object body required' } });
    return;
  }

  const runtime = ctx.get?.('streamAgentRuntime');
  const live = currentStatus(ctx);
  if (!expectedMatches(body, live)) {
    conflict(res, live);
    return;
  }
  try {
    const edit = validateEdit(live, body);
    if (!edit.ok) return refused(res, live, edit);
    const options = { expectedUpdatedAt: body.expectedUpdatedAt };
    const { patch, budget } = edit;
    if (runtime == null) {
      // The desktop may load without the loop. Use the same locked edit as the CLI.
      const change = budget ? { ...patch, limits: mergeLimits(budget, patch.limits) } : patch;
      const saved = updatePersistedControl(change, options);
      return sendJson(res, 200, {
        ok: true, persisted: true, degraded: true, limits: saved.limits,
        notice: 'loop 未接管：已写入状态文件，修复装载后重启生效',
        status: currentStatus(ctx),
      });
    }
    const result = typeof runtime.applyControlPatch === 'function'
      ? runtime.applyControlPatch({ ...patch, budget }, options)
      : applyLegacyEdit(runtime, edit);
    if (!result.ok) return refused(res, currentStatus(ctx), result);
    sendJson(res, 200, {
      ok: true,
      persisted: result.persisted !== false,
      ...(result.ignored ? { limits: result.accepted ?? patch.limits, warnings: result.ignored } : {}),
      status: currentStatus(ctx),
    });
  } catch (error) {
    if (error?.code === 'STATE_CONFLICT') return conflict(res, currentStatus(ctx));
    return refused(res, live, {
      code: error instanceof RangeError ? 'invalid-limits' : 'write-failed',
      detail: String(error?.message ?? error),
    });
  }
}

function refused(res, status, result) {
  const code = result.code ?? 'refused';
  if (code === 'stale') return conflict(res, status);
  const http = code === 'locked' || code === 'rebase-limit' ? 409 : code === 'write-failed' ? 500 : 400;
  const message = result.detail ?? code;
  sendJson(res, http, { ok: false, error: { code, message }, status });
}

function validateEdit(live, body) {
  for (const key of ['budget', 'limits']) {
    const value = body[key];
    if (value != null && (typeof value !== 'object' || Array.isArray(value))) {
      return { ok: false, code: 'invalid-' + key, detail: key + ' must be an object' };
    }
  }
  // Old runtime versions may only report a lock bit.
  const source = { ...live };
  for (const key of ['channel', 'tier', 'lang']) {
    if (live[key + 'Locked']) source[key + 'Source'] = 'config';
  }
  if (live.switchesLocked) {
    source.contextFoldSource ??= 'config';
    source.contextRawSource ??= 'config';
  }
  const edit = parseControlEdit(body, source);
  if (!edit.ok && edit.code === 'invalid-limit') edit.code = 'invalid-limits';
  if (edit.ok) patchControlState(live, edit.patch); // Validate merged compaction watermarks before any setter.
  return edit;
}

// Compatibility with a separately installed pre-transaction runtime. Validate
// the complete set of methods before invoking the first legacy setter.
function applyLegacyEdit(runtime, { patch, budget }) {
  const calls = [];
  if (patch.mode !== undefined) calls.push(['setMode', patch.mode]);
  if (patch.channel !== undefined) calls.push(['setChannel', patch.channel]);
  if (patch.tier !== undefined) calls.push(['setTier', patch.tier]);
  if (budget) calls.push(['setBudget', budget]);
  if (patch.limits) {
    const budgetOnly = !patch.limitsReplace && Object.keys(patch.limits).every(k => k === 'maxSteps' || k === 'maxInputTokens');
    if (typeof runtime.setLimits !== 'function' && budgetOnly) calls.push(['setBudget', patch.limits]);
    else calls.push(['setLimits', patch.limits, { replace: patch.limitsReplace }]);
  }
  const switches = Object.fromEntries(Object.entries(patch).filter(([key]) => key === 'contextFold' || key === 'contextRaw'));
  if (Object.keys(switches).length) calls.push(['setSwitches', switches]);
  if (patch.lang !== undefined) calls.push(['setLang', patch.lang]);
  const missing = calls.find(([name]) => typeof runtime[name] !== 'function');
  if (missing) return { ok: false, code: 'unsupported', detail: 'Runtime does not support ' + missing[0] };
  const result = { ok: true, persisted: true };
  for (const [name, ...args] of calls) {
    const reply = runtime[name](...args);
    if (reply?.ok === false) return reply;
    if (reply?.persisted === false) result.persisted = false;
    if (reply?.ignored) {
      result.ignored = reply.ignored;
      result.accepted = reply.accepted ?? reply.limits;
    }
  }
  return result;
}

/** Cordis 宿主插件体：webServer 是可选的（headless 组合里没有它）。 */
export function apply(ctx) {
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(
      () => webCtx.webServer.register({
        kind: 'exact',
        path: CONTROL_ROUTE,
        handler: (req, res, peer) => { void handleControlRequest(ctx, req, res, peer); },
      }),
      'stream-agent-ui: control route',
    );
  });
}
