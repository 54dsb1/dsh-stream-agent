import { redactSecrets } from '../../kernel/security.js';
import { nextDriverSeq,                    } from '../driver/journal.js';
                                                          
                                                            
                                                                    
                                                                
                                                                           
import { executeHostCalls,                } from './tool-transport.js';
import { blockTextOf, describeToolError } from '../tool-results.js';

// Run host-native tool calls and queue their response blocks.

                        
                              
                                  
                                    
                             
                                    
                                         
 

export class NativeExecutor {
           #deps              ;

  constructor(deps              ) {
    this.#deps = deps;
  }

  /** 原生 tool_call 通道：阻塞式执行 + 结果回灌下一请求（信息型工具的即时需求）。 */
  async executeNativeCalls(
    turn        ,
    step        ,
    calls                         ,
    signal             ,
  )                {
    const { env, journal, memory, counters } = this.#deps;
    let replies                                    ;
    let failure = 'missing-result: 宿主未返回该调用的结果';
    try {
      const ads = calls.map(c => ({ id: c.id, name: c.name ?? 'unknown', arguments: c.arguments || '{}' }));
      replies = await executeHostCalls(this.#deps, turn, step, ads, { kind: 'native', signal });
    } catch (error) {
      failure = 'execute-error: ' + describeToolError(error);
      journal.record({ seq: nextDriverSeq(), kind: 'fault', fault: 'native-tool-batch-error', detail: failure });
    } finally {
      for (let i = 0; i < calls.length; i++) env.notifySettled();
    }
    if (signal.aborted || env.aborted) return;
    const blocks = calls.map(call => {
      const reply = replies?.get(call.id);
      const item = {
        callId: call.id,
        name: call.name ?? 'unknown',
        content: redactSecrets(reply ? blockTextOf(reply.result.content) : failure),
        isError: !reply || reply.result.isError === true,
      };
      this.#track(item);
      env.ports.continuity?.native(item.name, !item.isError);
      return this.#feedback(item);
    });
    counters.injectedChars += blocks.reduce((n, b) => n + b.content.length, 0);
    memory.pendingNativeBlocks.push(...blocks);
  }

  #track(r                                                    )       {
    const { journal, settings, memory } = this.#deps;
    if (r.isError) return;
    if (
      settings.values.toolIndexing.enabled &&
      r.name !== 'unknown' &&
      r.name !== 'run_code' &&
      !memory.toolIndexRevealed.has(r.name)
    ) {
      memory.toolIndexRevealed.add(r.name);
      journal.write('plugin:tf-agent/surface', { event: 'tool-index-reveal', name: r.name, via: 'native-call' });
    }
    if (r.name === 'run_code' && settings.values.effectElision) {
      memory.recordEffect({
        cmdId: r.callId,
        action: 'run_code',
        target: 'run_code',
        verify: 'pass',
      });
    }
  }

  #feedback(r                                                                     ) {
    const { journal, settings, delivery } = this.#deps;
    const capped = settings.values.nativeToolSchemasEnabled === true;
    const nativeCap = settings.values.nativeResultLimit;
    // 0.5.2：cap = 0 → 不限制（不句柄化，全文注入）。
    if (!capped || r.isError || nativeCap <= 0 || r.content.length <= nativeCap) {
      const nativeFull = `[tf-stream:tool-result callId=${r.callId} tool=${r.name}${r.isError ? ' isError=true' : ''}]\n${r.content}`;
      // v0.4.3（P0-7①）：上限内/未启用上限策略 = full（错误块如实计 full——它是实发内容）
      delivery.noteFeedback('full', nativeFull);
      return {
        role: 'user'         ,
        content: nativeFull,
      };
    }
    const observation = settings.obs.observe({
      tool: r.name,
      ok: true,
      key: `native:${r.name}:${r.callId}`,
      content: r.content,
      callId: r.callId,
    });
    const skeleton = observation.payload.kind === 'skeleton' ? observation.payload.rendered : '';
    journal.record({
      seq: nextDriverSeq(),
      kind: 'observation',
      handle: observation.handle,
      key: `native:${r.name}:${r.callId}`,
      infoGain: observation.info_gain,
      reason: `${observation.reason}:native-capped`,
    });
    const nativeCapped = `[tf-stream:tool-result callId=${r.callId} tool=${r.name}] ${r.content.length} 字符超出原生通道注入上限（${nativeCap}），已句柄化：${skeleton}\n（原文用 tf-peek handle="${observation.handle ?? ''}" from_line=.. to_line=.. 取回）`;
    // v0.4.3（P0-7①）：超限句柄化 = handle
    delivery.noteFeedback('handle', nativeCapped);
    return {
      role: 'user'         ,
      content: nativeCapped,
    };
  }
}
