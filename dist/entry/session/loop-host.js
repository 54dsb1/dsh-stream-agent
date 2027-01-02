import { makeWarn } from '../adapter-kit.js';
import { inboxProjection, admissionProjection } from './inbox-projections.js';
import { acquireHostModule } from './host-modules.js';
                                                               
import { getService } from '../cordis-compat.js';
import {
  DEFAULT_CONCURRENCY_TARGETS,
  authorizeSessionDataScope,
  hasRegisteredTool,
  installReadOnlyConcurrency,
} from '../host-capabilities.js';
import { resolveStateDir } from '../json-persistence.js';
                                                         
import { debugTrace } from '../session-events.js';
             
                  
                       
                     
                      
                                
                                                           

                              
                                                                              
                                                                                  
                                                                               
                                                                                         
                                 
                                                     
                                                        
 

                                                                      

                                              
                                                                   
                                                                                                                 
 

function installConcurrency(tools           , config                 , warning             )       {
  const concurrency = config.toolConcurrency ?? {};
  if (concurrency.enabled === false) return;
  let reportedFailure = false;
  const marked = installReadOnlyConcurrency(tools, concurrency.targets ?? DEFAULT_CONCURRENCY_TARGETS, {
    onMark: name => warning(`[stream-loop] 只读工具已标记并发安全：${name}（宿主调度器此后按 === true 并行）`),
    onFailure: (site, name, error) => {
      if (reportedFailure) return;
      reportedFailure = true;
      warning(
        `[stream-loop] 只读并发标记失败（${site}: ${name}）：服务或工具定义只读，glob/grep 仍按 exclusive 串行`,
        error,
      );
    },
  });
  if (marked === null) {
    warning('[stream-loop] 只读并发标记未安装：宿主 tools.executable 不可用或只读（glob/grep 仍按 exclusive 串行）');
  }
}

export function bindLoopHost(ctx             , config                 ) {
  const warning = makeWarn(ctx, 'stream-loop');

  const resolveScopeCtx = authorizeSessionDataScope(ctx, warning);
  const llm = getService                    (ctx, 'llm');
  const tools = getService           (ctx, 'tools');
  if (llm === undefined || typeof llm.stream !== 'function') {
    throw new Error('[stream-loop] ctx.llm.stream 不可用：entry 挂载失败（需要 dsh-llm 服务在位）');
  }
  if (tools === undefined || typeof tools.execute !== 'function') {
    throw new Error('[stream-loop] ctx.tools.execute 不可用：entry 挂载失败（需要 dsh-tools 服务在位）');
  }
  const agents = getService                       (ctx, 'agents');
  if (agents === undefined || typeof agents.setFactory !== 'function') {
    throw new Error('[stream-loop] ctx.agents.setFactory 不可用：无法接管 agent 创建（需要 dsh-agent 服务在位）');
  }

  if (process.env.STREAM_AGENT_DEBUG_CONFIG === '1') {
    // Config may include credentials, absolute paths and entire prompts.
    const keys = Object.keys(config).sort();
    console.error(`[stream-loop] config keys(${keys.length}) :: ${keys.join(' ')}`);
  }
  installConcurrency(tools, config, warning);
  const agentDefaultModel = getService  
                                                                                         
    (ctx, 'agentDefaultModel');
  const defaultSelection = agentDefaultModel?.currentSelection?.() ?? {};
  const stateRoot = resolveStateDir(config.stateDir);
  return {
    ctx,
    config,
    llm,
    tools,
    warning,
    resolveScopeCtx,
    defaultSelection,
    stateRoot,
    setFactory: agents.setFactory.bind(agents),
    streambashAvailable: hasRegisteredTool(tools, 'streambash'),
  };
}

                                                       

                                                            
                                                                                               

// The stock agent-loop normally supplies these variables. Desktop personas
// interpolate them when DSH assembles a prompt in the selected Agent scope.
function registerPromptVariables(host          )       {
  const prompt = getService  
                                                                                            
    (host.ctx, 'systemPrompt');
  if (!prompt?.variable) return;
  for (const key of ['provider', 'model']         ) {
    try {
      prompt.variable(key, context => context.modelSelection?.[key] ?? context.agent?.options?.[key]);
    } catch (error) {
      host.warning('宿主提示词变量注册失败 ' + key, error);
    }
  }
}

export function registerHostProjections(host          , active               , ownsLoop         )       {
  const { ctx, warning } = host;
  if (ownsLoop) registerPromptVariables(host);
  const projections = getService                                                                                (ctx, 'sessionProjections');
  if (typeof projections?.register !== 'function') {
    warning('ctx.sessionProjections.register 不可达，桌面端模型选择器可能一直处于加载状态');
    return;
  }
  const register = projections.register.bind(projections);
  // DSH 0.4.x exposes client views via getProjections. Only the active
  // loop owns queue state. Cordis releases registrations with its scope.
  if (ownsLoop && typeof projections.getProjections === 'function') {
    for (const definition of [inboxProjection, admissionProjection]) {
      const failed = (error         ) => warning(definition.key + ' 消息队列投影注册失败', error);
      try { void Promise.resolve(register(definition)).catch(failed); }
      catch (error) { failed(error); }
    }
  }
  void acquireHostModule(ctx, '@deepseek-ai/dsh-agent')
    .then(async mod => {
      if (!active()) return;
      const definition = (mod                                                                )
        ?.modelSelectionProjectionDefinition;
      if (definition === undefined) {
        warning('宿主未导出 modelSelectionProjectionDefinition，跳过模型选择器注册');
        return;
      }
      await register(definition);
      debugTrace('projection.modelSelection.registered');
    })
    .catch(error => warning('modelSelection 投影注册失败，主循环仍可使用', error));
}
