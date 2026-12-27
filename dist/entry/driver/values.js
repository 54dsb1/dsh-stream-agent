                                                                        
import { normalizeCompactionWatermarks,                           } from '../../kernel/governor.js';
import { limitOf,                  } from '../../kernel/limits.js';
import {
  DEFAULT_BUDGET_TOKENS_OBSERVE,
  DEFAULT_CHANNEL,
  DEFAULT_TIER,
  getAgentMode,
  getTier,
  normalizeAgentMode,
                 
                 
              
} from '../../kernel/modes.js';
                                                                           
                                                                         
                                                                               
                                                                       
                                                                                      
                                                              
                                                                   
                                                                       
                                                                            
import { resolveDriverFeatures } from '../driver-options.js';
import { DEFAULT_PEEK_ANCHOR_EVERY } from './policy.js';
import { DEFAULT_CODE_QUOTA,                                      } from '../ptc-bridge.js';
                                                                 
import { DEFAULT_TOOL_MAPPING,                  } from '../tool-mapping.js';
import { normalizeResultProjection } from '../tool-results.js';
                                                        
                                                          

                                                                                   

// Configuration precedence is resolved once here for both construction and live updates.
                               
                   
                
                           
                      
                               
                         
                   
                         
                                               
                                   
                     
                          
                          
                          
                         
                                  
                       
                             
                       
                      
                                    
                      
                         
                              
                              
                                
                              
                                                  
                                          
                                          
                                        
                                      
                                        
                                 
                                       
                                                                                                          
                     
                       
                          
                              
                                  
                                           
                            
                            
                               
                               
                     
               
                   
                              
                                       
                              
                                    
                            
                                       
                       
                         
                                 
                               
                            
                                    
                      
                  
                                                                        
                                  
                     
                                           
                          
                           
                       
                       
                                  
                                              
                           
                                                                                                      
                                                        
                       
 

export function withModeDefaults(config                    )                     {
  const modeSpec = getAgentMode(config.mode);
  if (modeSpec !== undefined) {
    config = {
      ...config,
      channel: modeSpec.channel,
      tier: modeSpec.tier,
      review: modeSpec.review,
      protocolLevel: modeSpec.protocolLevel,
      enablePlan: config.enablePlan ?? modeSpec.enablePlan,
    };
  }
  return config;
}

export function resolveInitialChannel(config                    , ports                                ) {
  let channelFallback                    ;
  let requestedChannel            = config.channel ?? DEFAULT_CHANNEL;
  let codeSource                                          ;
  if (requestedChannel === 'code') {
    if (config.codeChannelSource === 'preset' || config.codeChannelSource === 'bridge') {
      codeSource = config.codeChannelSource;
    } else if (config.codeSource !== undefined) {
      codeSource = config.codeSource;
    } else {
      const live = config.codeSourceProbe?.() ?? null;
      if (live !== null) {
        codeSource = live;
        (ports.onWarning ?? (() => {}))(
          `[stream-loop] 代码通道来源惰性探针命中 = ${live}（装载期探测为空——PTC 预设/ptcRuntime 后到，0.6.1）`,
        );
      } else {
        codeSource = 'none';
      }
    }
    if (codeSource === 'none') {
      // §5.2 第三分支：拒绝进入代码通道，回退标准通道（warn + 台账 + 控制栏状态，
      // 绝不静默降级）。控制状态由 takeover/控制页读取 runtimeChannel 看到回退事实。
      const reason = 'PTC兼容模式不可用：未检测到 PTC 预设或 ptcRuntime（来源判定 none）——回退标准通道';
      (ports.onWarning ?? (() => {}))(`[stream-loop] ${reason}`);
      channelFallback = reason;
      requestedChannel = DEFAULT_CHANNEL;
      codeSource = undefined;
    }
  }
  const availableCodeSource =
    config.codeChannelSource === 'preset' || config.codeChannelSource === 'bridge'
      ? config.codeChannelSource
      : config.codeSource === 'preset' || config.codeSource === 'bridge'
        ? config.codeSource
        : codeSource === 'preset' || codeSource === 'bridge'
          ? codeSource
          : null;
  return { channel: requestedChannel, codeSource, channelFallback, availableCodeSource };
}

export function resolveCompaction(
  config                    ,
  activeLimits             ,
  ports                                ,
)                       {
  const compactionHighPercent =
    activeLimits.compactionHighPercent !== undefined ? limitOf(activeLimits, 'compactionHighPercent') : undefined;
  const compactionLowPercent =
    activeLimits.compactionLowPercent !== undefined ? limitOf(activeLimits, 'compactionLowPercent') : undefined;
  const compactionHigh =
    config.compactionHighWater ?? (compactionHighPercent === undefined ? undefined : compactionHighPercent / 100);
  const compactionLow =
    config.compactionLowWater ?? (compactionLowPercent === undefined ? undefined : compactionLowPercent / 100);
  const compactionInput =
    compactionHigh !== undefined || compactionLow !== undefined || config.compactionMode !== undefined
      ? {
          ...(config.compaction ?? {}),
          ...(config.compactionMode === undefined ? {} : { mode: config.compactionMode }),
          ...(compactionHigh === undefined ? {} : { highWater: compactionHigh }),
          ...(compactionLow === undefined ? {} : { lowWater: compactionLow }),
        }
      : (config.compaction ?? getAgentMode(config.mode)?.compaction);
  const compactionOptions = normalizeCompactionWatermarks(compactionInput);
  for (const message of compactionOptions.warnings) ports.onWarning?.(`[stream-loop] ${message}`);
  return compactionOptions.options;
}

// Only limits can change while a task is active. Derive a complete replacement
// so removing a key also removes the old effective value.
export function resolveLimitValues(config                    , values             ) {
  const contextRaw = config.contextRaw === true;
  const contextFold = !contextRaw && config.contextFold !== false;
  const pick = (explicit                    , key                               )         =>
    explicit ?? (values[key] !== undefined ? limitOf(values, key) : 0);
  const inputLimit = pick(config.maxInputTokens, 'maxInputTokens');
  return {
    limits: values,
    stallReentries: config.stallReentries ?? config.maxReentries ?? values.stallReentries ?? values.maxReentries ?? 0,
    maxSteps: config.maxSteps ?? config.maxRequests ?? limitOf(values, 'maxSteps'),
    maxInputTokens: inputLimit,
    keepRecent: pick(config.keepRecent, 'keepRecent'),
    maxSummaryChars: pick(config.maxSummaryChars, 'maxSummaryChars'),
    peekBudgetChars: pick(config.peekBudgetChars, 'peekBudgetChars'),
    peekAnchorEvery: pick(config.peekAnchorEvery, 'peekAnchorEvery') || DEFAULT_PEEK_ANCHOR_EVERY,
    maxParallelToolCalls: pick(config.maxParallelToolCalls, 'maxParallelToolCalls') || 3,
    effectElisionKeepRecent: contextFold ? pick(config.effectElisionKeepRecent, 'effectElisionKeepRecent') : 0,
    maxReadChars: contextRaw ? 0 : pick(config.maxReadChars, 'maxReadChars'),
    toolResultChars: contextRaw ? 0 : pick(config.toolResultChars, 'toolResultChars'),
    segmentMaxChars: contextFold ? pick(config.segmentMaxChars, 'segmentMaxChars') : 0,
    maxRebasesPerTurn:
      config.maxRebasesPerTurn ?? (values.maxRebasesPerTurn !== undefined ? limitOf(values, 'maxRebasesPerTurn') : -1),
    maxRebasesPerSession:
      config.maxRebasesPerSession ??
      (values.maxRebasesPerSession !== undefined ? limitOf(values, 'maxRebasesPerSession') : -1),
    observeBudgetTokens:
      config.observeBudgetTokens ??
      config.budgetTokens ??
      (values.observeBudgetTokens !== undefined
        ? limitOf(values, 'observeBudgetTokens')
        : DEFAULT_BUDGET_TOKENS_OBSERVE),
    readFeedbackBudgetPerRequest:
      config.readFeedbackBudgetPerRequest ?? limitOf(values, 'readFeedbackBudgetPerRequest'),
    readFeedbackLimit: contextRaw ? 0 : (config.readFeedbackLimit ?? limitOf(values, 'readFeedbackLimit')),
    codeValueInjectLimit: contextRaw ? 0 : pick(config.codeValueInjectLimit, 'codeValueInjectLimit'),
    nativeResultLimit: contextRaw ? 0 : pick(config.nativeResultLimit, 'nativeResultLimit'),
    codeQuota: {
      ...DEFAULT_CODE_QUOTA,
      ...(config.codeQuota ?? {}),
      maxSubcalls: config.codeQuota?.maxSubcalls ?? limitOf(values, 'codeMaxSubcalls'),
      maxOutputBytes: config.codeQuota?.maxOutputBytes ?? limitOf(values, 'codeMaxOutputBytes'),
      maxWallMs: config.codeQuota?.maxWallMs ?? limitOf(values, 'codeMaxWallMs'),
    },
  };
}

export function initialDriverValues(
  config                    ,
  ports             ,
  activeLimits             ,
  requestedChannel           ,
  codeSource                    ,
)               {
  const modeSpec = getAgentMode(config.mode);
  const agentMode = normalizeAgentMode(config.mode);
  const tv = getTier(config.tier ?? DEFAULT_TIER).values;
  const codeChannel = requestedChannel === 'code';
  const contextRaw = config.contextRaw === true;
  const contextFold = !contextRaw && config.contextFold !== false;
  return {
    provider: config.provider,
    model: config.model,
    reasoningEffort: config.reasoningEffort,
    ...resolveLimitValues(config, activeLimits),
    compactAggressiveness: config.compactAggressiveness ?? tv.compactAggressiveness,
    compaction: resolveCompaction(config, activeLimits, ports),
    effectElision: !contextRaw && config.effectElision !== false,
    stateDigest: config.stateDigest !== false,
    surfaceCompaction: contextFold && config.surfaceCompaction !== false,
    contextFold,
    contextRaw,
    autoContinueOnPrefixFail: config.autoContinueOnPrefixFail !== false,
    spanLedger: !contextRaw && config.spanLedger !== false,
    toolFlow: config.toolFlow === 'barrier-all' ? 'barrier-all' : 'auto',
    ...resolveDriverFeatures(config, ports.onWarning),
    peekIndex: config.peekIndex !== false,
    observationMaxChars: config.observationMaxChars ?? 0,
    prefixPolicy: config.prefixPolicy ?? 'auto',
    reasoningStrategy: config.reasoningStrategy === 'drop-stale' ? 'drop-stale' : 'provider-required',
    thinkingMode:
      typeof config.thinkingMode === 'string' && config.thinkingMode.trim() !== ''
        ? config.thinkingMode.trim()
        : 'disabled',
    rebaseBudgetRatio: config.rebaseBudgetRatio ?? 1.5,
    surfacePolicy: config.surfacePolicy ?? 'reserved-only',
    channel: requestedChannel,
    tier: config.tier ?? DEFAULT_TIER,
    mode: agentMode,
    streamIdleTimeoutMs: config.streamIdleTimeoutMs ?? 60_000,
    streamFirstTokenTimeoutMs:
      config.streamFirstTokenTimeoutMs ??
      ((config.streamIdleTimeoutMs ?? 60_000) <= 0 ? 0 : Math.max(120_000, config.streamIdleTimeoutMs ?? 0)),
    selfReadFeedback: config.selfReadFeedback ?? 'full',
    codeEnabled:
      ((codeChannel && codeSource === 'bridge') || config.enableCode === true) && ports.executeCode !== undefined,
    codeTimeoutMs: config.codeTimeoutMs,
    nativeToolSchemasEnabled: config.nativeToolSchemas !== undefined,
    enablePlan: config.enablePlan ?? true,
    review: config.review !== false,
    shellTool: config.shellTool ?? 'auto',
    shellSandbox: process.env.DSH_SANDBOX === 'off' || config.shellSandbox === 'off' ? 'off' : 'inherit',
    toolsHint: config.toolsHint === true || (config.toolsHint !== false && modeSpec !== undefined),
    resultProjection: normalizeResultProjection(contextRaw ? false : config.resultProjection, true),
    toolMapping: config.toolMapping ?? DEFAULT_TOOL_MAPPING,
    nativeTools: config.nativeTools === true,
    callCommand: config.callCommand !== false && ports.toolsService !== undefined,
    assemblyPolicy: config.assemblyPolicy === 'plan' ? 'plan' : 'host',
    ...(config.assemblyFaultInject === undefined ? {} : { assemblyFaultInject: config.assemblyFaultInject }),
    strictAdmission: config.strictAdmission === true,
    ...(config.faultPrefixDrift === undefined ? {} : { faultPrefixDrift: config.faultPrefixDrift }),
  };
}

                                                                   
