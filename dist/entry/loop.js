// DSH plugin entry. Bind services and preserve the public API of earlier releases.
                                                             
import { isLang, switchSummaryLine } from '../kernel/control-bar.js';
import { useFunctions } from '../kernel/function-tools.js';
import {
  THINKFLOW_ALIGNED_LIMITS, limitOf, mergeLimits, publicLimitCatalog, sanitizeLimitPatch,
                   
} from '../kernel/limits.js';
import {
  CHANNELS, TIERS, getAgentMode, isChannelId, isLegacyModeId, isTierId,
  normalizeAgentMode, publicChannelCatalog, publicLegacyModeCatalog, publicModeCatalog,
  publicTierCatalog, resolveLegacyMode,                                             
} from '../kernel/modes.js';
import { isSecretPath } from '../kernel/security.js';
                                                           
import { VERSION } from '../version.js';
import {
  acquireHostModule, createStreamAgentFactory,                                                      
} from './agent-factory.js';
import {
  parseSwitchValue, readPersistedControl, resolveControlState, writePersistedControl,
} from './control-state.js';
import { asPluginEffect, getService } from './cordis-compat.js';
import {
  DEFAULT_CONCURRENCY_TARGETS, authorizeSessionDataScope, detailString, detectCodeChannelSource,
  hasRegisteredTool, installReadOnlyConcurrency, resolveSessionDirectory, safeHasEmit,
                            
} from './host-capabilities.js';
import {
  appendIntentRecord, intentFileOf, loadIntentRecords, pendingIntents, reconcilePendingIntents,
} from './intent-log.js';
import {
  appendLedgerRecord, createJsonlPersistence, ledgerFileOf, resolveStateDir, safeFileName,
} from './json-persistence.js';
import {
  asSurfaceProfile, resolveProtocolLevel, sanitizeProtocolSections,                      
} from './loop-config.js';
import {
  HOST_DEFAULT_MAX_PARALLEL_BINDINGS, createCodeExecutor, defaultBindingLane, describePtcRuntime,
  looksLikePtcRuntime,
} from './ptc-bridge.js';
import { createSessionEventWriter, debugTrace, lastRecordedTurn } from './session-events.js';
import { SingleStreamDriver, dispatchTargetOf } from './single-stream-driver.js';
             
                                                                                                     
                               
import { clearTakeover, markDegrade, markTakeover, takeover } from './takeover-registry.js';
import { DEFAULT_TOOL_MAPPING } from './tool-mapping.js';
import { createFsRevisionFacts } from './tool-results.js';
                                                                                         
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export {                        finishCode, isContextOverflowFinish, finishMessage } from './stream-recovery.js';
export {
                                                                               
                                                                                               
                                                                                      
                                                                                                   
} from './stream-contracts.js';
export { HOST_SHELL_TOOL,                   DEFAULT_TOOL_MAPPING, repairPythonArg } from './tool-mapping.js';
export {
  DEFAULT_SEGMENT_MAX_CHARS, DEFAULT_STALL_GUARD, STEP_PROSE_COMMIT_LIMIT, MAX_TRUNCATION_RETRIES,
  DSML_RUNAWAY_ABORT_CHARS, DSML_RUNAWAY_NUDGE, MAX_PREFIX_AUTO_CONTINUES, DEFAULT_PEEK_ANCHOR_EVERY,
  DURABLE_TAIL_PREFIXES, parsePlanItems, planActiveDuplicates,                      dispatchTargetOf,
  SingleStreamDriver,
} from './single-stream-driver.js';
export {
  isPluginDigestProse, isActionIntentProse, visibleAssistantProse, normalizeProse,
  malformedCloserNudge,
} from './turn-feedback.js';
export {
  DEFAULT_SYSTEM_PROMPT, DEFAULT_SYSTEM_PROMPT_NO_FINAL, SHELL_DIALECT_PWSH_NOTE,
  SHELL_DIALECT_POSIX_NOTE, SHELL_DIALECT_CMD_NOTE, DEFAULT_PROTOCOL_TEXT, DEFAULT_INVARIANTS,
  DEFAULT_INVARIANTS_NO_FINAL, DEFAULT_CODE_PROTOCOL_SECTION, DEFAULT_CALL_PROTOCOL_SECTION,
  DEFAULT_MAX_READ_CHARS, DEFAULT_CODE_CHANNEL_SYSTEM_PROMPT, DEFAULT_CODE_BRIDGE_PROTOCOL_SECTION,
  DEFAULT_CODE_VALUE_INJECT_LIMIT, DEFAULT_NATIVE_RESULT_LIMIT, DEFAULT_CODE_LOOP_PROTOCOL_SECTION,
} from './stream-prompts.js';
export {
  joinCodeOutput, codeLogsBody, writeDiskSummary, writeDiskBrief,                          
  DEFAULT_READ_FEEDBACK_LIMIT, DEFAULT_READ_FEEDBACK_BUDGET_PER_REQUEST, observationKey,
  decodeUtf16TextFile, normalizeSandboxMode,
} from './tool-results.js';
export { estimatePromptTokens, toWireMessages, normalizeStreamShim } from './request-messages.js';
export {
                        lastRecordedTurn, createSessionEventWriter, extractUserMessageContent,
  debugTrace,
} from './session-events.js';
export {                           StreamLoopAgent } from './stream-agent.js';
export {
                                                                              
                                                                              
                                                                                        
                                                                                        
                     createStreamAgentFactory, attachSessionLedger,
} from './agent-factory.js';
export {
                        asSurfaceProfile, asSurfacePolicy, sanitizeProtocolSections,
  resolveProtocolLevel,
} from './loop-config.js';
export {
  detectCodeChannelSource,                        installReadOnlyConcurrency,
  authorizeSessionDataScope,                            resolveSessionDirectory,
} from './host-capabilities.js';

/**
 * Cordis 插件名与服务依赖声明（镜像 dsh-headless/lib/index.js:100-107 的函数插件约定：
 * loader 等这些服务就绪后才调 apply，避免加载期 ctx.llm/ctx.tools 尚未挂载的时序问题）。
 */
export const name = 'stream-agent';

export const inject = ['llm', 'tools', 'agents', 'sessions', 'systemPrompt', 'sessionProjections'];

export default function apply(ctx   
                                                                              
                                                                                  
                                                                               
                                                                                         
                                 
                                                     
                                                        
 , config                  = {})                                                                                {
  const logger = getService                                  (ctx, 'logger');
  const warning = (message        , detail          )       => {
    // 红线 5：告警走宿主 logger（可用时），否则 console.error —— 都不静默
    const text = `[stream-loop] ${message}${detail === undefined ? '' : ` :: ${detailString(detail)}`}`;
    if (logger?.warn !== undefined) logger.warn(text);
    else console.error(text);
  };

  const resolveScopeCtx = authorizeSessionDataScope(ctx, warning);

  // v0.2.1：全部服务读取走 getService —— Cordis 对未 inject 的属性裸读会抛
  // "cannot get property ... without inject"，v0.2.0 因此整层接管未激活（见 cordis-compat.ts）。
  const llm = getService                                                                           (ctx, 'llm');
  // v0.4.0：tools 服务取全量面（resolve/schemas 给 ToolSurface；execute 给工具批）
  const tools = getService                                                                                                                                                                                                                                                                                                                                                                             (ctx, 'tools');
  if (llm === undefined || typeof llm.stream !== 'function') {
    throw new Error('[stream-loop] ctx.llm.stream 不可用：entry 挂载失败（需要 dsh-llm 服务在位）');
  }
  if (tools === undefined || typeof tools.execute !== 'function') {
    throw new Error('[stream-loop] ctx.tools.execute 不可用：entry 挂载失败（需要 dsh-tools 服务在位）');
  }
  // v0.6.6：本插件自带的 streambash（真 Git Bash）是否已注册。装载顺序由 bundle 保证
  // （stream-agent-streambash 在 loop 之前），因此这里探测一次即可。
  const streambashAvailable = hasRegisteredTool(tools, 'streambash');
  // P0-3（对齐 dsh-flash-presets 0.3.4 lib/tool-concurrency.js）：只读工具补并发安全标记。
  {
      // v0.6.3（R49 排障）：`STREAM_AGENT_DEBUG_CONFIG=1` 时把宿主实际交付的 config 键集
      // 打到 stderr（不走宿主 logger——logger 可能被静默）。默认零输出。
      if (process.env['STREAM_AGENT_DEBUG_CONFIG'] === '1') {
        const raw = config                           ;
        const keys = Object.keys(raw).sort();
        console.error(`[stream-loop] config keys(${keys.length}) :: ` + keys.map((k) => {
          const v = raw[k];
          return `${k}=${typeof v === 'object' ? JSON.stringify(v).slice(0, 60) : String(v)}`;
        }).join(' '));
      }
    const concurrency = config.toolConcurrency ?? {};
    if (concurrency.enabled !== false) {
      // 标记发生在**取定义时**（第一次调度），安装返回时 marked 必然为空——旧代码在这里
      // 判 `marked.length > 0` 是死分支，"已标记并发安全"的告警永远不会出现。改走回调。
      let reportedFailure = false;
      const marked = installReadOnlyConcurrency(tools, concurrency.targets ?? DEFAULT_CONCURRENCY_TARGETS, {
        onMark: (name) => warning(`[stream-loop] 只读工具已标记并发安全：${name}（宿主调度器此后按 === true 并行）`),
        onFailure: (site, name, error) => {
          if (reportedFailure) return;
          reportedFailure = true;
          warning(`[stream-loop] 只读并发标记失败（${site}: ${name}）：服务或工具定义只读，glob/grep 仍按 exclusive 串行`, error);
        },
      });
      if (marked === null) {
        warning('[stream-loop] 只读并发标记未安装：宿主 tools.executable 不可用或只读（glob/grep 仍按 exclusive 串行）');
      }
    }
  }

  // 默认模型三级回退：agentOptions（宿主 agentDefaultModel 惰性 getter）→ entry config →
  // 宿主 agentDefaultModel → 最后兜底。桌面端部署常只挂 deepseek-account 路由，
  // 硬编码 deepseek-official/deepseek-chat 会请求到无凭据的路由。
  const agentDefaultModel = getService                                                                                          (ctx, 'agentDefaultModel');
  const defaultSelection = agentDefaultModel?.currentSelection?.() ?? {};
  const stateRoot = resolveStateDir(config.stateDir);
  // 控制状态（0.5.0 两轴）：显式 config（channel/tier，旧 mode 走别名 + warn）
  // > STREAM_AGENT_CHANNEL/STREAM_AGENT_TIER（旧 STREAM_AGENT_MODE 走别名）> control.json > 默认。
  // §6.4 命名空间：streamAgent.{channel,tier,lang,mode} 为具名写法；根级别名保留一个 minor。
  const ns = config.streamAgent ?? {};
  const control = resolveControlState(
    {
      channel: config.channel ?? ns.channel,
      tier: config.tier ?? ns.tier,
      lang: config.lang ?? ns.lang,
      mode: config.mode ?? ns.mode,
      // 0.5.2：limits 三层合并（file → env → 显式 config）在 resolveControlState 内完成；
      // 这里不再重复合并，避免两处优先级不一致。
      ...(config.limits === undefined ? {} : { limits: config.limits }),
      ...(config.contextFold === undefined ? {} : { contextFold: config.contextFold }),
      ...(config.contextRaw === undefined ? {} : { contextRaw: config.contextRaw }),
    },
    config.stateDir,
    warning,
  );
  // 每次新建 agent 时重算：桌面控制页可以在不重启的情况下切通道/档位，
  // 已有的 driver 保持创建时的参数（会话内不突变），新会话拿到新参数。
  // 0.5.0（§4.2）：档位只提供数值默认（maxSteps/maxInputTokens/压缩/取回），不再携带
  // 任何工具面/并行度副作用（D2/D3 的成因正是旧预设顺手改了工具面）。
  const resolveEffective = (    
                     
               
                   
                                         
                                    
                             
                                  
                          
                                     
                        
                                
                                                             
                                                       
                                 
                                
  ) => {
    const surfacePolicyRaw = config.surfacePolicy ?? 'reserved-only';
    const surfacePolicy                = surfacePolicyRaw === 'profile' ? 'profile' : 'reserved-only';
    if (surfacePolicyRaw !== 'reserved-only' && surfacePolicyRaw !== 'profile') {
      warning(`[stream-loop] surfacePolicy 未知值 "${surfacePolicyRaw}"，归一 reserved-only（可用: reserved-only|profile）`);
    }
    if (surfacePolicy === 'profile') {
      warning('[stream-loop] surfacePolicy=profile 是 0.4.x 过滤行为（已弃用，仅回退演练 §12.4；默认 reserved-only 对第三方工具零影响）');
    }
    // 0.5.2：三层上限（全局 / 通道 / 档位）——全部来自用户；插件不补默认值。
    const sanitizeLayer = (input         , label        )              => {
      const parsed = sanitizeLimitPatch(input, label);
      for (const message of parsed.warnings) warning(`[stream-loop] ${message}`);
      return parsed.values;
    };
    const byChannel                                          = {};
    for (const channel of CHANNELS) {
      const raw = config.limitsByChannel?.[channel];
      if (raw !== undefined) byChannel[channel] = sanitizeLayer(raw, `config.limitsByChannel.${channel}`);
    }
    const byTier                                       = {};
    for (const tier of TIERS) {
      const raw = config.limitsByTier?.[tier];
      if (raw !== undefined) byTier[tier] = sanitizeLayer(raw, `config.limitsByTier.${tier}`);
    }
    return {
      channel: control.channel,
      tier: control.tier,
      mode: control.mode,
      selfReadFeedback: config.selfReadFeedback ?? 'full',
      // 'auto' = 交给 codeExecutor 是否存在决定（保持 v0.2.0 的"宿主有 PTC 就开"语义）
      enableCode: config.enableCode,
      persistFallback: config.persistFallback ?? true,
      maxParallelToolCalls: config.maxParallelToolCalls,
      maxReentries: config.maxReentries,
      budgetTokens: config.budgetTokens,
      limits: mergeLimits(control.limits, sanitizeLayer(config.limits, 'config.limits')),
      // 0.6.0 复查修复（preset replace 语义）：装配层原始值单独传给驱动器——
      // replace 清用户层（control.json / session）时装配层保留（装配 > 面板的层级不变）。
      assemblyLimits: sanitizeLayer(config.limits, 'config.limits'),
      limitsByChannel: byChannel,
      limitsByTier: byTier,
      surfacePolicy,
      toolSurface: asSurfaceProfile(config.toolSurface),
    };
  };
  const effective = resolveEffective();
  // 修复限制 3/4：本地持久化兜底（默认开启；模式或 config.persistFallback === false 关闭）
  const persistFallbackEnabled = effective.persistFallback !== false;
  // 0.2.0 PTC 桥接：ctx.ptcRuntime 在位（形状校验通过）→ tf-code 通道可用；
  // 形状不符或缺失 → 通道关闭（协议文本不声明 tf-code），告警不静默（红线 5）。
  // v0.2.1：ptcRuntime 是可选服务，只经 getService 探测（裸读即装载期抛错）。
  const ptcRuntime = getService                                            (ctx, 'ptcRuntime');
  // 0.5.0（§5.2）：代码通道三来源探测（U3 探针；R12——只按执行器实现判定，不按 preset id）。
  // preset 探测走 tools 内省 / run_code 工具清单；bridge 探测走 ptcRuntime 形状。
  // 0.6.1：探测不再只算一次。装载期快照（codeSourceAtLoad）用于告警与横幅；真正的判据是
  // 惰性探针（codeSourceProbe）——每次现取宿主 tools/ptcRuntime 服务重新判定。PTC preset
  // 按窗口/会话挂载，装载期探测常常早于它；驱动器构造与会话级 setChannel('code') 经惰性
  // 探针补判后，窗口后开 PTC 也能进入 PTC 兼容模式。
  const codeSourceAtLoad = detectCodeChannelSource(tools                                                 , ptcRuntime);
  const codeSourceProbe = ()                             =>
    detectCodeChannelSource(
      getService                                                                                                                                                                                             (ctx, 'tools')                                                 ,
      getService         (ctx, 'ptcRuntime'),
    );
  if (codeSourceAtLoad === null) {
    warning('[stream-loop] 代码通道来源判定 = none（装载期未检测到 PTC 预设或 ptcRuntime）：channel=code 将在会话创建与切换时经惰性探针实时补判，仍为空才拒绝（§5.2，不静默降级）');
  } else {
    warning(`[stream-loop] 代码通道来源判定 = ${codeSourceAtLoad}${codeSourceAtLoad === 'preset' ? '（PTC preset 在位：代码通道完全让位，§5.3）' : '（内置窄桥：受限能力，如实显示）'}`);
  }
  // Command execution and event emission always use the session's own driver.
  // The panel follows the newest live session and returns to the previous one on close.
  const activeDrivers = new Set                    ();
  let currentDriver                                ;
  function detachDriver(driver                                ) {
    if (!driver) return;
    activeDrivers.delete(driver);
    if (driver === currentDriver) currentDriver = Array.from(activeDrivers).at(-1);
  }
  // b 通道 PTC 对齐（第 2 轮，审查修正）：宿主 tool/ptc-dispatch* 是 session 事件，
  // 由宿主 executor 写入；插件在让位纪律下**不写宿主 session、不冒充宿主事件名**。
  // 这里只把子调用审计写进插件私有 ledger（plugin:tf-agent/*），供自身对账；
  // 真实宿主审计事件在 preset 通道下天然由宿主产生（本插件不干预）。
  // 0.5.2（审计 M4/M14）：出口按 agent 路由（DISPATCH_TARGETS），执行器端口补齐——
  //   surfaceToolNames（冻结工具面 → 全绑定生成）、maxParallelBindings（用户 limits）、
  //   classifyBinding（宿主 lane 语义）、onDescriptor（运行时描述符进状态面）。
  const ptc = looksLikePtcRuntime(ptcRuntime) ? ptcRuntime : undefined;
  const descriptor = ptc && describePtcRuntime(ptc);
  const hostLanguage = descriptor?.language;
  const languageSupported = hostLanguage === undefined || /^(typescript|javascript|ts|js)$/i.test(hostLanguage);
  const hasBridge = ptc !== undefined && languageSupported;
  // Execution settings belong to the owning session, independently of the
  // driver displayed by the shared desktop panel.
  const bindCodeExecutor = (owner                                 ) => ptc && languageSupported
    ? createCodeExecutor(ptc, {
        executeTools: (input) => tools.execute(input         ),
        onDispatch: (event, agent) => dispatchTargetOf(agent)?.writeDispatchLedger(event),
        // P5：绑定集 = 固定三绑定 + 本会话冻结工具面（driver 建好后才有面；取不到 = 空）。
        surfaceToolNames: () => owner.driver?.surfaceNames() ?? [],
        // 0.5.4-P8（H1-②）：内环配置按次现取（驱动器建好后才有归一值；disabled = 零代码路径）。
        codeLoop: () => owner.driver?.codeLoopConfig?.(),
        // P8-r1（S1）：内环密钥路径闸——判定函数与装配放宽口径都与 tf-read 同一套。
        isSecretPath,
        allowSensitivePaths: () => owner.driver?.codeLoopSecurity?.().allowSensitivePaths === true,
        onCodeLoopPolicy: (event) => owner.driver?.writeCodeLoopPolicy?.(event),
        // 用户未设（0）= 跟随宿主默认；显式 0 之外的负数不出现（sanitize 已挡）。
        maxParallelBindings: () => {
          const live = owner.driver?.limitsSnapshot();
          const explicit = live === undefined ? 0 : limitOf(live, 'maxParallelBindings');
          return explicit > 0 ? explicit : HOST_DEFAULT_MAX_PARALLEL_BINDINGS;
        },
        // 宿主 executionMode 同构：只认 `isConcurrencySafe(args) === true` 为并行，
        // 其余（未声明/隐藏/抛错）一律独占（fail-closed）。工具注册表缺席时退回白名单。
        classifyBinding: (name, args, agent) => {
          try {
            const registry = tools                
                                                                                                                                   
             ;
            const definition = registry.get?.(name, agent);
            if (definition !== undefined && typeof definition.isConcurrencySafe === 'function') {
              return definition.isConcurrencySafe(args) === true ? 'parallel' : 'exclusive';
            }
          } catch {
            // 分类器抛错 = 按宿主语义 fail-closed 独占，不冒进并行。
          }
          return defaultBindingLane(name);
        },
      })
    : undefined;
  if (!languageSupported) {
    warning(`ctx.ptcRuntime.language="${hostLanguage}" 不是 TypeScript/JavaScript：tf-code 程序体无法在该 runtime 执行 → code 通道关闭（回退标准通道）`);
  }
  if (ptcRuntime !== undefined && !hasBridge && languageSupported) {
    warning('ctx.ptcRuntime 形状不符（缺 resolve/run），tf-code 通道关闭（fail-open，其余行为不变）', ptcRuntime);
  }
  // wire 推理/思考配置清洗（红线 5：未知值不静默）。
  const reasoningStrategyWire = config.reasoningStrategy === undefined || config.reasoningStrategy === ''
    ? undefined
    : (config.reasoningStrategy === 'drop-stale' || config.reasoningStrategy === 'provider-required')
      ? config.reasoningStrategy                                      
      : (warning(`[stream-loop] reasoningStrategy="${config.reasoningStrategy}" 不是已知策略（可用: provider-required | drop-stale），已按默认 provider-required 处理`)                      );
  const thinkingModeWire = typeof config.thinkingMode === 'string' && config.thinkingMode.trim() !== ''
    ? config.thinkingMode.trim()
    : undefined;
  const factory = createStreamAgentFactory({
    ctx: ctx                                            ,
    resolveScopeCtx,
    createFallbackPersistence: persistFallbackEnabled
      ? (sessionId) => createJsonlPersistence(join(stateRoot, 'sessions'), sessionId, warning)
      : undefined,
    fallbackLedger: persistFallbackEnabled
      ? (sessionId) => {
          const file = ledgerFileOf(stateRoot, sessionId);
          return { file, appendRecord: (type        , data         ) => appendLedgerRecord(file, type, data) };
        }
      : undefined,
    createDriver({ agentOptions, session, sessionId }) {
      const live = resolveEffective();
      // 0.5.4（P1）：三态分流开关。未知取值归一 'auto' 并告警（不静默改语义）。
      const toolFlowRaw = config.toolFlow ?? 'auto';
      if (toolFlowRaw !== 'auto' && toolFlowRaw !== 'barrier-all') {
        warning(`[stream-loop] toolFlow 未知值 "${toolFlowRaw}"，归一 auto（可用: auto|barrier-all）`);
      }
      const toolFlow               = toolFlowRaw === 'barrier-all' ? 'barrier-all' : 'auto';
      // K2：会话工作区解析在构造驱动器之前完成——未显式配置 projectDir 时，
      // 文件根/回执/版本守卫必须落到会话工作区（桌面进程 cwd 是 DSH profile 目录）。
      const workingDirectory = getService                      (ctx, 'workingDirectory');
      const resolvedCwd = resolveSessionDirectory(session, workingDirectory);
      const effectiveProjectDir = config.projectDir !== undefined && config.projectDir !== ''
        ? config.projectDir
        : resolvedCwd;
      const cfg                     = {
        initialTurn: lastRecordedTurn(session),
        projectDir: effectiveProjectDir,
        assemblyLimits: live.assemblyLimits,
        provider: agentOptions.provider || config.provider || defaultSelection.provider || '',
        model: agentOptions.model || config.model || defaultSelection.model || '',
        dependencyRecall: config.dependencyRecall,
        reasoningEffort: agentOptions.reasoningEffort ?? config.reasoningEffort ?? defaultSelection.reasoningEffort,
        // v0.6.6：壳工具选择与映射必须从装配层透传（旧代码只在类型里声明，生产路径从未赋值）。
        // 优先选择已注册的 StreamBash，否则保持宿主的 auto 判定。
        shellTool: config.toolMapping !== undefined
          ? 'custom'
          : (config.shellTool ?? (streambashAvailable ? 'streambash' : 'auto')),
        toolMapping: config.toolMapping ?? DEFAULT_TOOL_MAPPING,
        // ---- 0.5.0 两轴 + 0.5.2 用户上限（§4.2/§4.5）----
        channel: live.channel,
        tier: live.tier,
        mode: live.mode,
        limits: mergeLimits(
          Number.isSafeInteger(agentOptions.maxTokens) && agentOptions.maxTokens  >= 0
            ? { maxTokens: agentOptions.maxTokens } : undefined,
          live.limits,
        ),
        limitsByChannel: live.limitsByChannel,
        limitsByTier: live.limitsByTier,
        maxSteps: config.maxSteps,
        maxInputTokens: config.maxInputTokens,
        compactAggressiveness: config.compactAggressiveness,
        // 0.5.4 调整批次：压缩区间（归一在驱动器构造期做，装配层只透传用户原值）
        compaction: config.compaction,
        compactionGovernance: config.compactionGovernance,
        resultProjection: config.resultProjection,
        // 0.6.4：三种用户模式 + 复核开关 + 标量压缩水位（面板可调；嵌套对象会被宿主合并丢弃）
        review: config.review,
        compactionHighWater: config.compactionHighWater,
        compactionLowWater: config.compactionLowWater,
        compactionMode: config.compactionMode,
        keepRecent: config.keepRecent,
        maxSummaryChars: config.maxSummaryChars,
        peekBudgetChars: config.peekBudgetChars,
        effectElision: config.effectElision,
        effectElisionKeepRecent: config.effectElisionKeepRecent,
        stateDigest: config.stateDigest,
        surfaceCompaction: config.surfaceCompaction,
        spanLedger: config.spanLedger,
        // 0.5.4（P1）：工具三态分流（auto 默认 / barrier-all = 0.5.3 语义）
        toolFlow,
        // 0.5.4（P2）：批次反馈合并（默认关；显式 true 才合）
        mergeBatchFeedback: config.mergeBatchFeedback,
        // 0.5.4（P6）：tf-batch 声明式批量执行（默认开；toolBatch=false 关）
        toolBatch: config.toolBatch,
        // 0.5.4（P7c）：单命令投影（tf-read / tf-peek 的 select/head/count；默认开；projection=false 关）
        projection: config.projection,
        // 0.5.4（P7d）：缓存感知装配（默认开；false = v0.4.0 二分现状，逐字节一致）
        cacheAwareAssembly: config.cacheAwareAssembly,
        // 0.5.4（P7a）：投机预取（默认关；显式 { enabled: true } 才开）
        speculativePrefetch: config.speculativePrefetch,
        // 0.5.4（P7b）：结果生命周期分层（默认关；默认值下与 P5 现状等价）
        resultLifecycle: config.resultLifecycle,
        // 0.5.4-P8 批次一：瞬时重试（H1-④，默认开）/ tf-code 内环（H1-②，默认关）/
        // 预言式收尾 run 谓词（H1-③，默认关）——归一在驱动器构造期做，装配层只透传原值
        transientRetry: config.transientRetry,
        codeLoop: config.codeLoop,
        contentIdentity: config.contentIdentity,
        toolIndexing: config.toolIndexing,
        branchPrewrite: config.branchPrewrite,
        noteLog: config.noteLog,
        peekIndex: config.peekIndex,
        maxReadChars: config.maxReadChars,
        readFeedbackLimit: config.readFeedbackLimit,
        prefixPolicy: config.prefixPolicy,
        rebaseBudgetRatio: config.rebaseBudgetRatio,
        maxRebasesPerTurn: config.maxRebasesPerTurn,
        maxRebasesPerSession: config.maxRebasesPerSession,
        surfacePolicy: live.surfacePolicy,
        // 0.5.0（§5.2）：代码通道来源判定（apply() 装载期快照 + 0.6.1 惰性探针实时补判；
        // 显式配置绕过探测）
        codeChannelSource: config.codeChannelSource,
        ...(codeSourceAtLoad !== null ? { codeSource: codeSourceAtLoad } : {}),
        codeSourceProbe,
        // wire 推理/思考配置（清洗后；undefined = 驱动器默认 provider-required/disabled）
        ...(reasoningStrategyWire === undefined ? {} : { reasoningStrategy: reasoningStrategyWire }),
        ...(thinkingModeWire === undefined ? {} : { thinkingMode: thinkingModeWire }),
        // 观测预算（D7：只告警不改行为）
        observeBudgetTokens: config.observeBudgetTokens,
        // 0.5.0（附录 A）：taskBudget = 任务级便捷写法的会话级默认
        ...(config.taskBudget === undefined || config.taskBudget === null ? {} : { taskBudget: config.taskBudget }),
        maxParallelToolCalls: live.maxParallelToolCalls,
        maxReentries: live.maxReentries,
        stallReentries: config.stallReentries,
        toolsHint: config.toolsHint,
        streamIdleTimeoutMs: config.streamIdleTimeoutMs,
      streamFirstTokenTimeoutMs: config.streamFirstTokenTimeoutMs,
        budgetTokens: live.budgetTokens,
        selfReadFeedback: live.selfReadFeedback,
        enableCode: live.enableCode,
        codeTimeoutMs: config.codeTimeoutMs,
        codeQuota: config.codeQuota,
        codeValueInjectLimit: config.codeValueInjectLimit,
        nativeResultLimit: config.nativeResultLimit,
        toolResultChars: config.toolResultChars,
        observationMaxChars: config.observationMaxChars,
        // 0.5.4（P5）：结果落文档（归一在驱动器构造期做，装配层只透传用户原值）
        resultStore: config.resultStore,
        enablePlan: config.enablePlan,
        contextFold: control.contextFold,
        autoContinueOnPrefixFail: config.autoContinueOnPrefixFail,
        // 0.6.0 正式版：原样档 / 密钥保护 / 脱敏 / 变更回执
        contextRaw: control.contextRaw,
        allowSensitivePaths: config.allowSensitivePaths,
        redactOutput: config.redactOutput,
        changeReceipts: config.changeReceipts,
        segmentMaxChars: config.segmentMaxChars,
        nativeToolSchemas: config.nativeToolSchemas,
        systemPrompt: config.systemPrompt,
        protocolText: config.protocolText,
        invariants: config.invariants,
        // v0.4.1 协议组件化（档位/段增删/自定义追加）：入口宽松表先洗净（未知段告警丢弃），
        // 未知档位归一 full + 告警；protocolText 显式替换仍压过档位与段配置
        protocolLevel: resolveProtocolLevel(config.protocolLevel, warning),
        protocolSections: sanitizeProtocolSections(config.protocolSections, warning),
        protocolAppend: config.protocolAppend,
        // v0.5.0 工具面：reserved-only 默认（第三方工具透传）；profile 仅回退演练（已弃用）
        toolSurface: live.toolSurface,
        nativeTools: config.nativeTools === true,
        functionTools: config.functionTools,
        callCommand: config.callCommand !== false,
        strictAdmission: config.strictAdmission === true,
      };
      // Infer only for a fresh profile. Never persist one model's automatic selection
      // or use it when selecting a different model in a concurrent session.
      if (control.channelSource === 'default' && control.tierSource === 'default'
          && (config.mode ?? ns.mode) === undefined && config.review === undefined
          && config.protocolLevel === undefined && config.enablePlan === undefined
          && useFunctions({ ...cfg, mode: 'a' }, 'standard')) {
        cfg.mode = 'a';
        cfg.tier = getAgentMode('a') .tier;
      }
      const owner                                  = {};
      const codeExecutor = bindCodeExecutor(owner);
      // F6 恢复意图：意图日志端口（fsync 落盘；enableIntents: false 关闭——回退点）。
      // 写前意图在派发前落盘、写后回执落定即记；崩溃后"有意图无回执"= 写入可能已发生。
      const intentsEnabled = config.enableIntents !== false;
      const intentBook = new Map                ();
      const intentFile = sessionId !== undefined && sessionId !== '' ? intentFileOf(stateRoot, sessionId) : undefined;
      const loadIntentState = ()                  => {
        if (intentFile === undefined) return { seq: 0 };
        try {
          return { seq: loadIntentRecords(intentFile).records.length };
        } catch {
          return { seq: 0 };
        }
      };
      const intentSeqState = intentsEnabled ? loadIntentState() : { seq: 0 };
      const driver = new SingleStreamDriver(
        {
          stream: (options) => llm.stream(options),
          executeTools: (input) => tools.execute(input),
          // v0.4.0（P1）：宿主 tools 全量面（resolve/schemas）——方法缺失或解析失败时
          // ToolSurfaceHolder 自行降级 L2（protocol-only，一行注入 + 台账）
          ...(tools === undefined ? {} : { toolsService: tools                                }),
          ...(codeExecutor === undefined ? {} : { executeCode: codeExecutor }),
          // 0.5.2（审计 M17）：运行时描述符进 driver（协议段 + 状态面消费）。
          ...(descriptor === undefined ? {} : { ptcDescriptor: descriptor }),
          // b 通道 PTC 对齐（第 2 轮，审查修正）：装配两个端到端端口——
          // ① sandbox 策略解析：宿主注入 resolveSandboxPolicy（返回宿主策略对象），插件不自行构造；
          // ② release：优先用注入端口，否则从 ptcRuntime 的 async release 方法桥接。
          // ① sandbox：优先装配显式注入；否则从宿主 sandboxPolicy.resolve({session, mode}) 派生
          //    （宿主真实 API，见 dsh-sandbox-policy/src/index.ts:135+）。
          //    0.5.2（审计 M6）：必须带 **session** —— 宿主按会话给出有效策略（会话级
          //    sandbox/mode override、工作区边界都挂在这里）；只传 mode 等于绕过会话策略，
          //    让程序跑在比会话约定更宽的沙箱里。session 在 createDriver 闭包里，故在此解析。
          ...(config.resolveSandboxPolicy !== undefined
            ? { resolveSandboxPolicy: config.resolveSandboxPolicy }
            : (() => {
                const sp = getService                                                                  (ctx, 'sandboxPolicy');
                if (sp === undefined || typeof sp.resolve !== 'function') return {};
                const resolve = sp.resolve.bind(sp);
                return {
                  resolveSandboxPolicy: (name         ) => {
                    try {
                      const request = name === undefined ? { session } : { session, mode: name };
                      const policy = resolve(request);
                      if (policy === undefined || policy === null) {
                        warning(`[stream-loop] sandboxPolicy.resolve(${name === undefined ? '常驻' : `mode:"${name}"`}) 返回空策略：本次不传 sandboxPolicy（宿主保持自身默认）`);
                        return undefined;
                      }
                      return policy;
                    } catch (error) {
                      warning(`[stream-loop] sandboxPolicy.resolve(${name === undefined ? '常驻' : `mode:"${name}"`}) 失败：本次不传 sandboxPolicy（fail-open，不静默降级为更宽策略）`, error);
                      return undefined;
                    }
                  },
                };
              })()),
          // ③ 0.5.3：单次提权审批——走宿主 @deepseek-ai/dsh-sandbox 的 approveEscalation
          //    与 approval 服务（不自行弹窗、不自造策略）。模块/服务任一缺席 → 端口不存在，
          //    tf-code sandbox_permissions 按 escalation-unavailable 失败（fail-closed）。
          ...(config.approveEscalation !== undefined
            ? { approveEscalation: config.approveEscalation }
            : {
                approveEscalation: async (request, context) => {
                  const mod = await acquireHostModule(ctx, '@deepseek-ai/dsh-sandbox')     
                                                                                             
                               ;
                  const approve = mod?.approveEscalation;
                  if (typeof approve !== 'function') throw new Error('宿主未导出 approveEscalation（@deepseek-ai/dsh-sandbox）');
                  const approver = getService         (ctx, 'approval');
                  return await approve(request, {
                    ...(approver === undefined ? {} : { approver }),
                    ...(context.agent === undefined ? {} : { agent: context.agent }),
                    callId: context.callId,
                    toolName: context.toolName,
                    signal: context.signal,
                  });
                },
              }),
          ...(config.ptcRuntimeRelease !== undefined
            ? { ptcRuntimeRelease: config.ptcRuntimeRelease }
            : ptcRuntime !== undefined && typeof ptcRuntime.release === 'function'
              ? { ptcRuntimeRelease: (owner        ) => ptcRuntime.release (owner) }
              : {}),
          ...(config.revisionFacts !== undefined
            ? { revisionFacts: config.revisionFacts }
            : config.revisionGuard === false
              ? {}
              : { revisionFacts: createFsRevisionFacts(effectiveProjectDir) }),
          // v0.3.1 思考过程实时帧：宿主事件总线在位（cordis ctx.emit）才接线；
          // 发射契约由驱动器保证（revision/index 递增、异常熔断），宿主无监听器时是 no-op。
          ...(safeHasEmit(ctx)
            ? {
                emitHostEvent: (event        , payload         ) => {
                  (ctx                                                      ).emit(event, payload);
                },
              }
            : {}),
          ...(intentsEnabled && intentFile !== undefined
            ? {
                onIntent: (event                                                                                       ) => {
                  intentSeqState.seq += 1;
                  intentBook.set(event.cmdId, intentSeqState.seq);
                  appendIntentRecord(intentFile , { type: 'intent', seq: intentSeqState.seq, at: new Date().toISOString(), sessionId: sessionId ?? '', ...event });
                },
                onIntentReceipt: (event                                                 ) => {
                  const intentSeq = intentBook.get(event.cmdId) ?? -1;
                  intentSeqState.seq += 1;
                  appendIntentRecord(intentFile , { type: 'receipt', seq: intentSeqState.seq, at: new Date().toISOString(), intentSeq, ok: event.ok, ...(event.detail === undefined ? {} : { detail: event.detail }) });
                },
                // v0.4.3（P0-6⑤）：前缀破坏收场时的最小对账——pending 意图整批标 unknown
                //（只解除恢复锁，不重放工具、不声称回滚；完整三态在 P0-8/0.5.1）。
                reconcilePendingIntents: (cause        ) => ({ acked: reconcilePendingIntents(intentFile , cause, intentSeqState) }),
              }
            : {}),
          // 0.6.0 正式版（changes 缺口）：变更回执持久化——私有目录 stateDir/changes/<session>/
          //（模型输入之外；模型不能经 tf-write 覆盖授权回滚的回执）。fail-open：落盘失败只告警。
          ...(config.changeReceipts === false
            ? {}
            : {
                onChangeReceipt: (entry             ) => {
                  try {
                    const dir = join(stateRoot, 'changes', safeFileName(sessionId ?? 'default'));
                    mkdirSync(dir, { recursive: true });
                    const file = join(dir, `${entry.id}.json`);
                    const tmp = `${file}.${process.pid}.tmp`;
                    writeFileSync(tmp, `${JSON.stringify(entry)}\n`, 'utf8');
                    renameSync(tmp, file);
                  } catch (error) {
                    warning('变更回执落盘失败（fail-open：回执在内存可用，重启后不可恢复）', error);
                  }
                },
              }),
          events: createSessionEventWriter(session, () => owner.driver?.modelSource()),
          onDispose: () => detachDriver(owner.driver),
          onWarning: warning,
        },
        cfg,
      );
      owner.driver = driver;
      activeDrivers.add(driver);
      currentDriver = driver;
      // 0.6.0 正式版：resume/新建时加载已持久化回执（workspace 身份 + 快照哈希校验在驱动器内）。
      if (config.changeReceipts !== false) {
        try {
          const dir = join(stateRoot, 'changes', safeFileName(sessionId ?? 'default'));
          const entries                = [];
          if (existsSync(dir)) {
            for (const name of readdirSync(dir)) {
              if (!name.endsWith('.json')) continue;
              try {
                const raw = JSON.parse(readFileSync(join(dir, name), 'utf8'))               ;
                if (raw !== null && typeof raw === 'object' && raw.version === 1 && typeof raw.id === 'string') entries.push(raw);
              } catch {
                warning(`变更回执文件不可解析（已跳过）：${join(dir, name)}`);
              }
            }
          }
          if (entries.length > 0) {
            const { rejected } = driver.loadChangeReceipts(entries);
            if (rejected > 0) warning(`变更回执加载：${rejected} 条因工作区身份/快照哈希不符被拒绝（不混用跨工作区回执）`);
          }
        } catch (error) {
          warning('变更回执加载失败（fail-open：本会话从空账本开始）', error);
        }
      }
      // K2：会话工作区回填（tf-code resolve 透传用；解析已在构造前完成）。
      driver.setSessionCwd(resolvedCwd);
      // 0.5.2（审计 M4）：子调用审计出口由 setAgent 时的 DISPATCH_TARGETS 登记接管——
      // 不再有"单槽 dispatchSink + 构造期缓冲"（那个缓冲从未存在）。
      // PTC 运行时描述符（language / programFormat / sandboxMode / 超时）进状态面与诊断。
      if (descriptor !== undefined) driver.setPtcDescriptor(descriptor);
      // 0.5.0（S5 / §2.4 接缝 5）：systemPrompt.context 快照贡献——代码通道的唯一注入通道
      //（不接管 loop 时无法在流内插消息），宿主 loop 把贡献渲染成 runtime-context 快照并
      // supersede 旧快照（U10 探针面；服务缺席 = 静默跳过，标准通道走回灌不受影响）。
      const systemPromptService = getService                                              (ctx, 'systemPrompt');
      if (systemPromptService !== undefined && typeof systemPromptService.context === 'function') {
        driver.setRuntimeContextPort((text        ) => {
          systemPromptService.context ({ name: 'streamAgent.state', text });
        });
      }
      // F6 resume 停机核对：创建/恢复会话时检查"有意图无回执"；存在即置位停机
      // （不发请求、零注入、不自动重放）。resumeIntentPolicy: 'ignore' 可跳过（回退点）。
      if (intentsEnabled && intentFile !== undefined && config.resumeIntentPolicy !== 'ignore') {
        try {
          const { records, badLines } = loadIntentRecords(intentFile);
          const pending = pendingIntents(records).filter((p) => p.state === 'pending');
          if (pending.length > 0) {
            const listing = pending.slice(0, 8).map((p) => `${p.intent.op} ${p.intent.path} (cmd=${p.intent.cmdId} fp=${p.intent.fingerprint})`).join('; ');
            driver.setResumeHalt(`${pending.length} 条写前意图无回执（${listing}${pending.length > 8 ? ' …' : ''}）${badLines > 0 ? `；另有 ${badLines} 行坏记录` : ''}`);
            warning(`[stream-loop] F6 resume 停机核对：会话 ${sessionId} 有 ${pending.length} 条写前意图无回执（写入可能已发生）——不自动重放，请人工核对（CLI: dsh-stream-agent intents）`);
          }
        } catch (error) {
          warning('F6 意图日志读取失败（fail-open：不做停机核对，继续会话）', error);
        }
      }
      return { driver };
    },
    onWarning: warning,
  });

  const agents = getService                                                                    (ctx, 'agents');
  if (agents === undefined || typeof agents.setFactory !== 'function') {
    throw new Error('[stream-loop] ctx.agents.setFactory 不可用：无法接管 agent 创建（需要 dsh-agent 服务在位）');
  }
  // 0.5.0（§6.2）：loop 接管与让位——setFactory 全局单槽，占用即抛错。
  //   takeoverOnConflict='degrade'（默认）：不接管，转 sidecar（控制栏状态与诊断可用，
  //   上下文治理全部关闭）；'refuse'：抛出错误明确冲突。两种处置都不静默（兼容矩阵：
  //   "宿主 + 另一 loop 插件 → 降级为 sidecar 并报冲突，无静默覆盖"）。
  const profileName = resolveProfileName(ctx);
  let detachFactory                          ;
  let degradedSidecar = false;
  try {
    detachFactory = agents.setFactory(factory);
  } catch (error) {
    if (config.takeoverOnConflict === 'refuse') {
      throw doubleLoopError(error, profileName);
    }
    // degrade：让位为 sidecar。owner = 占位者（控制栏显示"未接管：已被 <X> 接管"）。
    degradedSidecar = true;
    const owner = resolveFactoryOwner(error, profileName);
    markDegrade(owner);
    warning(
      `[stream-loop] loop 接管失败（takeoverOnConflict=degrade）：转 sidecar 模式——`
      + `控制栏状态与诊断可用，上下文治理（压缩/摘要/度量）全部关闭。占位者=${owner}。`
      + `原始错误：${detailString(error)}`,
      error,
    );
  }
  if (!degradedSidecar) {
    // 接管事实登记：控制栏据此写"接管生效"或"未接管"；owner = 本插件（0.5.0 增字段）
    markTakeover(`${control.channel}/${control.tier}`, 'stream-agent');
  }

  // 桌面控制页的宿主面：读状态 / 切通道 / 切档位 / 切预算 / 切语言（旧 setMode 保留为别名）。
  // UI 是独立子包（ui/），经同源 HTTP 路由调用本服务；服务不存在时 UI 降级为只读诊断。
  const controlStatus = ()                          => {
    const live = resolveEffective();
    const persisted = readPersistedControl(config.stateDir);
    const resolved = mergeLimits(THINKFLOW_ALIGNED_LIMITS, live.limits, live.limitsByTier[live.tier], live.limitsByChannel[live.channel]);
    const inactive = {
      ...resolved,
      maxSteps: config.maxSteps ?? resolved.maxSteps ?? 0,
      maxInputTokens: config.maxInputTokens ?? resolved.maxInputTokens ?? 1_000_000,
      stallReentries: config.stallReentries ?? config.maxReentries ?? resolved.stallReentries ?? resolved.maxReentries ?? 0,
    };
    const runtime = currentDriver?.runtimeStatus();
    const automatic = control.channelSource === 'default' && control.tierSource === 'default';
    return {
      version: VERSION,
      takeover: !degradedSidecar,
      takeoverOwner: takeover().owner,
      degradedSidecar,
      channel: control.channel,
      channelSource: control.channelSource,
      channelLocked: control.channelSource === 'config' || control.channelSource === 'env',
      mode: automatic ? runtime?.mode ?? null : control.mode ?? null,
      modes: publicModeCatalog(),
      tier: automatic ? runtime?.tier ?? control.tier : control.tier,
      tierSource: control.tierSource,
      tierLocked: control.tierSource === 'config' || control.tierSource === 'env',
      aliased: control.aliased,
      legacyMode: control.legacyMode,
      lang: control.lang,
      langSource: control.langSource,
      langLocked: control.langSource === 'config' || control.langSource === 'env',
      codeSource: codeSourceProbe(),
      takeoverPriority: config.takeoverPriority ?? 100,
      effective: {
        selfReadFeedback: live.selfReadFeedback,
        enableCode: live.enableCode === undefined ? false : live.enableCode,
        persistFallback: live.persistFallback,
        maxParallelToolCalls: live.maxParallelToolCalls,
        maxReentries: live.maxReentries,
        budgetTokens: live.budgetTokens ?? null,
        toolSurface: live.toolSurface,
        ...(runtime?.effective
          ?? { ...inactive, surfacePolicy: live.surfacePolicy }),
      },
      // 0.6.0（§0 A1/A2/A3）：行为开关与其来源——控制页与 CLI 同源，来源必须可诊断。
      contextFold: control.contextRaw !== true && control.contextFold !== false,
      contextFoldSource: control.contextFoldSource,
      // 0.6.0 正式版：原样档（0.6.1：行为预设字段已移除——limits 一律用户自定义）。
      contextRaw: control.contextRaw === true,
      contextRawSource: control.contextRawSource,
      switchSummary: switchSummaryLine(control, control.lang, (() => {
        // 生效阈值以驱动器实际参数为准（装配 config 设了阈值时，只读 control.json 会误报"未触发"）。
        const p = currentDriver?.effectiveParams();
        return p === undefined
          ? inactive
          : {
              maxInputTokens: p.maxInputTokens,
              effectElisionKeepRecent: p.effectElisionKeepRecent,
              segmentMaxChars: p.segmentMaxChars,
            };
      })()),
      // 0.5.0：运行时状态（本任务 N / 换基 / 重复取回 / 摘要段；控制栏底部状态行同源）
      runtime: runtime ?? null,
      // v0.6.6：控制栏 ControlStats 同源投影（水位/窗口/压缩账/重读率）。
      stats: (() => {
        const r = runtime;
        if (r === undefined) return null;
        return {
          requests: r.requests,
          rebases: r.rebases,
          redundantPeeks: r.redundantPeeks,
          summaries: r.summaries,
          contextWater: r.governance.water,
          window: {
            maxInput: r.governance.window.maxInput,
            highWaterTokens: r.governance.window.highWaterTokens,
            source: r.governance.window.source,
          },
          compactionLedger: r.governance.ledger,
          reread: r.governance.reread,
        };
      })(),
      // 0.5.3：控制页表单只编辑**用户落盘层**（不回显 env/config 合并值——
      // 否则 Apply 会把一次性 env / 装配 config 物化进 control.json）。
      limits: persisted.limits ?? {},
      limitsSource: control.limitsSource,
      // 0.6.0（面板显式化）：目录带 default（未设时实际默认）与 effective（运行时生效值）。
      // 生效值必须来自驱动器的 effectiveParams（含 config.maxSteps/peekAnchorEvery 0→200 等
      // 运行期兜底），不能直接拿 limitsSnapshot（那只是合并层，漏掉兜底与装配显式值）。
      limitCatalog: (() => {
        const driver = currentDriver;
        const base = driver?.limitsSnapshot() ?? inactive;
        const p = driver?.effectiveParams();
        const effective = p === undefined
          ? base
          : {
              ...base,
              maxSteps: p.maxSteps,
              maxInputTokens: p.maxInputTokens,
              peekBudgetChars: p.peekBudgetChars,
              peekAnchorEvery: p.peekAnchorEvery,
              keepRecent: p.keepRecent,
              maxSummaryChars: p.maxSummaryChars,
              segmentMaxChars: p.segmentMaxChars,
              effectElisionKeepRecent: p.effectElisionKeepRecent,
              maxParallelToolCalls: p.maxParallelToolCalls,
              maxReadChars: p.maxReadChars,
              toolResultChars: p.toolResultChars,
              readFeedbackLimit: p.readFeedbackLimit,
              codeValueInjectLimit: p.codeValueInjectLimit,
              nativeResultLimit: p.nativeResultLimit,
              readFeedbackBudgetPerRequest: p.readFeedbackBudgetPerRequest,
              stallReentries: p.stallReentries,
            };
        return publicLimitCatalog(persisted.limits ?? {}, {
          defaults: THINKFLOW_ALIGNED_LIMITS,
          effective,
        });
      })(),
      // v0.4.2：运行时缓存口径（控制页"缓存命中"行；当前会话无活动驱动器时为 null，
      // 客户端隐藏该行——离线/mock 适配器没有缓存数据，不渲染成 0%）。
      cache: currentDriver?.cacheStats() ?? null,
      channels: publicChannelCatalog(),
      tiers: publicTierCatalog(),
      legacyModes: publicLegacyModeCatalog(),
      updatedAt: persisted.updatedAt ?? null,
      stateFile: control.file,
    };
  };
  /** 落盘当前控制状态（通道/档位/语言/上限一起写；任何单字段写入都不得丢其余字段）。 */
  const persistControlState = ()         => writePersistedControl(
    {
      channel: control.channel,
      tier: control.tier,
      lang: control.lang,
      mode: control.mode,
      // 只写落盘用户层（control.limits 含 env/config 合并值，写回会把它物化进文件）。
      ...(() => {
        const fileLimits = readPersistedControl(config.stateDir).limits ?? {};
        return Object.keys(fileLimits).length === 0 ? {} : { limits: fileLimits };
      })(),
      // 0.6.0：两个开关也必须随每次写盘带上——`writePersistedControl` 对缺字段按默认
      // （true）落盘，漏带 = 关掉开关后改一次通道就被重置回开（审查实测：磁盘被写回 true）。
      contextFold: control.contextRaw !== true && control.contextFold !== false,
      // 0.6.0 正式版：原样档同样不得在单字段写入时丢失。
      contextRaw: control.contextRaw === true,
    },
    config.stateDir,
  );
  const applyChannel = (next        )                                                                       => {
    if (!isChannelId(next)) return { ok: false, code: 'invalid-channel' };
    if (control.channelSource === 'config' || control.channelSource === 'env') return { ok: false, code: 'locked' };
    // 0.6.1 审计 P3：先让驱动器裁决，失败时不得先改内存/落盘（否则 UI 报错但状态已生效）。
    const driverResult = currentDriver?.setChannel(next) ?? { ok: true };
    if (!driverResult.ok) return { ok: false, code: driverResult.code, detail: driverResult.detail, persisted: false };
    control.channel = next;
    delete control.mode;
    control.channelSource = 'runtime';
    // 会话内切换走驱动器（任务边界生效 + 计划性换基记账）；落盘供新会话继承
    let persisted = true;
    try {
      // 0.5.3 修复：落盘必须带上 limits——否则改一次通道就把用户自定义上限整个抹掉。
      persistControlState();
      control.channelSource = 'file';
    } catch (error) {
      persisted = false;
      control.channelSource = 'runtime';
      warning(`控制栏通道已在本进程生效，但落盘失败（重启后会回到旧值）：${control.file}`, error);
    }
    if (!degradedSidecar) markTakeover(`${control.channel}/${control.tier}`, 'stream-agent');
    return { ok: true, persisted };
  };
  const applyTier = (next        )                                                      => {
    if (!isTierId(next)) return { ok: false, code: 'invalid-tier' };
    if (control.tierSource === 'config' || control.tierSource === 'env') return { ok: false, code: 'locked' };
    const driverResult = currentDriver?.setTier(next) ?? { ok: true };
    if (!driverResult.ok) return { ok: false, code: driverResult.code, persisted: false };
    control.tier = next;
    delete control.mode;
    control.tierSource = 'runtime';
    let persisted = true;
    try {
      persistControlState();
      control.tierSource = 'file';
    } catch (error) {
      persisted = false;
      control.tierSource = 'runtime';
      warning(`控制栏档位已在本进程生效，但落盘失败（重启后会回到旧值）：${control.file}`, error);
    }
    if (!degradedSidecar) markTakeover(`${control.channel}/${control.tier}`, 'stream-agent');
    return { ok: true, persisted };
  };
  /**
   * 0.5.3：控制面板自定义上限（终端交互栏 / 桌面页 / CLI 共用同一落点）。
   * 语义与 `dsh-stream-agent limits --set` 一致：增量合并、0 = 不限制、非法键丢弃并告警。
   * 变更立即对当前会话生效（数值不进请求字节，不换基），同时落盘供新会话继承。
   */
  const applyLimits = (patch         , options                        = {}    
                                                                                                              
  ) => {
    const sanitized = sanitizeLimitPatch(patch, 'control-panel:limits');
    const driverResult = currentDriver?.setLimits(sanitized.values, { replace: options.replace === true })
      ?? { ok: true, accepted: sanitized.values, ignored: []             };
    // 只合并**落盘用户层**：control.limits 是 env/config 合并后的视图，拿它做基底会把
    // 一次性环境变量/装配 config 物化进 control.json（审查实测），并让 --replace 丢 env。
    const fileLimits = readPersistedControl(config.stateDir).limits ?? {};
    const base = options.replace === true ? {} : fileLimits;
    const merged = mergeLimits(base, sanitized.values);
    let persisted = true;
    try {
      writePersistedControl({
        channel: control.channel,
        tier: control.tier,
        lang: control.lang,
        mode: control.mode,
        limits: merged,
        contextFold: control.contextRaw !== true && control.contextFold !== false,
        contextRaw: control.contextRaw === true,
      }, config.stateDir);
      // 0.6.0 审查 P2：control.limits 是 env/config/file 的合并视图（新会话 resolve 输入）。
      // 只写文件层后必须重新解析，否则 env/config 层在本进程的新会话里被“清掉”（重启才恢复）。
      const refreshed = resolveControlState({
        channel: control.channel,
        tier: control.tier,
        lang: control.lang,
        ...(config.limits === undefined ? {} : { limits: config.limits }),
        ...(config.contextFold === undefined ? {} : { contextFold: config.contextFold }),
        ...(config.contextRaw === undefined ? {} : { contextRaw: config.contextRaw }),
      }, config.stateDir);
      control.limits = refreshed.limits;
      control.limitsSource = refreshed.limitsSource;
    } catch (error) {
      persisted = false;
      control.limits = mergeLimits(control.limits, sanitized.values); // 内存视图仍生效
      warning(`控制栏上限已在本进程生效，但落盘失败（重启后会回到旧值）：${control.file}`, error);
    }
    const ignored = [...sanitized.warnings, ...driverResult.ignored];
    return {
      ok: ignored.length === 0,
      accepted: mergeLimits(driverResult.accepted, merged),
      ignored,
      persisted,
      ...(ignored.length === 0 ? {} : { code: 'invalid-limit', detail: ignored.join('; ') }),
    };
  };
  const applyBudget = (budget                                                )                                                  => {
    return currentDriver?.setBudget(budget)
      ?? { ok: false, code: 'no-driver', detail: '当前没有活动会话驱动器' };
  };
  const applyMode = (next        )                                                                                          => {
    // 0.6.4：a/b/c 三模式（优先于旧别名）
    const agentMode = normalizeAgentMode(next);
    if (agentMode !== undefined) {
      if (control.channelSource === 'config' || control.channelSource === 'env'
        || control.tierSource === 'config' || control.tierSource === 'env') {
        return { ok: false, code: 'locked' };
      }
      const spec = getAgentMode(agentMode) ;
      // A mode changes prompt, schema, review policy and context together.
      // Existing sessions keep their selection. The next factory call applies all fields.
      if (spec.channel === 'code' && codeSourceProbe() === null && !config.codeChannelSource) {
        return { ok: false, code: 'code-unavailable', detail: '未检测到 PTC 预设或 ptcRuntime' };
      }
      control.channel = spec.channel;
      control.tier = spec.tier;
      control.mode = agentMode;
      control.channelSource = control.tierSource = 'runtime';
      if (!degradedSidecar) markTakeover(`${control.channel}/${control.tier}`, 'stream-agent');
      try {
        persistControlState();
        control.channelSource = control.tierSource = 'file';
      } catch (error) {
        warning(`控制栏模式已在本进程生效，但落盘失败（重启后会回到旧值）：${control.file}`, error);
        return { ok: true, persisted: false };
      }
      return { ok: true, persisted: true };
    }
    // 0.5.x 别名（0.6.0 移除）：旧模式值 → (channel, tier) 两路应用 + warn。
    if (!isLegacyModeId(next)) return { ok: false, code: 'invalid-mode' };
    if (control.channelSource === 'config' || control.channelSource === 'env'
      || control.tierSource === 'config' || control.tierSource === 'env') {
      return { ok: false, code: 'locked' };
    }
    const mapped = resolveLegacyMode(next);
    warning(`[stream-loop] setMode("${next}") 是旧模式值，已按别名映射为 channel=${mapped.channel}/tier=${mapped.tier}`);
    const channelResult = applyChannel(mapped.channel);
    if (!channelResult.ok) return { ...channelResult, aliased: true };
    const tierResult = applyTier(mapped.tier);
    return { ok: tierResult.ok, ...(tierResult.ok ? {} : { code: tierResult.code }), persisted: channelResult.persisted && tierResult.persisted, aliased: true };
  };
  const applyLang = (next        )                                                      => {
    if (!isLang(next)) return { ok: false, code: 'invalid-lang' };
    if (control.langSource === 'config' || control.langSource === 'env') return { ok: false, code: 'locked' };
    control.lang = next;
    try {
      persistControlState();
      control.langSource = 'file';
      return { ok: true, persisted: true };
    } catch (error) {
      control.langSource = 'runtime';
      warning(`控制栏语言已在本进程生效，但落盘失败（重启后会回到旧值）：${control.file}`, error);
      return { ok: true, persisted: false };
    }
  };
  /**
   * 0.6.0 正式版：行为开关落点（桌面页 / CLI 共用）。与终端 f/x 同一语义：
   * 写 control.json + 更新进程内控制状态；驱动器参数在**下一次创建 agent** 时生效
   *（开关进稳定前缀/观测管线，会话内不突变——与 0.6.0-beta 的 fold/final 同口径）。
   * 手工修改清除预设标记。
   */
  const applySwitches = (patch                                                     
                                                                     
  ) => {
    const entries                                                               = [];
    for (const key of ['contextFold', 'contextRaw']         ) {
      const raw = patch[key];
      if (raw === undefined) continue;
      const parsed = typeof raw === 'boolean' ? raw : parseSwitchValue(raw);
      if (parsed === undefined) return { ok: false, code: 'invalid-switch', detail: `${key} 不是 on/off` };
      const source = key === 'contextFold' ? control.contextFoldSource : control.contextRawSource;
      if (source === 'config' || source === 'env') return { ok: false, code: 'locked', detail: `${key} 由装配配置或环境变量锁定` };
      entries.push({ key, value: parsed });
    }
    if (entries.length === 0) return { ok: false, code: 'empty', detail: '没有要修改的开关' };
    for (const { key, value } of entries) {
      if (key === 'contextFold') { control.contextFold = value; control.contextFoldSource = 'runtime'; }
      else { control.contextRaw = value; control.contextRawSource = 'runtime'; }
    }
    // 0.6.0 审查 P2：原样档与折叠互斥（驱动器内 contextFold = !contextRaw && ...）。
    // 只写 raw=true 而不关 fold，会让 status 同时显示两者为开，并把矛盾值落盘。
    if (control.contextRaw === true) { control.contextFold = false; control.contextFoldSource = 'runtime'; }
    else if (control.contextFold === true) { control.contextRaw = false; control.contextRawSource = 'runtime'; }
    try {
      persistControlState();
      for (const { key } of entries) {
        if (key === 'contextFold') control.contextFoldSource = 'file';
        else control.contextRawSource = 'file';
      }
      return { ok: true, persisted: true };
    } catch (error) {
      warning(`控制栏开关已在本进程生效，但落盘失败（重启后会回到旧值）：${control.file}`, error);
      return { ok: true, persisted: false };
    }
  };
  // 老式测试桩可能没有 provide（只挂服务不建容器）；真实 Cordis 一定有。
  // 注册失败也不能影响 loop 本体：桌面控制页只是可选面，降级为只读即可。
  if (typeof ctx.provide === 'function') {
    try {
      ctx.provide('streamAgentRuntime', {
        status: controlStatus,
        // 0.5.0：三个新方法（§4.6 会话级落点）；setMode 保留为别名（0.6.0 移除）
        setChannel: applyChannel,
        setTier: applyTier,
        setBudget: applyBudget,
        setMode: applyMode,
        setLang: applyLang,
        // 0.5.3：控制面板自定义上限（0.6.1 起默认面 = thinkflow 对齐层；0 = 不限制；增量合并）
        setLimits: applyLimits,
        // 0.6.0 正式版：行为开关（桌面页与终端/CLI 同源；applyPreset 已随预设系统移除）
        setSwitches: applySwitches,
      });
    } catch (error) {
      warning('streamAgentRuntime 服务注册失败：桌面控制页降级为只读（loop 本体不受影响）', error);
    }
  }

  if (config.announceTakeover === true) {
    const codeState = degradedSidecar
      ? 'loop=sidecar(degraded)'
      : `channel=${control.channel} source=${codeSourceProbe() ?? '-'} tier=${control.tier}`;
    console.error(`[stream-loop] ${degradedSidecar ? 'TAKEOVER-DEGRADED: sidecar mode（另一 loop 插件已接管）' : 'TAKEOVER-ACTIVE: agent factory registered via setFactory (built-in agent-loop must be disabled by profile patch)'} · ${codeState} · executor=${!hasBridge ? 'native' : 'bridge-available'} · priority=${config.takeoverPriority ?? 100} · profile=${profileName}`);
  }

  // 会话投影注册（桌面端硬依赖，内建 agent-loop 在 Service.init 注册——dsh-agent-loop rc.3:50110）：
  // 客户端模型选择器的 projected 数据面 = 服务端 modelSelection 投影；缺失时
  // dsh-client-ui-model-selection 的 syncInputs 永远停在 status:"loading"（"正在加载模型…"），
  // 会话列表/写作工具等也读该投影族。经宿主 loader 取同源 @deepseek-ai/dsh-agent 的导出注册。
  // fail-open（红线 5）：服务/模块/定义任一不可达 → 告警不静默，headless 行为不变。
  const sessionProjections = getService                                                      (ctx, 'sessionProjections');
  if (sessionProjections === undefined || typeof sessionProjections.register !== 'function') {
    warning('ctx.sessionProjections.register 不可达：跳过 modelSelection 投影注册（headless 不受影响；桌面端客户端模型选择器会停在加载态）');
  } else {
    acquireHostModule(ctx, '@deepseek-ai/dsh-agent')
      .then((mod) => {
        const definition = (mod                                                                )?.modelSelectionProjectionDefinition;
        if (definition === undefined) {
          warning('@deepseek-ai/dsh-agent.modelSelectionProjectionDefinition 不可达：跳过注册（同上，客户端模型选择器会停在加载态）');
          return;
        }
        return Promise.resolve(sessionProjections.register (definition)).then(() => {
          debugTrace('projection.modelSelection.registered');
        });
      })
      .catch((error) => {
        warning('modelSelection 投影注册失败（fail-open 继续）', error);
      });
  }

  const dispose = ()       => {
    try {
      detachFactory?.();
      clearTakeover();
    } catch (error) {
      warning('[stream-loop] factory 卸载失败', error);
    }
  };
  ctx.effect?.(() => dispose, 'streamAgent.setFactory()');
  // Cordis 函数式插件契约：返回值必须可调用（cordis-compat.ts 缺陷 2）
  return asPluginEffect({ factory, dispose });
}

/** S3：解析当前 profile 名（宿主 profileContext.dir 的 basename；测试桩/缺失时回退 env 与 unknown）。 */
function resolveProfileName(ctx         )         {
  const dir = (ctx                                       ).get?.('profileContext')                                 ;
  const raw = typeof (dir                                 )?.dir === 'string' ? (dir                   ).dir : undefined;
  if (raw !== undefined && raw !== '') {
    const parts = raw.replace(/\\/g, '/').split('/').filter((p) => p !== '');
    const last = parts[parts.length - 1];
    if (last !== undefined && last !== '') return last;
  }
  const env = typeof process !== 'undefined' ? process.env['DSH_PROFILE'] : undefined;
  return env !== undefined && env !== '' ? env : 'unknown';
}

/** S3：把宿主的 setFactory 冲突裸错转换为 E_DOUBLE_LOOP 具名失败（fail-fast，不重试不静默）。 */
function doubleLoopError(original         , profile        )        {
  const detail = original instanceof Error ? original.message : String(original);
  const error = new Error(
    `[E_DOUBLE_LOOP] 双 loop 冲突，接管失败：profile=${profile} 已注册了另一个 agent factory`
    + `（来源通常为内建 @deepseek-ai/dsh-agent-loop 或另一个 stream 实例）；entry=stream-agent。`
    + ` 原始错误：${detail}`
    + ` 处置建议：不要把本插件装进已有内建 loop 的 profile（web/desktop 等）；`
    + `在专用 profile（如 profiles/stream 模板）中安装，或确认该 profile 的 bundle/patch 已停用`
    + ` @deepseek-ai/dsh-agent-loop（"- id: agent-loop" + "disabled: true"）。`,
  );
  error.name = 'E_DOUBLE_LOOP';
  return error;
}

/**
 * 0.5.0（§6.2）：从 setFactory 冲突里解析占位者（控制栏"未接管：已被 <X> 接管"）。
 * 宿主裸错通常不含占位者名字——按可读性降级：错误消息内提到的已知 loop 名 → 该名；
 * 否则 profile 名；再否则 unknown。
 */
function resolveFactoryOwner(error         , profile        )         {
  const text = detailString(error);
  for (const candidate of ['dsh-agent-loop', 'agent-loop', 'dsh-stream-agent', 'stream-agent']         ) {
    if (text.toLowerCase().includes(candidate)) return candidate;
  }
  return profile !== '' && profile !== 'unknown' ? `profile:${profile}` : 'unknown';
}
