#!/usr/bin/env node
// entry/control-bar-cli.ts —— 控制栏命令行（v0.2.1）
//
//   dsh-stream-agent            进入交互控制栏（TTY）
//   dsh-stream-agent bar        同上（显式）
//   dsh-stream-agent bar --once 打印一次面板就退出（非 TTY 自动如此）
//   dsh-stream-agent status     一行状态（--json 输出机器可读）
//   dsh-stream-agent mode a|b|c  直接切三模式（旧值 balanced / lean / compat / power 继续兼容）
//   dsh-stream-agent lang en    直接切语言（zh / en）
//   dsh-stream-agent help       全模式指南
//
// 交互键位：1-4 选模式 · ↑↓/jk 移动 · Enter 应用 · l 中/英 · ? 帮助 · r 重置 · q 退出
//
// 零依赖：只用 node:process 与内核渲染（kernel/control-bar.ts 是唯一输出源，
// 保证 CLI 与插件装载横幅的中英文案、宽度、语义完全一致）。

import { readdirSync } from 'node:fs';
import { CHANNEL_SPECS, TIER_SPECS, getChannel, getTier, getAgentMode, normalizeAgentMode, isChannelId, isLegacyModeId, isTierId, resolveLegacyMode } from '../kernel/modes.js';
import { PROTOCOL_LEVELS, PROTOCOL_SECTION_IDS, protocolPreview, SECTION_TEXTS } from '../kernel/protocol.js';
                                                                                                      
import { DEFAULT_CODE_PROTOCOL_SECTION, DEFAULT_CALL_PROTOCOL_SECTION } from './loop.js';
import {
  createControlState,
  isLang,
  renderBanner,
  renderHelp,
  renderJson,
  renderPanel,
  renderStatusBar,
  t,
} from '../kernel/control-bar.js';
                                                                   
import { VERSION } from '../version.js';
import { controlFileOf, parseSwitchValue, readPersistedControl, updatePersistedLimits, writePersistedControl } from './control-state.js';
import {
  LIMIT_SPECS,
  THINKFLOW_ALIGNED_LIMITS,
  defaultLimitValue,
  formatLimitValue,
  limitNote,
  mergeLimits,
  parseLimitAssignments,
  publicLimitCatalog,
} from '../kernel/limits.js';
                                                                 
import { ControlSession } from './control-session.js';
import { resolveStateDir } from './json-persistence.js';
import { appendIntentRecord, intentFileOf, loadIntentRecords, pendingIntents } from './intent-log.js';

const CLEAR = '\x1b[2J\x1b[H';

function columns()         {
  return process.stdout.columns ?? 80;
}

function loadState()               {
  const { state } = readPersistedControl();
  return createControlState(state);
}

function save(state              )         {
  return writePersistedControl(state);
}

function print(lines                   )       {
  process.stdout.write(`${lines.join('\n')}\n`);
}

function usage(lang      )           {
  const zh = lang === 'zh';
  return [
    zh ? '用法' : 'Usage',
    '  dsh-stream-agent [bar] [--once] [--json]    ' + (zh ? '控制栏（交互 / 一次性）' : 'control bar (interactive / once)'),
    '  dsh-stream-agent status [--json]            ' + (zh ? '当前通道/档位与语言' : 'current channel/tier and language'),
    '  dsh-stream-agent channel <standard|code>    ' + (zh ? '① 执行通道' : 'block A: execution channel'),
    '  dsh-stream-agent tier <light|standard|deep> ' + (zh ? '② 上下文档位（只改数值）' : 'block B: context tier (numbers only)'),
    '  dsh-stream-agent fold <on|off|toggle>        ' + (zh ? '④ 上下文折叠（压缩 / 效果折叠 / 段边界）' : 'block D: context fold (compaction / effects / segment boundary)'),
    '  dsh-stream-agent final <on|off|toggle>       ' + (zh ? '④ 流末验收（tf-final / accepts）' : 'block D: final check (tf-final / accepts)'),
    '  dsh-stream-agent raw <on|off|toggle>         ' + (zh ? '④ 上下文原样（完全不处理：不压缩/不折叠/不丢段/不去重/不截断）' : 'block D: raw context (no processing at all)'),
    '  dsh-stream-agent lang <zh|en>',
    '  dsh-stream-agent limits [--json]             ' + (zh ? '列出全部可定义上限与当前值（未设 = 不限制）' : 'list every configurable limit and its value (unset = no cap)'),
    '  dsh-stream-agent limits --set k=v[,k=v]      ' + (zh ? '定义上限（增量）；例 --set maxSteps=40,maxInputTokens=48000' : 'define limits (merge); e.g. --set maxSteps=40,maxInputTokens=48000'),
    '  dsh-stream-agent limits --replace k=v        ' + (zh ? '整组替换（先清空再写入）' : 'replace the whole set'),
    '  dsh-stream-agent limits --reset              ' + (zh ? '清空为"全部不限制"' : 'clear to "no caps"'),
    '  dsh-stream-agent intents [--ack <sessionId>] ' + (zh ? 'F6 意图核对：列出"有意图无回执"（--ack 人工确认后闭合）' : 'F6 intent triage: list intents without receipts (--ack to close)'),
    '  dsh-stream-agent protocol [--level <full|lean|minimal>] [--sections plan=off,...]',
    '        ' + (zh ? '协议组装预览：逐段字符数 + 总量对比 full + 组装全文（--stats-only 只看数字）'
      : 'protocol composition preview: per-section chars, total vs full, composed text (--stats-only)'),
    '  dsh-stream-agent help                       ' + (zh ? '两区块指南' : 'two-block guide'),
    '',
    zh ? '状态文件' : 'State file',
    `  ${controlFileOf()}`,
  ];
}

// ---------------------------------------------------------------------------
// 交互模式
// ---------------------------------------------------------------------------

function runInteractive(initial              )       {
  const session = new ControlSession(initial, {
    save: (next) => save(next),
    columns: () => process.stdout.columns,
  });

  const draw = ()       => {
    process.stdout.write(session.frame());
  };

  const stdin = process.stdin;
  stdin.setRawMode?.(true);
  stdin.resume();
  stdin.setEncoding('utf8');

  draw();

  let finished = false;
  const cleanup = ()       => {
    if (finished) return;
    finished = true;
    stdin.off('data', onData);
    stdin.setRawMode?.(false);
    stdin.pause();
    process.stdout.write(`${CLEAR}${renderStatusBar(session.state, { version: VERSION })}\n`);
    process.exit(0);
  };

  // 0.6.1 审计 P3：CSI 序列可能被 stdin 拆包（`\x1b` / `[` / `A` 分三次到达）。
  // 旧实现把孤立的 ESC 当 quit、把 `[`/`A` 插进编辑缓冲。这里扣留不完整序列，
  // 30ms 内没有后续字节才按真实 ESC 处理。
  let keyCarry = '';
  let carryTimer                                       = null;
  function dispatchKeys(text        )          {
    for (const key of splitKeys(text)) {
      const result = session.handle(key);
      if (result.quit) {
        cleanup();
        return false;
      }
      if (result.changed) draw();
    }
    return true;
  }
  function onData(chunk        )       {
    let text = keyCarry + chunk;
    keyCarry = '';
    const tail = /\x1b\[?$/.exec(text);
    if (tail !== null) {
      keyCarry = tail[0];
      text = text.slice(0, text.length - keyCarry.length);
    }
    if (carryTimer !== null) clearTimeout(carryTimer);
    if (keyCarry !== '') {
      carryTimer = setTimeout(() => {
        carryTimer = null;
        const pending = keyCarry;
        keyCarry = '';
        if (pending !== '') dispatchKeys(pending);
      }, 30);
    }
    dispatchKeys(text);
  }

  process.on('SIGINT', cleanup);
  stdin.on('data', onData);
}

/** 把一次 data chunk 拆成按键序列（方向键是 \x1b[A / \x1b[B 三字节）。 */
export function splitKeys(chunk        )           {
  const keys           = [];
  let i = 0;
  while (i < chunk.length) {
    if (chunk[i] === '\x1b' && chunk[i + 1] === '[' && i + 2 < chunk.length) {
      keys.push(chunk.slice(i, i + 3));
      i += 3;
      continue;
    }
    keys.push(chunk[i]);
    i += 1;
  }
  return keys;
}

// ---------------------------------------------------------------------------
// v0.4.1 协议组装预览（protocol 子命令；纯函数导出供测试，main 只负责打印）
// ---------------------------------------------------------------------------

/** 把 `k=v` 逗号表解析成段开关：v ∈ true/on/1 | false/off/0；其余值返回错误行。 */
export function parseSectionFlags(spec        )                                                                                {
  const sections                                              = {};
  for (const pair of spec.split(',')) {
    const trimmed = pair.trim();
    if (trimmed === '') continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) return { error: trimmed };
    const key = trimmed.slice(0, eq).trim();
    const raw = trimmed.slice(eq + 1).trim().toLowerCase();
    if (!(PROTOCOL_SECTION_IDS                     ).includes(key)) return { error: `${trimmed}（未知段）` };
    if (raw === 'true' || raw === 'on' || raw === '1') sections[key                     ] = true;
    else if (raw === 'false' || raw === 'off' || raw === '0') sections[key                     ] = false;
    else return { error: trimmed };
  }
  return { sections };
}

/** protocol 子命令本体：组装 + 逐段统计 + 文本（--stats-only 只给数字；--json 机器可读）。 */
export function protocolCommand(args                   , lang      )                                    {
  const zh = lang === 'zh';
  const json = args.includes('--json');
  const statsOnly = args.includes('--stats-only');
  const noCall = args.includes('--no-call');
  const withCode = args.includes('--code');
  const noPlan = args.includes('--no-plan');
  const appendIdx = args.indexOf('--append');
  const append = appendIdx >= 0 ? args[appendIdx + 1] : undefined;

  let level                = 'full';
  const levelIdx = args.indexOf('--level');
  if (levelIdx >= 0) {
    const raw = args[levelIdx + 1];
    if (raw === undefined || !(PROTOCOL_LEVELS                     ).includes(raw)) {
      return { code: 2, lines: [`${zh ? '未知档位' : 'Unknown level'}: ${raw ?? '（缺参）'}（${PROTOCOL_LEVELS.join('|')}）`] };
    }
    level = raw                 ;
  }

  let sections                                                         ;
  const sectionsIdx = args.indexOf('--sections');
  if (sectionsIdx >= 0) {
    const spec = args[sectionsIdx + 1];
    if (spec === undefined) return { code: 2, lines: [zh ? '--sections 缺参（如 plan=off,timing=on）' : '--sections needs a value (e.g. plan=off,timing=on)'] };
    const parsed = parseSectionFlags(spec);
    if ('error' in parsed) return { code: 2, lines: [`${zh ? '段开关格式错' : 'Bad section flag'}: ${parsed.error}`] };
    sections = parsed.sections;
  }
  if (typeof append === 'string' && appendIdx >= 0 && args[appendIdx + 1] === undefined) {
    return { code: 2, lines: [zh ? '--append 缺参' : '--append needs a value'] };
  }

  // 0.6.0 审查 P2：预览必须与默认装配同文——contentIdentity 默认关，协议已剥掉 expect_sha 句。
  // 默认按关闭预览；想查看开启后的成本加 --expect-sha。
  const expectSha = args.includes('--expect-sha');
  const opts                         = { level, sections, enablePlan: noPlan ? false : undefined, expectSha };
  const preview = protocolPreview(opts);

  // 通道段与追加段（与驱动器组装同序：基座 + code + call + append；这里如实计入总量）
  const codeSection = withCode ? `\n\n${DEFAULT_CODE_PROTOCOL_SECTION}` : '';
  const callSection = noCall ? '' : `\n\n${DEFAULT_CALL_PROTOCOL_SECTION}`;
  const appendSection = append !== undefined && append !== '' ? `\n\n${append}` : '';
  const extra = codeSection.length + callSection.length + appendSection.length;
  const total = preview.chars + extra;
  const fullWithChannels = preview.fullChars
    + DEFAULT_CALL_PROTOCOL_SECTION.length + 2; // full 基准 = 缺省装配（call 段默认在）
  const saved = fullWithChannels - total;

  if (json) {
    return {
      code: 0,
      lines: [JSON.stringify({
        level,
        enablePlan: opts.enablePlan !== false,
        expectSha,
        channels: { code: withCode, call: !noCall },
        appendChars: appendSection.length > 0 ? appendSection.length - 2 : 0,
        sections: preview.sections,
        baseChars: preview.chars,
        totalChars: total,
        fullBaselineChars: fullWithChannels,
        savedChars: saved,
        ...(statsOnly ? {} : { text: preview.text + codeSection + callSection + appendSection }),
      })],
    };
  }

  const lines           = [
    zh ? '协议组装预览（v0.4.1 组件化）' : 'Protocol composition preview (v0.4.1)',
    `  level=${level}  enablePlan=${opts.enablePlan !== false}  code=${withCode ? 'on' : 'off'}  call=${noCall ? 'off' : 'on'}  append=${appendSection.length > 0 ? `${appendSection.length - 2}${zh ? '字符' : ' chars'}` : 'off'}`,
    '',
  ];
  const width = Math.max(...preview.sections.map((s) => s.id.length));
  for (const s of preview.sections) {
    const name = s.id.padEnd(width);
    if (!s.included) {
      const dropped = SECTION_TEXTS.full[s.id]?.length ?? 0;
      lines.push(zh
        ? `  ${name}   落选（省 ${dropped} 字符）`
        : `  ${name}   excluded (saves ${dropped} chars)`);
    } else {
      const fallback = s.source !== level ? (zh ? 'full（回退）' : 'full (fallback)') : level;
      lines.push(`  ${name}   ${String(s.chars).padStart(5)}  ${fallback}`);
    }
  }
  lines.push('',
    zh
      ? `合计 ${total} 字符（full 缺省装配基准 ${fullWithChannels}；${saved >= 0 ? `省 ${saved} / ${(saved / fullWithChannels * 100).toFixed(1)}%` : `多 ${-saved} 字符（加回段/追加）`}）`
      : `Total ${total} chars (full default baseline ${fullWithChannels}; ${saved >= 0 ? `saved ${saved} / ${(saved / fullWithChannels * 100).toFixed(1)}%` : `${-saved} chars added back`})`);
  if (!statsOnly) {
    lines.push('', zh ? '—— 组装全文 ——' : '—— composed text ——', preview.text + codeSection + callSection + appendSection);
  }
  return { code: 0, lines };
}

// ---------------------------------------------------------------------------
// 命令分发
// ---------------------------------------------------------------------------

/**
 * limits 子命令的分组展示（与 kernel/limits.ts 的 group 一一对应）。
 * 0.6.0（面板显式化）：每行同时给出「用户值（未设/数值）· 默认值 · 生效值」——
 * 用户不必再靠文档推断"留空等于多少"，也不必猜装配/档位覆盖后的最终值。
 */
function renderLimitsLines(
  limits                                    ,
  zh         ,
  effective              ,
)           {
  const groups                                                = [
    { id: 'budget', zh: '预算（轮数/token）', en: 'Budget (rounds/tokens)' },
    { id: 'retrieval', zh: '取回与回灌', en: 'Retrieval & feedback' },
    { id: 'compaction', zh: '压缩', en: 'Compaction' },
    { id: 'rebase', zh: '换基与重入', en: 'Rebase & re-entry' },
    { id: 'execution', zh: '并行', en: 'Concurrency' },
    { id: 'transport', zh: '传输（wire）', en: 'Transport (wire)' },
    { id: 'code', zh: 'tf-code 配额', en: 'tf-code quota' },
  ];
  const mergedEffective = { ...(effective ?? mergeLimits(THINKFLOW_ALIGNED_LIMITS, limits)) };
  // 0.6.0 审查 P2：运行期 stallReentries 缺省跟随用户 maxReentries（loop #applyLimitValues），
  // CLI 的 effective 展示必须同规则，否则用户以为"没有停滞上限"。
  if (limits['stallReentries'] === undefined && limits['maxReentries'] !== undefined) {
    mergedEffective.stallReentries = limits['maxReentries'];
  }
  const fmt = (key          , value                    )         => (
    value === undefined ? '—' : formatLimitValue(key, value)
  );
  const lines           = [];
  for (const group of groups) {
    const specs = LIMIT_SPECS.filter((s) => s.group === group.id);
    if (specs.length === 0) continue;
    lines.push(`  ${zh ? group.zh : group.en}`);
    for (const spec of specs) {
      const value = limits[spec.key];
      const shown = value === undefined ? (zh ? '未设' : 'unset') : formatLimitValue(spec.key, value);
      const def = defaultLimitValue(spec.key);
      const eff = mergedEffective[spec.key] ?? def;
      const note = limitNote(spec.key, zh ? 'zh' : 'en');
      const extra = zh
        ? `默认 ${fmt(spec.key, def)} · 生效 ${fmt(spec.key, eff)}`
        : `default ${fmt(spec.key, def)} · effective ${fmt(spec.key, eff)}`;
      lines.push(`    ${spec.key.padEnd(28)} ${shown.padEnd(14)} ${extra.padEnd(26)} ${zh ? spec.zh : spec.en}${note === null ? '' : `（${note}）`}`);
    }
  }
  return lines;
}

function assertEmptyLimits(limits                        )       {
  if (Object.keys(limits).length !== 0) {
    throw new Error(`limits --reset 之后仍残留 ${Object.keys(limits).join(',')}`);
  }
}

function main(argv                   )         {
  const args = [...argv];
  const json = args.includes('--json');
  const once = args.includes('--once');
  const rest = args.filter((a) => a !== '--json' && a !== '--once');
  const command = rest[0] ?? 'bar';
  const state = loadState();

  switch (command) {
    case '--version':
    case '-v':
    case 'version':
      process.stdout.write(`${VERSION}\n`);
      return 0;

    case '--help':
    case '-h':
    case 'help': {
      // 帮助 = 全模式指南（新人真正要看的）+ 用法；不再重复引导横幅
      print(renderHelp(state, { version: VERSION, columns: columns() }));
      print(['', ...usage(state.lang)]);
      return 0;
    }

    case 'status': {
      if (json) {
        process.stdout.write(`${renderJson(state, { version: VERSION })}\n`);
      } else {
        print([
          renderStatusBar(state, { version: VERSION }),
          `${t('docs', state.lang)}: README.md#control-bar`,
        ]);
      }
      return 0;
    }

    case 'channel': {
      // 0.5.0 区块 A：执行通道（standard / code）
      const target = rest[1];
      if (target === undefined) {
        print([`${t('blockA', state.lang)}: ${CHANNEL_SPECS.map((c) => `${c.order}=${c.id}`).join('  ')}`]);
        return 1;
      }
      if (!isChannelId(target)) {
        print([t('unknownChannel', state.lang)]);
        return 2;
      }
      const next               = { ...state, channel: target };
      const file = save(next);
      if (json) {
        process.stdout.write(`${renderJson(next, { version: VERSION })}\n`);
      } else {
        print([`${t('blockA', state.lang)} → ${getChannel(target).label[state.lang]}（${target}）`,
          `${t('saved', state.lang)}: ${file}`]);
      }
      return 0;
    }

    case 'tier': {
      // 0.5.0 区块 B：上下文档位（light / standard / deep——只改数值）
      const target = rest[1];
      if (target === undefined) {
        print([`${t('blockB', state.lang)}: ${TIER_SPECS.map((x) => `${x.order + 2}=${x.id}`).join('  ')}`]);
        return 1;
      }
      if (!isTierId(target)) {
        print([t('unknownTier', state.lang)]);
        return 2;
      }
      const next               = { ...state, tier: target };
      const file = save(next);
      if (json) {
        process.stdout.write(`${renderJson(next, { version: VERSION })}\n`);
      } else {
        print([`${t('blockB', state.lang)} → ${getTier(target).label[state.lang]}（${target}）`,
          `${t('saved', state.lang)}: ${file}`]);
      }
      return 0;
    }

    case 'fold':
    case 'final':
    case 'raw': {
      // 0.6.0 区块 D：布尔开关（on/off/toggle；缺省 = toggle）。手工修改清除预设标记。
      const current = command === 'fold'
        ? state.contextFold !== false
        : command === 'final'
          ? state.finalCheck !== false
          : state.contextRaw === true;
      const target = rest[1];
      let next         ;
      if (target === undefined || target === 'toggle') {
        next = !current;
      } else {
        const parsed = parseSwitchValue(target);
        if (parsed === undefined) {
          print([`${command}: on|off|toggle（${state.lang === 'zh' ? '当前' : 'current'} ${current ? 'on' : 'off'}）`]);
          return 2;
        }
        next = parsed;
      }
      const nextState               = command === 'fold'
        ? { ...state, contextFold: next }
        : command === 'final'
          ? { ...state, finalCheck: next }
          : { ...state, contextRaw: next };
      const file = save(nextState);
      const label = command === 'fold'
        ? t('foldLabel', state.lang)
        : command === 'final'
          ? t('finalLabel', state.lang)
          : t('rawLabel', state.lang);
      if (json) {
        process.stdout.write(`${renderJson(nextState, { version: VERSION })}\n`);
      } else {
        print([`${label} → ${next ? t('switchOn', state.lang) : t('switchOff', state.lang)}`,
          `${t('saved', state.lang)}: ${file}`]);
      }
      return 0;
    }

    case 'mode': {
      // 0.5.x 别名（0.6.0 移除）：旧模式值 → (channel, tier)，输出一行 warn
      const target = rest[1];
      if (target === undefined) {
        print([`${t('mode', state.lang)}: a / b / c（${state.lang === 'zh' ? '精简 / 复核 / PTC兼容' : 'minimal / review / PTC-compat'}）；${state.lang === 'zh' ? '旧值' : 'legacy'}: balanced|lean|compat|power`]);
        return 1;
      }
      const agentMode = normalizeAgentMode(target);
      if (agentMode !== undefined) {
        const spec = getAgentMode(agentMode) ;
        const next               = { ...state, channel: spec.channel, tier: spec.tier, mode: agentMode, finalCheck: spec.finalCheck };
        const file = save(next);
        if (json) process.stdout.write(`${renderJson(next, { version: VERSION })}\n`);
        else print([`mode=${agentMode} (${spec.label[state.lang]}) → channel=${spec.channel} tier=${spec.tier} finalCheck=${spec.finalCheck ? 'on' : 'off'}`, `${t('saved', state.lang)}: ${file}`]);
        return 0;
      }
      if (!isLegacyModeId(target)) {
        print([`${t('unknownChannel', state.lang)} / ${t('unknownTier', state.lang)}（${state.lang === 'zh' ? '旧模式值可选: balanced|lean|compat|power' : 'legacy values: balanced|lean|compat|power'}）`]);
        return 2;
      }
      const mapped = resolveLegacyMode(target);
      const next               = { ...state, channel: mapped.channel, tier: mapped.tier };
      const file = save(next);
      if (json) {
        process.stdout.write(`${renderJson(next, { version: VERSION })}\n`);
      } else {
        print([`${state.lang === 'zh' ? '旧模式' : 'legacy mode'} ${target} → channel=${mapped.channel} tier=${mapped.tier}（${state.lang === 'zh' ? '别名映射' : 'aliased'}）`,
          `${t('saved', state.lang)}: ${file}`]);
      }
      return 0;
    }

    case 'lang': {
      const target = rest[1];
      if (!isLang(target)) {
        print([t('unknownLang', state.lang)]);
        return 2;
      }
      const next               = { ...state, lang: target };
      save(next);
      print([renderStatusBar(next, { version: VERSION, columns: columns() })]);
      return 0;
    }

    case 'intents': {
      // F6 停机核对出口：列出各会话"有意图无回执"（pending）与失败意图（failed）；
      // --ack <sessionId> 追加 ack 记录闭合全部 pending（人工确认"未发生/放弃"后执行）。
      const stateRoot = resolveStateDir();
      const intentsDir = `${stateRoot}/intents`;
      const ackTarget = rest[1] === '--ack' ? rest[2] : undefined;
      const zh = state.lang === 'zh';
      let sessions           = [];
      try {
        sessions = readdirSync(intentsDir).filter((f) => f.endsWith('.jsonl')).map((f) => f.replace(/\.jsonl$/, ''));
      } catch {
        sessions = [];
      }
      if (sessions.length === 0) {
        print([zh ? '没有意图日志（无写入或 F6 未启用）。' : 'No intent logs (no writes, or F6 disabled).']);
        return 0;
      }
      if (ackTarget !== undefined) {
        // 0.6.1 审计 P3：列表显示的是安全化文件名，用户拿原始 sessionId --ack 会失败。
        // 先在文件名命中；未命中则按记录里的原始 sessionId 反查（含 ':'/'/' 的 id 必走这条）。
        let matchedSession = sessions.includes(ackTarget) ? ackTarget : undefined;
        if (matchedSession === undefined) {
          for (const session of sessions) {
            const { records } = loadIntentRecords(intentFileOf(stateRoot, session));
            if (records.some((r) => r.sessionId === ackTarget)) {
              matchedSession = session;
              break;
            }
          }
        }
        if (matchedSession === undefined) {
          print([zh ? `未知会话：${ackTarget}` : `Unknown session: ${ackTarget}`]);
          return 2;
        }
        const file = intentFileOf(stateRoot, matchedSession);
        const { records } = loadIntentRecords(file);
        const open = pendingIntents(records).filter((p) => p.state === 'pending');
        if (open.length === 0) {
          print([zh ? `会话 ${ackTarget} 没有待核对的意图。` : `Session ${ackTarget} has no pending intents.`]);
          return 0;
        }
        appendIntentRecord(file, { type: 'ack', seq: records.length + 1, at: new Date().toISOString(), intentSeqs: open.map((p) => p.intent.seq), note: 'cli --ack' });
        print([zh
          ? `已确认 ${open.length} 条意图（会话 ${ackTarget}）：下一次 resume 不再停机核对。`
          : `Acked ${open.length} intent(s) for session ${ackTarget}: next resume will not halt.`]);
        return 0;
      }
      const lines           = [zh ? '写前意图核对（F6）：' : 'Intent triage (F6):'];
      for (const session of sessions) {
        const { records, badLines } = loadIntentRecords(intentFileOf(stateRoot, session));
        const pending = pendingIntents(records).filter((p) => p.state === 'pending');
        const failed = pendingIntents(records).filter((p) => p.state === 'failed');
        lines.push(`  ${session}: ${zh ? '待核对' : 'pending'} ${pending.length} · ${zh ? '失败已闭合' : 'failed(closed)'} ${failed.length}${badLines > 0 ? ` · ${zh ? '坏行' : 'bad lines'} ${badLines}` : ''}`);
        for (const p of pending) {
          lines.push(`    - [seq ${p.intent.seq}] ${p.intent.op} ${p.intent.path} (cmd=${p.intent.cmdId} fp=${p.intent.fingerprint} at=${p.intent.at})`);
        }
      }
      lines.push('', zh
        ? '待核对 = 写入可能已发生（进程在写入中被杀）。人工核对文件后：dsh-stream-agent intents --ack <sessionId> 闭合；'
        : 'Pending = the write MAY have happened (process killed mid-write). Verify files, then run: dsh-stream-agent intents --ack <sessionId>');
      print(lines);
      return 0;
    }

    case 'protocol': {
      // main() 已把 --json 从 rest 里滤掉，这里按需回传给 protocolCommand
      const result = protocolCommand(json ? [...rest.slice(1), '--json'] : rest.slice(1), state.lang);
      print(result.lines);
      return result.code;
    }

    case 'limits': {
      // 未出现的键 = 沿用默认层（thinkflow 对齐）；0 = 显式不限制（并行度/锚间隔例外，0=用默认）。
      const zh = state.lang === 'zh';
      const tail = rest.slice(1);
      const setIndex = tail.indexOf('--set') >= 0 ? tail.indexOf('--set') : tail.indexOf('--replace');
      const replace = tail.includes('--replace');
      if (tail.includes('--reset')) {
        const { file, limits } = updatePersistedLimits({}, { replace: true }, (message) => console.error(message));
        if (json) {
          const effective = mergeLimits(THINKFLOW_ALIGNED_LIMITS, limits);
          process.stdout.write(`${JSON.stringify({ limits, effective, file }, null, 2)}\n`);
        } else {
          print([zh ? `已清空全部上限（= 回默认层，不是“不限制”）：${file}` : `Cleared every limit (= back to the default layer, not “no caps”): ${file}`]);
        }
        assertEmptyLimits(limits);
        return 0;
      }
      if (setIndex >= 0) {
        // 标志词不能混进 key=value（`--set k=v --replace` 是文档写法；不剥离会解析成 "--replace"）。
        const raw = tail.slice(setIndex + 1)
          .filter((token) => !token.startsWith('--'))
          .join(' ')
          .replace(/[,;]/g, ' ')
          .trim();
        const assignments = raw.split(/\s+/).filter((s) => s !== '');
        const parsed = parseLimitAssignments(assignments);
        if (parsed.errors.length > 0) {
          print([zh ? '参数有误：' : 'Invalid arguments:', ...parsed.errors.map((e) => `  - ${e}`)]);
          return 2;
        }
        if (Object.keys(parsed.patch).length === 0) {
          print([zh ? '未提供任何上限（例：--set maxSteps=40,maxInputTokens=48000）' : 'No limits given (e.g. --set maxSteps=40,maxInputTokens=48000)']);
          return 2;
        }
        const { file, limits } = updatePersistedLimits(parsed.patch, { replace }, (message) => console.error(message));
        const effective = mergeLimits(THINKFLOW_ALIGNED_LIMITS, limits);
        if (limits['stallReentries'] === undefined && limits['maxReentries'] !== undefined) effective.stallReentries = limits['maxReentries'];
        if (json) {
          process.stdout.write(`${JSON.stringify({ limits, effective, file, catalog: publicLimitCatalog(limits, { defaults: THINKFLOW_ALIGNED_LIMITS, effective }) }, null, 2)}\n`);
        } else {
          print([
            zh ? `已写入 ${Object.keys(parsed.patch).length} 项上限${replace ? '（整组替换）' : '（增量）'}：${file}` : `Wrote ${Object.keys(parsed.patch).length} limit(s)${replace ? ' (replaced)' : ' (merged)'}: ${file}`,
            ...renderLimitsLines(limits, zh),
          ]);
        }
        return 0;
      }
        const { limits } = readPersistedControl(undefined, (message) => console.error(message));
      const effective = mergeLimits(THINKFLOW_ALIGNED_LIMITS, limits);
      if (limits['stallReentries'] === undefined && limits['maxReentries'] !== undefined) effective.stallReentries = limits['maxReentries'];
      if (json) {
        process.stdout.write(`${JSON.stringify({ limits, effective, catalog: publicLimitCatalog(limits, { defaults: THINKFLOW_ALIGNED_LIMITS, effective }) }, null, 2)}\n`);
        return 0;
      }
      print([
        zh ? '行为上限（未设 = 沿用默认层；0 = 显式不限制；maxParallelToolCalls/peekAnchorEvery 的 0 = 用默认 3/200）' : 'Behavior limits (unset = default layer; 0 = no cap; 0 for maxParallelToolCalls/peekAnchorEvery = default 3/200)',
        ...renderLimitsLines(limits, zh, effective),
        '',
        zh ? '「生效」= 默认层 + 本文件；装配 config / 档位 / 通道覆盖只在运行时可见（dsh-stream-agent status --json 的 effective）'
          : 'effective = default layer + this file; assembly/tier/channel overrides are runtime-only (see status --json effective)',
        zh ? '定义方式：--set maxSteps=40,maxInputTokens=48000   清空：--reset' : 'Define: --set maxSteps=40,maxInputTokens=48000   Clear: --reset',
        zh ? '也可写进 preset 的 config.limits / config.limitsByChannel' : 'Or set config.limits / config.limitsByChannel in the preset',
      ]);
      return 0;
    }

    case 'bar': {
      if (json) {
        process.stdout.write(`${renderJson(state, { version: VERSION, columns: columns() })}\n`);
        return 0;
      }
      const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true && !once;
      if (!interactive) {
        print(renderPanel(state, { version: VERSION, columns: columns() }));
        if (process.stdin.isTTY !== true) print(['', `  ${t('notTty', state.lang)}`]);
        return 0;
      }
      runInteractive(state);
      return 0;
    }

    default:
      print([`${t('usage', state.lang)}: dsh-stream-agent [bar|status|channel|tier|fold|final|raw|mode|lang|limits|intents|protocol|help]`]);
      return 2;
  }
}

const invokedDirectly = (process.argv[1] ?? '').endsWith('control-bar-cli.js')
  || (process.argv[1] ?? '').endsWith('control-bar-cli.ts');

if (invokedDirectly) {
  // 管道下游提前关闭（`| head`）不是错误：安静退出，别把 EPIPE 栈打到用户脸上
  process.stdout.on('error', (error                   ) => {
    if (error?.code === 'EPIPE') process.exit(0);
  });
  process.exitCode = main(process.argv.slice(2));
}
