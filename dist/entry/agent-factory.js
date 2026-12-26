// Create and resume agents with host-provided session services.
import { getService } from './cordis-compat.js';
import { detailString, safeHasEmit } from './host-capabilities.js';
import { loadLedgerRecords,                          withEventCapture } from './json-persistence.js';
import { debugTrace } from './session-events.js';
                                                                    
import { StreamLoopAgent } from './stream-agent.js';

// ---------------------------------------------------------------------------
// ④ createStreamAgentFactory —— AgentFactory（dsh-agent/lib/types/index.d.ts:155-190）
// ---------------------------------------------------------------------------
                                      
                                                                          
                                                  
                                                   
                                       
                                    
 

/**
 * 0.3.0 宿主 SessionData 面（@deepseek-ai/dsh-session-data 的 duck-type 子集）。
 * 会话日志与写句柄由 SessionData 持有；Session 由 sessions.prepare(data, {mode}) 构造。
 */
                                  
                            
                        
                                        
                                                                                 
                                            
                          
                          
 

/** 0.3.0 ctx.sessionData 服务面（PersistedSessionDataService / MemorySessionDataService）。 */
                                         
                                                 
                              
                                 
                           
                         
                               
                                                                                                
 

/**
 * sessions.prepare() 返回原始 Session（rc.3 实测：内建 loop 用 SessionPreparation.create
 * 包一层才得到 {session, [dispose]}，dsh-session/lib/index.js:949-973）。这里归一化两种形态。
 */
function normalizePreparation(raw         )                                                      {
  if (raw !== null && typeof raw === 'object' && 'session' in (raw                           )) {
    return raw                                                       ;
  }
  return { session: raw };
}

                                     
                                                     
                                                                                 
 

                                   
                    
                 
                           
                     
 

                      
                                                                                         
                      
 

/**
 * 会话持久化面（宿主 sessionPersistence 与本地 JSONL 降级实现的结构公共面）。
 * 形状逐字段对应 initialize 内的 duck-type 用法（create/open/append/read/header）。
 */
                                         
                                                                                                   
                           
                                                       
                                                                                       
                     
                                 
     
                                                                            
                           
                                                       
                                                                                       
                     
                                 
     
 

                                         
                                                         
        
                                   
                                
                                   
                                                          
    
                                                                                           
                                                   
                                                                           
                                                                                                                               
                                                      
                                                     
                                                                                    
                                                     
                                
                                                                     
                                                          
 

                                         
                    
                        
                 
                            
                               
                                                      
                                                       
                                  
                       
                                                                 
 

                                         
                          
                        
                                  
                       
                                                                 
 

/** 0.3.0 AgentFactory.createFromData 的选项子集（data 由调用方/Registry 移交）。 */
                                                 
                             
                                  
                       
                                                                 
 

/** 0.4.0 宿主 AgentFactory.start 的请求形状（create/data/resume 三态合一）。 */
                                   
     
                     
                        
                     
                                
                                   
                                                           
                                      
                           
                                                                     
     
     
                     
                        
                                      
                           
                                                                     
     
     
                   
                            
                                      
                           
                                                                     
      

                                  
                         
                           
 

function assertSessionId(id        )       {
  if (typeof id !== 'string' || id.trim() === '') {
    throw new Error(`[stream-loop] sessionId must be a non-empty string, got ${String(id)}`);
  }
}

// ---------------------------------------------------------------------------
// dsh-scope 作用域获取（桌面端 Agent preset 绑定的硬要求）
// ---------------------------------------------------------------------------
                               
                                                                            
                 
                                       
                             
    
 

async function unwrapScopeModule(mod         )                                    {
  const m = mod                                                                  ;
  if (typeof m?.createScope === 'function') return m                ;
  if (typeof m?.default?.createScope === 'function') return m.default                ;
  return undefined;
}

let dshScopeCache                                               ;

const hostModuleCache = new Map                                      ();

/** 获取宿主同源的模块（bundle 形态下 bare import 不可达，必须走宿主 loader 的 internal 通道）：
 *  ① entry ctx 的 loader.import（bare 名走 loader 的 internal 通道 → 宿主副本）；
 *  ② loader.internal.import 直达；
 *  ③ 普通 dynamic import（本地 node_modules 形态可用；bundle 形态解析失败）。
 *  全部失败返回 undefined（调用方按需降级/fail-open）。 */
export async function acquireHostModule(ctx         , specifier        )                               {
  const cached = hostModuleCache.get(specifier);
  if (cached !== undefined) return cached;
  const operation = (async ()                               => {
    const anyCtx = ctx     
                
                                              
                                                                                             
        
     ;
    // v0.2.1：loader 是可选服务——Cordis 下裸读会抛 "cannot get property ... without inject"，
    // 必须走安全探测（cordis-compat.ts 顶部记录了完整事故链）。
    const loader = getService                                   (ctx, 'loader');
    if (typeof loader?.import === 'function') {
      try {
        return await loader.import(specifier);
      } catch { /* 降级下一路径 */ }
    }
    const internal = loader?.internal;
    if (typeof internal?.import === 'function') {
      try {
        return await internal.import(specifier, undefined, {});
      } catch { /* 降级下一路径 */ }
    }
    try {
      return await import(specifier);
    } catch { /* 全路径不可达 */ }
    return undefined;
  })();
  hostModuleCache.set(specifier, operation);
  return operation;
}

/** 获取宿主同源的 dsh-scope 模块（kScope Symbol 必须与宿主同一实例）。
 *  全部失败返回 undefined（调用方降级 ownerCtx——headless 不受影响，桌面端 preset 绑定会失败）。 */
async function acquireDshScope(ctx         )                                    {
  dshScopeCache ??= acquireHostModule(ctx, '@deepseek-ai/dsh-scope').then((mod) => unwrapScopeModule(mod));
  return dshScopeCache;
}

/**
 * AgentFactory 实现（F1 路线：全局 setFactory 槽位；内建 loop 用 profile patch 停用）。
 * 创建序列镜像 dsh-agent-loop/lib/index.js:1668-1703（createAgent）与 :1710-1775（resume）：
 *   sessions.prepare → persistence.create/open → enter/announce 双公告 → setup → {agent, dispose}。
 * 与内建实现的差异（如实记录，详见 results 文档）：
 *   - agentCtx = ownerCtx（无 cordis 副本，agent 级 scope 不可用）；
 *   - ReactLoopAgent 换成 StreamLoopAgent（无 cordis scope，生命周期由 dispose 显式承担）；
 *   - resume 的 interruptedTurnClosers 修复未复刻（全量 seed 重放，开放 turn 由缺失的 turn/end 呈现）。
 */
export function createStreamAgentFactory(deps                        )   
                                                                
                                                                                     
                                                                                            
                                                                                       
                                                                     
                                                                                                                              
  {
  const warning = deps.onWarning ?? (() => {});

  async function initialize(ownerCtx         , args   
                      
                                                                         
                           
                                                           
                                
                                                                                                                   
                                                                                  
                                                                                                                                                              
                                                                 
                                    
                                                                    
                                                    
                                         
                                    
                                   
                                                                   
                                 
                          
                         
   )                           {
    const sessions = deps.ctx.sessions;
    if (sessions === undefined || typeof sessions.prepare !== 'function') {
      throw new Error('[stream-loop] ctx.sessions.prepare 不可用：无法创建 agent（需要 dsh-session 服务族在位）');
    }
    /** 0.3.0 路径：data 由本函数的调用方（createAgent/resume）取得；失败时由本函数关闭。 */
    const dataPath = args.data !== undefined;
    let preparation                                                     ;
    try {
      preparation = dataPath
        ? normalizePreparation((sessions                                                        ).prepare(args.data, { mode: args.mode ?? 'create' }))
        : normalizePreparation(sessions.prepare(args.sessionId, args.prepareOpts));
    } catch (error) {
      // prepare 失败时 data 尚未进入会话；本函数拥有它（createAgent/resume/createFromData 移交），
      // 必须关闭写句柄（镜像宿主 create 路径的 catch { data.close() }）。
      if (dataPath) {
        const close = (args.data                               ).close;
        if (typeof close === 'function') await close.call(args.data).catch(() => {});
      }
      throw error;
    }
    let stored = args.stored;
    /** 回滚栈（0.6.1 审计 P3）：enter/announce/setup 之后失败时，必须按相反顺序撤销。 */
    let rollbackAgent                             ;
    let rollbackDetachAgent                          ;
    let rollbackDetachSession                          ;
    let handleCreatedHere = false;
    try {
      if (!dataPath && stored === undefined && args.persistence !== undefined) {
        handleCreatedHere = true;
        try {
          stored = {
            handle: await args.persistence.create((preparation.session                        ).header, {
              ...(args.prepareOpts.inheritedEventCount === undefined ? {} : { inheritedEventCount: args.prepareOpts.inheritedEventCount }),
              ...(args.signal === undefined ? {} : { signal: args.signal }),
            }),
            storedCount: 0,
          };
        } catch (error) {
          // 桌面端 UI 对失败的草稿会话会以同一 sessionId 重试 create：冲突 → 转 resume 语义
          // 打开已有日志（seed 冷读），不让 "session already exists" 打死会话创建。
          if (!/already exists/i.test(detailString(error))) throw error;
          debugTrace('create.conflict.fallback-resume', { sessionId: args.sessionId });
          const open = (args.persistence     
                                                                                       
                                     
                                                                                                
                              
                                           
               
           ).open;
          if (open === undefined) throw error;
          const handle = await open.call(args.persistence, args.sessionId, 'write', args.signal === undefined ? {} : { signal: args.signal });
          try {
            const coldRead = await handle.read(0);
            const events = [...coldRead.events];
            preparation[Symbol.dispose]?.();
            preparation = normalizePreparation(sessions.prepare(args.sessionId, {
              ...args.prepareOpts,
              seed: events,
              ...(handle.header === undefined ? {} : { meta: handle.header }),
              ...(handle.inheritedEventCount === undefined ? {} : { inheritedEventCount: handle.inheritedEventCount }),
              ...(coldRead.eventState === undefined ? {} : { eventState: coldRead.eventState }),
            }));
            stored = { handle, storedCount: events.length };
          } catch (openError) {
            await handle.close().catch(() => {});
            throw openError;
          }
        }
      }

      debugTrace('createAgent.enter', { sessionId: args.sessionId, source: args.source });

      // Agent 级 scoped context：在 StreamLoopAgent 构造内以 agent 实例本身为 key 铸造
      // （镜像内建 createScope(loopCtx, this)——宿主工具执行器 selectExecutor(input.agent) 与
      // 守卫 chainLayers(exec.agent) 都按 scopeChainOf(agent) 选层，key 不是 agent 实例时
      // preset 层工具（desktop/web 组合的 write/edit/pwsh）永远解析不到）。此处只取同源模块。
      const dshScope = await acquireDshScope(deps.ctx);

      // 修复限制 3：本地 JSONL 持久化路径需要事件镜像——包装会话 append（原型链透传，
      // snapshotEvents/header 等行为不变）；宿主持久化路径不加包装（checkpoint 机制在宿主侧）。
      let driverSession          = preparation.session;
      if (args.persistenceIsFallback === true && stored !== undefined) {
        const storedHandle = stored.handle;
        driverSession = withEventCapture(preparation.session, {
          appendEvents: (events) => {
            void storedHandle.append?.(events)?.catch?.((error         ) => {
              warning('[stream-loop] 会话事件落盘失败（fail-open：内存事实不丢）', error);
            });
          },
        }, warning);
      }

      const { driver } = deps.createDriver({
        sessionId: args.sessionId,
        agentOptions: args.agentOptions,
        session: driverSession,
      });
      debugTrace('driver.created');
      driver.setIdentity(args.sessionId, args.sessionId);
      // 修复限制 4 的另一半：resume 路径回放 tf-* 台账事实（final 答案 + ok 命令幂等面）。
      // 来源二选一：宿主路径扫 seed/SessionData 里的 plugin:tf-agent/* 事件；本地台账路径读 ledger JSONL。
      // 0.3.0：日志事实在 SessionData 中，snapshotEvents() 即完整已提交日志。
      const replaySeed = dataPath
        ? (args.data                                                                                      ).snapshotEvents?.(0)
        : args.prepareOpts.seed;
      if (replaySeed !== undefined || args.fallbackLedger?.file !== undefined) {
        const records = collectTfAgentRecords(replaySeed, args.fallbackLedger?.file, warning);
        if (records.length > 0) {
          const replay = driver.rehydrateRecords(records);
          debugTrace('ledger.rehydrated', replay);
        }
      }
      // 探针 C 定案：ledger 走 plugin:tf-agent/* 私有记录（appendPluginRecord 自动 ignorable:true）。
      // 宿主模块不可达（bundle 形态 bare import 解析不到同一副本）→ 降级本地文件台账（可重放，
      // 修复限制 4）；连本地台账都不可用才降级内存，告警不静默。
      await attachSessionLedger(driver, driverSession, warning, deps.ctx, args.fallbackLedger);
      debugTrace('ledger.attached');

      const authorizedScopeCtx = deps.resolveScopeCtx === undefined ? undefined : await deps.resolveScopeCtx();
      const agent = new StreamLoopAgent({
        id: args.sessionId,
        session: driverSession,
        driver,
        ctx: ownerCtx,
        scopeCtx: authorizedScopeCtx ?? deps.ctx,
        scopeModule: dshScope,
        storedHandle: stored?.handle ?? (dataPath ? args.data : undefined),
        modelSelection: {
          provider: args.agentOptions.provider ?? '',
          model: args.agentOptions.model ?? '',
          reasoningEffort: args.agentOptions.reasoningEffort,
        },
        // v0.4.1-beta.2（UI 卡住修复，与 0.3.2 同一套）：宿主事件总线在位（cordis ctx.emit）
        // 才接 agent/status。桌面端 dsh-api-session-controller 监听它转发 api-session/status
        // （running 布尔），客户端据此收起"运行中"指示——不接线 = 回合结束后 UI 永远转圈。
        ...(safeHasEmit(deps.ctx)
          ? {
              emitStatus: (payload                                                ) => {
                (deps.ctx                                                      ).emit('agent/status', payload);
              },
            }
          : {}),
        onWarning: warning,
      });
      debugTrace('agent.constructed');
      rollbackAgent = agent;
      driver.setAgent(agent);

      // 镜像内建 appendUnstoredSuffix（initializeAgent 进入公告前调用）：prepare 的 seed
      // 会在会话内补 session/end-seed 占位事件（seq = seed 长度）。这批内存 suffix 必须
      // 立刻落盘对齐 handle cursor，否则宿主 checkpoint flush（ctx.sessions.flush）从
      // 占位事件之后起批 → "append seq mismatch"（桌面端 resume 后首个模型请求即死）。
      if (stored !== undefined) {
        const snap = preparation.session                                                                   ;
        const suffix = typeof snap?.snapshotEvents === 'function' ? snap.snapshotEvents(stored.storedCount) : [];
        if (suffix.length > 0) {
          if (!stored.handle.append) throw new Error('会话存储缺少 append，无法保存恢复后的新增事件');
          await stored.handle.append(suffix);
          debugTrace('resume.suffix.flushed', { count: suffix.length });
        }
        stored.storedCount += suffix.length;
      }

      // 0.3.0：prepare 在内存中补 session/end-seed，进入/公告前必须 flush 到写句柄
      //（镜像内建 appendUnstoredSuffix：dsh-agent-loop 0.3.0 initializeAgent）。
      if (dataPath) {
        const flush = (args.data                               ).flush;
        if (typeof flush === 'function') {
          await flush.call(args.data);
          debugTrace('session.data.flushed', { sessionId: args.sessionId });
        }
      }

      // 会话公告（镜像内建 0.3.0 rc2:1424-1425：经 agent.ctx.sessions 调用，让 SessionStore
      // 按 agent 作用域绑定 carrier key；经 loop ctx 调用则 carrier key 为 undefined，
      // agent.ctx 上的 session/event 监听者（headless 结果折叠、desktop session controller
      // /审批/agent 级投影）全部收不到事件）。
      const scopedSessions = (() => {
        try {
          const candidate = (agent.ctx                                              )?.sessions;
          return candidate !== undefined && typeof candidate.enter === 'function' ? candidate : sessions;
        } catch {
          return sessions;
        }
      })();
      const detachSession = scopedSessions.enter?.(preparation.session);
      rollbackDetachSession = detachSession;
      scopedSessions.announce?.(preparation.session);

      // setup（桌面端在此做 Agent preset 绑定与 model selection；镜像内建 :1574-1576 传 agent.ctx）
      // 工具解析说明：不重绑执行器——宿主 ToolsService.execute(input) 内部按
      // selectExecutor(input.agent) → scopeChainOf(agent 实例 = 作用域 key) 选 preset 层
      // 执行器（dsh-tools rc.3），工具批自带 agent 字段即可命中 preset 层的 write/edit/pwsh；
      // 直读 agentCtx.tools 会触发 cordis "cannot get property without inject"（2026-11-15
      // 桌面端实测教训）， entry 根服务与 agent 服务是同一实例，重绑无收益。
      const setupCommit = await args.setup?.(agent.ctx, agent);
      if (setupCommit !== undefined && setupCommit !== null && typeof (setupCommit                           ).commit === 'function') {
        (setupCommit                          ).commit();
      }

      // agent 公告（镜像内建 :1578-1579；AgentRegistry.enter/announce 无 brand 校验，duck-type 可通行）
      const agents = deps.ctx.agents;
      const detachAgent = agents?.enter?.(agent, args.parentAgent);
      rollbackDetachAgent = detachAgent;
      if (agents?.announce !== undefined) {
        await agents.announce(agent, args.source, args.signal);
      }
      debugTrace('agent.announced');

      const dispose = async ()                => {
        try {
          await agent.dispose();
        } finally {
          try {
            detachAgent?.();
          } catch (error) {
            warning('[stream-loop] agents.detach 失败（不阻断 dispose）', error);
          }
          try {
            detachSession?.();
          } catch (error) {
            warning('[stream-loop] sessions.detach 失败（不阻断 dispose）', error);
          }
        }
      };
      return { agent, dispose };
    } catch (error) {
      // 回滚（镜像内建 finally：handle close + preparation dispose）。0.6.1 审计 P3：
      // enter/announce/setup 之后的失败此前不 detach/dispose，注册表与 tf-code 状态域泄漏。
      try {
        await rollbackAgent?.dispose();
      } catch (agentError) {
        warning('[stream-loop] agent 回滚 dispose 失败', agentError);
      }
      try {
        rollbackDetachAgent?.();
      } catch (detachError) {
        warning('[stream-loop] agents.detach 回滚失败', detachError);
      }
      try {
        rollbackDetachSession?.();
      } catch (detachError) {
        warning('[stream-loop] sessions.detach 回滚失败', detachError);
      }
      try {
        // resume 路径的 handle 由调用方负责；这里只关本函数创建的句柄。
        // 0.6.1 审计 P3：agent.dispose 已在 StreamLoopAgent.dispose 里关闭注入的
        // storedHandle——rollbackAgent 存在时再关一次是双重 close（状态句柄可能因此
        // 提前落代际标记）。只有 agent 尚未构造成功时才由本处兜底关闭。
        if (handleCreatedHere && rollbackAgent === undefined) await stored?.handle.close();
        // 0.3.0：data 由本函数取得；agent 未构造成功时关闭写句柄（幂等）。
        if (dataPath && rollbackAgent === undefined) {
          const close = (args.data                               ).close;
          if (typeof close === 'function') await close.call(args.data).catch(() => {});
        }
      } catch (closeError) {
        warning('[stream-loop] 持久化句柄回滚关闭失败', closeError);
      }
      try {
        preparation[Symbol.dispose]?.();
      } catch (disposeError) {
        warning('[stream-loop] session preparation 回滚失败', disposeError);
      }
      throw error;
    }
  }

  const factory                                              = {
    async start(ownerCtx         , request                       )                           {
      if (request.kind === 'data') {
        return factory.createFromData(ownerCtx, request.data, {
          mode: 'create',
          agentOptions: request.agentOptions,
          setup: request.setup,
          signal: request.signal,
        });
      }
      if (request.kind === 'resume') {
        return factory.resume(ownerCtx, {
          resumeSessionId: request.sessionId,
          agentOptions: request.agentOptions,
          setup: request.setup,
          signal: request.signal,
        });
      }
      return factory.createAgent(ownerCtx, {
        sessionId: request.sessionId,
        meta: request.meta,
        ...(request.seed === undefined ? {} : { seed: request.seed }),
        ...(request.inheritedEventCount === undefined ? {} : { inheritedEventCount: request.inheritedEventCount }),
        ...(request.parentSource === undefined ? {} : { parentSource: request.parentSource }),
        agentOptions: request.agentOptions,
        setup: request.setup,
        signal: request.signal,
      });
    },

    async createAgent(ownerCtx, options) {
      assertSessionId(options.sessionId);
      // 0.3.0：会话创建统一经 ctx.sessionData（seed/继承前缀/取消由服务处理），
      // 再把数据交给 sessions.prepare(data, {mode:'create'})。
      const sessionData = getService                        (deps.ctx, 'sessionData');
      if (sessionData !== undefined && typeof sessionData.create === 'function') {
        let data                 ;
        let mode                       = 'create';
        try {
          data = await sessionData.create(options.sessionId, options.meta, {
            ...(options.seed === undefined ? {} : { seed: options.seed }),
            ...(options.inheritedEventCount === undefined ? {} : { inheritedEventCount: options.inheritedEventCount }),
            ...(options.parentSource === undefined ? {} : { parentSource: options.parentSource }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          });
        } catch (error) {
          // 桌面端 UI 对失败的草稿会话会以同一 sessionId 重试 create：冲突 → 转 resume 语义
          // 打开已有日志，不让 "session already exists" 打死会话创建（0.2.x 兼容路径同语义）。
          const mounted = getService                    (deps.ctx, 'sessionPersistence');
          const canOpen = /already exists/i.test(detailString(error))
            && sessionData.open !== undefined
            && mounted !== undefined
            && typeof mounted.open === 'function';
          if (!canOpen) throw error;
          debugTrace('create.conflict.fallback-resume', { sessionId: options.sessionId });
          data = await sessionData.open (options.sessionId, options.signal === undefined
            ? { mode: 'write' }
            : { mode: 'write', signal: options.signal });
          mode = 'restore';
        }
        return initialize(ownerCtx, {
          sessionId: options.sessionId,
          data,
          mode,
          prepareOpts: {},
          fallbackLedger: deps.fallbackLedger?.(options.sessionId),
          agentOptions: options.agentOptions ?? {},
          setup: options.setup,
          source: 'startup',
          parentAgent: options.parentAgent,
          signal: options.signal,
        });
      }
      // 0.2.x 兼容路径（宿主无 ctx.sessionData）：sessionPersistence 或本地 JSONL 降级。
      // 修复限制 3：宿主 sessionPersistence 缺位 → 本地 JSONL 持久化（会话事件落盘，
      // resume 真正可用）；两者都缺 → create 不落盘（v0.1 行为）。
      let persistence = deps.ctx.get?.('sessionPersistence')                                      ;
      let persistenceIsFallback = false;
      if ((persistence === undefined || typeof (persistence                        ).create !== 'function') && deps.createFallbackPersistence !== undefined) {
        const fallback = deps.createFallbackPersistence(options.sessionId);
        if (fallback !== undefined && typeof fallback.create === 'function') {
          persistence = fallback;
          persistenceIsFallback = true;
          debugTrace('persistence.fallback.jsonl', { sessionId: options.sessionId });
        }
      }
      return initialize(ownerCtx, {
        sessionId: options.sessionId,
        prepareOpts: {
          ...(options.meta === undefined ? {} : { meta: options.meta }),
          ...(options.seed === undefined ? {} : { seed: options.seed }),
          ...(options.inheritedEventCount === undefined ? {} : { inheritedEventCount: options.inheritedEventCount }),
        },
        persistence,
        persistenceIsFallback,
        fallbackLedger: deps.fallbackLedger?.(options.sessionId),
        agentOptions: options.agentOptions ?? {},
        setup: options.setup,
        source: 'startup',
        parentAgent: options.parentAgent,
        signal: options.signal,
      });
    },

    async resume(ownerCtx, options) {
      assertSessionId(options.resumeSessionId);
      // 0.3.0：sessionData.open 负责打开写句柄、冷读、崩溃修复与中断回合 closer；
      // 随后 sessions.prepare(data, {mode:'restore'}) 构造会话。
      // 仅当宿主确实挂着 sessionPersistence 时才走该路径：没有持久化后端时 open 会拒，
      // 此时保留插件的本地 JSONL 降级（修复限制 3 的能力不回退）。
      const sessionData = getService                        (deps.ctx, 'sessionData');
      const mountedPersistence = getService                    (deps.ctx, 'sessionPersistence');
      const persistenceMounted = mountedPersistence !== undefined && typeof mountedPersistence.open === 'function';
      if (persistenceMounted && sessionData !== undefined && typeof sessionData.open === 'function') {
        const data = await sessionData.open(options.resumeSessionId, options.signal === undefined
          ? { mode: 'write' }
          : { mode: 'write', signal: options.signal });
        return initialize(ownerCtx, {
          sessionId: options.resumeSessionId,
          data,
          mode: 'restore',
          prepareOpts: {},
          fallbackLedger: deps.fallbackLedger?.(options.resumeSessionId),
          agentOptions: options.agentOptions ?? {},
          setup: options.setup,
          source: 'resume',
          parentAgent: options.parentAgent,
          signal: options.signal,
        });
      }
      // 0.2.x 兼容路径（宿主无 ctx.sessionData）：sessionPersistence 或本地 JSONL 降级。
      // 修复限制 3：宿主 sessionPersistence 缺位 → 本地 JSONL 持久化 resume（不再直接报错）。
      let persistence = deps.ctx.get?.('sessionPersistence')                                      ;
      let persistenceIsFallback = false;
      if ((persistence === undefined || typeof persistence.open !== 'function') && deps.createFallbackPersistence !== undefined) {
        const fallback = deps.createFallbackPersistence(options.resumeSessionId);
        if (fallback !== undefined && typeof fallback.open === 'function') {
          persistence = fallback;
          persistenceIsFallback = true;
          debugTrace('resume.persistence.fallback.jsonl', { sessionId: options.resumeSessionId });
        }
      }
      if (persistence === undefined || typeof persistence.open !== 'function') {
        throw new Error('[stream-loop] cannot resume: session persistence is not configured（需要 dsh-session-persistence 后端，或启用本地 JSONL 持久化降级）');
      }
      const id = options.resumeSessionId;
      const handle = await persistence.open(id, 'write', options.signal === undefined ? {} : { signal: options.signal });
      try {
        if (!handle.read) throw new Error('会话存储缺少 read，无法恢复历史');
        const coldRead = await handle.read(0);
        const events = [...coldRead.events];
        return await initialize(ownerCtx, {
          sessionId: id,
          prepareOpts: {
            seed: events,
            meta: handle.header,
            ...(handle.inheritedEventCount === undefined ? {} : { inheritedEventCount: handle.inheritedEventCount }),
            ...(coldRead.eventState === undefined ? {} : { eventState: coldRead.eventState }),
          },
          stored: { handle, storedCount: events.length },
          persistenceIsFallback,
          fallbackLedger: deps.fallbackLedger?.(id),
          agentOptions: options.agentOptions ?? {},
          setup: options.setup,
          source: 'resume',
          parentAgent: options.parentAgent,
          signal: options.signal,
        });
      } catch (error) {
        await handle.close().catch(() => {});
        throw error;
      }
    },

    async createFromData(ownerCtx, data, options) {
      // 0.3.0：调用方（session fork / 会话导入 / rewind）已取得可写 SessionData；
      // 工厂只负责 prepare(data, {mode}) → 进入/公告 → setup，不重复创建数据。
      const header = (data                                 ).header;
      const sessionId = typeof header?.id === 'string' && header.id !== '' ? header.id : undefined;
      if (sessionId === undefined) {
        const close = (data                               ).close;
        if (typeof close === 'function') await close.call(data).catch(() => {});
        throw new Error('[stream-loop] createFromData: SessionData.header.id 缺失');
      }
      try {
        assertSessionId(sessionId);
      } catch (error) {
        const close = (data                               ).close;
        if (typeof close === 'function') await close.call(data).catch(() => {});
        throw error;
      }
      return initialize(ownerCtx, {
        sessionId,
        data,
        mode: options.mode === 'restore' ? 'restore' : 'create',
        prepareOpts: {},
        fallbackLedger: deps.fallbackLedger?.(sessionId),
        agentOptions: options.agentOptions ?? {},
        setup: options.setup,
        source: options.mode === 'restore' ? 'resume' : 'startup',
        signal: options.signal,
      });
    },
  };
  return factory;
}

/** 从 seed 事件与本地台账文件收集 plugin:tf-agent/* 记录（resume 重放入口）。 */
function collectTfAgentRecords(
  seed                                ,
  ledgerFile                    ,
  warn                                              ,
)                                         {
  const records                                         = [];
  if (seed !== undefined) {
    for (const event of seed) {
      if (event === null || typeof event !== 'object') continue;
      const e = event                                      ;
      if (typeof e.type === 'string' && e.type.startsWith('plugin:tf-agent/')) {
        records.push({ kind: e.type, data: e.data });
      }
    }
  }
  if (ledgerFile !== undefined) {
    const loaded = loadLedgerRecords(ledgerFile);
    if (loaded.skipped > 0) warn?.(`[stream-loop] 本地台账坏行跳过 ${loaded.skipped} 条（${ledgerFile}）`);
    for (const rec of loaded.records) records.push({ kind: rec.type, data: rec.data });
  }
  return records;
}

/**
 * 探针 C 通道（修复限制 4）：优先经宿主 loader 取同源 @deepseek-ai/dsh-session 副本调用
 * appendPluginRecord（bundle 形态 bare import 不走宿主解析，必须走 loader 的 internal 通道——
 * 与 dsh-scope 同款三级降级）；仍不可达且提供了本地台账 → 降级 JSONL 文件台账（可重放，
 * 非易失内存）；两者都不可用才降级内存台账。每级降级都告警，绝不静默。
 */
export async function attachSessionLedger(
  driver                    ,
  session         ,
  warn                                              ,
  ctx          ,
  fallback                     ,
)                {
  try {
    // 0.3.0：appendPluginRecord 迁至 @deepseek-ai/dsh-session-store；0.2.x 在 dsh-session。
    // 两处都探测，取第一个可达的同源导出。
    let appendRecord                                                                         ;
    let resolved                    ;
    for (const specifier of ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session']         ) {
      const mod = (await acquireHostModule(ctx, specifier))     
                                                                                   
                   ;
      if (mod !== undefined && typeof mod.appendPluginRecord === 'function') {
        appendRecord = mod.appendPluginRecord.bind(mod);
        resolved = specifier;
        break;
      }
    }
    if (appendRecord === undefined) throw new Error('appendPluginRecord 导出缺失（session-store / session 均不可达）');
    debugTrace('ledger.host-module', { specifier: resolved });
    driver.attachLedger({
      record(type, data) {
        appendRecord (session, type, data);
      },
    });
  } catch (error) {
    if (fallback !== undefined) {
      driver.attachLedger({
        record(type, data) {
          fallback.appendRecord(type, data);
        },
      });
      warn?.('[stream-loop] plugin:tf-agent ledger 的 plugin record 通道不可达，降级本地文件台账（JSONL 落盘，resume 可重放）', error);
      return;
    }
    // 类身份/解析失败且无本地台账 → 内存台账降级（driver 内存 records 永远有全量事实），告警不静默
    warn?.('[stream-loop] plugin:tf-agent ledger 落 plugin record 失败，降级内存台账（resume 后 tf-* 状态不可重放）', error);
  }
}
