// Discover host features, isolate scopes and register concurrency hints.
import { getService } from './cordis-compat.js';
import { looksLikePtcRuntime } from './ptc-bridge.js';

/**
 * 0.5.0（§5.2）：代码通道三来源探测（U3 探针）。
 * 判定只依赖"当前作用域执行器是否为 PTC 实现"（R12 设计约束：不依赖 preset id）：
 *  ① 显式 config.codeChannelSource 绕过探测；
 *  ② preset 探针（U3）：duck-type 宿主 tools 服务的执行器内省面，或解析一次工具清单看
 *     `run_code` 是否在面内（PTC preset 注册的唯一程序入口）；
 *  ③ bridge 判定：ctx.ptcRuntime 存在且形状符合（looksLikePtcRuntime）。
 * 返回 'preset' | 'bridge' | null（null = 代码通道不可用——拒绝进入，§5.2 第三分支）。
 */
export function detectCodeChannelSource(
  tools                                                                                                                                                                                                         ,
  ptcRuntime         ,
)                             {
  // ② preset 探针：执行器内省面（duck-type；宿主若提供即直接判）
  if (tools !== undefined && typeof tools.getExecutor === 'function') {
    try {
      const executor = tools.getExecutor(undefined);
      if (looksLikePtcExecutor(executor)) return 'preset';
    } catch { /* 内省失败 → 下一探针 */ }
  }
  if (looksLikePtcExecutor(tools?.executor)) return 'preset';
  // ② preset 探针（U3 回退形态）：工具清单内出现 run_code = PTC preset 在位
  if (tools !== undefined && typeof tools.schemas === 'function') {
    try {
      const schemas = tools.schemas(undefined, undefined)                                    ;
      if (Array.isArray(schemas) && schemas.some((s) => (s                      )?.name === 'run_code')) {
        return 'preset';
      }
    } catch { /* 无 agent 作用域时解析可能失败 → 不判 preset */ }
  }
  // ② preset 探针（0.3.0）：schemas 移除后按 getAll 的未作用域视图判定同一事实。
  if (tools !== undefined && typeof tools.getAll === 'function') {
    try {
      const all = tools.getAll(undefined)                                    ;
      if (Array.isArray(all) && all.some((s) => (s                      )?.name === 'run_code')) return 'preset';
    } catch { /* 未装载 PTC 根注册表时 getAll 可能抛 → 不判 preset */ }
  }
  // ③ bridge：ctx.ptcRuntime 服务在位且形状符合
  if (looksLikePtcRuntime(ptcRuntime)) return 'bridge';
  return null;
}

/** duck-type 判定"执行器实现是 PTC"（R12：不按 preset id，按实现特征）。 */
function looksLikePtcExecutor(executor         )          {
  if (executor === null || executor === undefined || typeof executor !== 'object') return false;
  const e = executor                                                                               ;
  if (typeof e.runProgram === 'function') return true;
  const name = typeof e.name === 'string' ? e.name.toLowerCase() : '';
  if (name.includes('ptc')) return true;
  const kind = typeof e.kind === 'string' ? e.kind.toLowerCase() : '';
  return kind.includes('ptc');
}

/**
 * 函数插件入口：
 *   ctx.agents.setFactory(factory)（F1 全局槽位；内建 agent-loop 必须已被 profile patch 停用，
 *   否则 setFactory 抛 "an agent factory is already registered"——fail-fast，不静默）。
 * 驱动器端口在 createDriver 闭包里从 ctx 现取（ctx.llm.stream / ctx.tools.execute），
 * 会话事件写入器按 session 构造（探针 C 定案的 surface 事件形状）。
 */
/** P0-3：只读工具并发标记的默认目标（宿主 dsh-tool-fs-search 的 glob/grep 未声明并发安全）。 */
export const DEFAULT_CONCURRENCY_TARGETS                    = ['glob', 'grep'];

const CONCURRENCY_HOOK = Symbol.for('dsh-stream-agent.tool-concurrency');

/**
 * P0-3（对齐 dsh-flash-presets 0.3.4 `lib/tool-concurrency.js`）：在**调度决策点**上给只读工具
 * 补 `isConcurrencySafe`。宿主调度器只认 `=== true`（未声明/隐藏/抛错一律按 exclusive 串行），
 * 而 `dsh-tool-fs-search` 至今没有声明 → glob/grep 名义并行、实际串行。
 *
 * 做法是包住 `tools.executable(name, scope, toolSet)`：调度器取定义必然经过它，因此不依赖
 * 定时扫描（扫描会漏掉会话第一轮）。只补"未声明过"的定义，原生声明过的原样保留。
 * 返回 null = 宿主没有这个入口（调用方降级并告警，绝不静默）。
 */
                                   
                                          
                              
                                             
                                                                           
 

export function installReadOnlyConcurrency(
  tools         ,
  targets                   ,
  hooks                   ,
)                  {
  if (tools === null || tools === undefined) return null;
  const svc = tools                                                                                                                          ;
  if (typeof svc.executable !== 'function') {
    // 0.3.0：调度点执行器内省面（executable）已移除；定义面走 getAll。
    // 若目标工具已原生声明 isConcurrencySafe（0.3.0 的 dsh-tool-fs-search 已声明），
    // 补丁本来就不需要——返回空列表 = “无需补丁”，不产生误导性告警。
    if (typeof svc.getAll === 'function') {
      try {
        const definitions = svc.getAll(undefined);
        if (Array.isArray(definitions)) {
          const missing = targets.filter((target) => {
            const definition = definitions.find((item) => (item                                  )?.name === target)                                               ;
            return definition !== undefined && typeof definition.isConcurrencySafe !== 'function';
          });
          if (missing.length === 0) return [];
        }
      } catch { /* 未装载根注册表 → 回退 null（调用方告警） */ }
    }
    return null;
  }
  if (svc[CONCURRENCY_HOOK] === true) return [];
  const original = svc.executable.bind(svc);
  const wanted = new Set(targets);
  const marked           = [];
  const patchedExecutable = function patchedExecutable(               name         , ...rest           )          {
    const def = original(name, ...rest);
    try {
      if (def !== null && typeof def === 'object' && wanted.has(String(name))) {
        const d = def                                   ;
        if (typeof d.isConcurrencySafe !== 'function') {
          d.isConcurrencySafe = () => true;
          if (!marked.includes(String(name))) {
            marked.push(String(name));
            hooks?.onMark?.(String(name));
          }
        }
      }
    } catch (error) {
      // 定义被冻结/只读：标记失败绝不影响调度（宿主保持自身 exclusive 判定），但要留痕。
      hooks?.onFailure?.('mark', String(name), error);
    }
    return def;
  };
  // 0.5.3 修复：这两处赋值此前都在 try 之外。宿主服务被冻结（Object.freeze / 只读代理）时，
  // ESM 严格模式下赋值抛 TypeError，异常一路冒到 apply → 整个 loop entry 挂载失败。
  // 并发标记是纯优化，绝不能成为"插件装不上"的原因。
  // 两处赋值必须**分开** try：服务被 Object.seal / 只读代理时可能出现"executable 换成功、
  // 幂等钩子写不进"的半安装态。合在一个 try 里会返回 null（调用方告警"未安装"），
  // 但包装其实已经装上 —— 下一次安装再包一层，热重载场景会无界嵌套。
  try {
    svc.executable = patchedExecutable;
  } catch (error) {
    hooks?.onFailure?.('install', 'executable', error);
    return null;
  }
  try {
    svc[CONCURRENCY_HOOK] = true;
  } catch (error) {
    // 包装已生效，只是无法去重：如实告警（不影响本轮并发标记），后续重复安装会多包一层。
    hooks?.onFailure?.('install', 'CONCURRENCY_HOOK', error);
  }
  return marked;
}

/** 工具面里是否已有同名工具（0.2 的 get / 0.3 的 getAll 都认；异常按"不存在"处理）。 */
export function hasRegisteredTool(tools         , name        )          {
  const service = tools     
                                    
                                                                       
   ;
  try {
    if (typeof service.get === 'function' && service.get(name) !== undefined) return true;
  } catch {
    // 歧义/不可用：继续 getAll
  }
  try {
    return (service.getAll?.(undefined) ?? []).some((tool) => tool.name === name);
  } catch {
    return false;
  }
}

                              
                                                                                         
                                 
  

/**
 * issue #2：0.3.0+ 宿主内建 agent-loop 的 inject 含 sessionData；agent 作用域访问该服务时
 * Cordis 会沿父 fiber 校验 inject 授权。0.2.x 没有 sessionData，静态写进 patch inject
 * 会挂起 entry。这里仅在服务已存在时建立带 sessionData 的子 fiber，并把其 ctx 作为
 * dsh-scope 的父上下文；缺失时回退父 ctx（0.2.x 兼容）。
 */
export function authorizeSessionDataScope(
  ctx                       ,
  warning                                              ,
)                                     {
  // Cordis 4.x 的 ctx 是 Proxy：未 inject 的裸属性读取会抛 "without inject"。
  // 用 try/catch 探测 ctx.inject（测试桩可能与真实 Cordis 形状不同）。
  let rawInject         ;
  try {
    rawInject = ctx.inject;
  } catch {
    rawInject = undefined;
  }
  if (typeof rawInject !== 'function' || getService(ctx, 'sessionData') === undefined) {
    return () => Promise.resolve(undefined);
  }
  const inject = rawInject                                                                                     ;
  let authorizedCtx         ;
  let done = false;
  let settle                                       = () => {};
  const ready = new Promise                     ((resolve) => { settle = resolve; });
  try {
    inject.call(ctx, ['sessionData'], (scopeCtx) => {
      authorizedCtx = scopeCtx;
      if (!done) {
        done = true;
        settle(scopeCtx);
      }
      return () => {
        if (authorizedCtx === scopeCtx) authorizedCtx = undefined;
      };
    });
  } catch (error) {
    warning?.('sessionData 作用域授权挂载失败：回退父上下文', error);
    done = true;
    settle(undefined);
  }
  return async () => {
    if (!done) {
      await Promise.race([
        ready,
        new Promise           ((resolve) => {
          setTimeout(() => {
            if (done) {
              resolve(undefined);
              return;
            }
            warning?.('sessionData 作用域授权未就绪：回退父上下文');
            done = true;
            settle(undefined);
          }, 0);
        }),
      ]);
    }
    return authorizedCtx;
  };
}

/** 0.4.0 宿主 workingDirectory 服务面：get(session) 返回会话当前目录（含环境主目录），
 *  defaultDirectory 是无会话目录时的部署回退。旧宿主无 get 时仍回退 header.cwd/defaultDirectory。 */
                                       
                            
                                  
 

/** 解析会话工作区根：宿主 workingDirectory.get(session) 优先，其次 header.cwd，最后部署默认目录。 */
export function resolveSessionDirectory(session         , workingDirectory                                  )                     {
  const headerCwd = (session                                              )?.header?.cwd;
  let fromService         ;
  try {
    fromService = typeof workingDirectory?.get === 'function' ? workingDirectory.get(session) : undefined;
  } catch {
    fromService = undefined;
  }
  if (typeof fromService === 'string' && fromService !== '') return fromService;
  if (typeof headerCwd === 'string' && headerCwd !== '') return headerCwd;
  const fallback = workingDirectory?.defaultDirectory;
  return typeof fallback === 'string' && fallback !== '' ? fallback : undefined;
}

/** strict inject 守卫下未声明属性的 getter 会抛错；安全探测 emit 是否存在。 */
export function safeHasEmit(ctx         )          {
  try {
    return typeof (ctx                      ).emit === 'function';
  } catch {
    return false;
  }
}

export function detailString(detail         )         {
  if (detail instanceof Error) return detail.message;
  if (typeof detail === 'string') return detail;
  try {
    return JSON.stringify(detail);
  } catch {
    return String(detail);
  }
}
