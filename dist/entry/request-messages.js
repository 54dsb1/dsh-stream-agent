// Account for context usage and assemble provider messages.
                                                                   
                                                         
                                                           
                                                                                                           

/** Calibrated by provider usage downstream. A supplementary code point counts once. */
export function contentTokenWeight(content        )         {
  let units = 0;
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i);
    units += code >= 0x2e80 ? 14 : 5;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = content.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
  }
  return units / 20;
}

// Stable messages have the same object identity until a deliberate rewrite.
// Values never hold history alive. Read native replay costs on every call
// because FunctionHistory.clear() zeroes them even for old stable blocks.
const textWeights = new WeakMap                       ();

function textWeight(message               )         {
  const cached = textWeights.get(message);
  if (cached !== undefined) return cached;
  const weight = contentTokenWeight(message.content);
  if (Object.isFrozen(message)) textWeights.set(message, weight);
  return weight;
}

export function messageTokenWeight(message               )         {
  return textWeight(message) + (message.exchange?.tokens ?? 0);
}

export function promptContentTokens(messages                          )         {
  return messages.reduce((total, message) => total + textWeight(message) + (message.exchange?.tokens ?? 0), 0);
}

export function estimatePromptTokens(messages                          , extraChars = 0)         {
  return Math.ceil(promptContentTokens(messages) - 1e-8) + Math.max(0, Math.ceil(extraChars / 4));
}

/** RenderMessage → GenerateOptions.messages 线格式（loop-built 请求：首条 system 携带系统提示）。
 *  v0.4.2：assistant 消息必须携带 source（宿主 LlmRuntime.forAdapter 无防护读
 *  message.source.replayState，GitHub master 同源；缺失 = 流 error → 回合中断）。
 *  reasoning 策略（RA 契约两实值都真实生效）：
 *   · 'provider-required'（默认）= source 原样携带（含 replayState——宿主 provider 会话
 *     续传状态按宿主原样回传）；
 *   · 'drop-stale' = 保留 source 壳（宿主硬要求）、**剥离 replayState**——推理/回放状态
 *     绝不回传，请求纯文本、每请求无状态（xuxiang 等价：靠前缀单调续缓存，不靠 provider
 *     会话续传）。 */
export function toWireMessages(
  messages                          ,
  strategy                                     = 'provider-required',
  history                  , source                  ,
)                                   {
  const result                                            =[];
  for(const m of messages) {
    const pair = history && source ? history.expand(m,source) : undefined;
    if (pair && strategy === 'drop-stale') {
      for (const entry of pair) if (entry.role === 'assistant') {
        delete entry.source.replayState;
        entry.content=entry.content.filter(b=>b.type!=='reasoning');
      }
    }
    if (pair) { result.push(...pair); continue; }
    const content                           = m.media !== undefined && m.media.length > 0
      ? [
          ...(m.content === '' ? [] : [{ type: 'text'         , text: m.content }]),
          ...m.media.map((block) => ({ ...block })),
        ]
      : [{ type: 'text'         , text: m.content }];
    result.push({
    role: m.role,
    content,
    ...(m.source === undefined
      ? {}
      : {
          source: strategy === 'drop-stale' && m.source.replayState !== undefined
            ? { kind: m.source.kind, provider: m.source.provider, model: m.source.model }
            : { ...m.source },
        }),
    });
  }
  return result;
}

/**
 * 流归一化 shim（镜像 LlmRuntime.stream 的异常归一化契约，types.d.ts:456）。
 * 真实宿主路径不需要（ctx.llm.stream 已归一化）；离线直连适配器（mock）时使用。
 */
export function normalizeStreamShim(inner                                )                                  {
  let finished = false;
  async function* run()                                  {
    try {
      for await (const chunk of inner) {
        if (chunk.type === 'finish') finished = true;
        yield chunk;
      }
    } catch (error) {
      if (!finished) {
        finished = true;
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            message: error instanceof Error ? error.message : String(error),
            code: 'ADAPTER_THROWN',
          },
        };
      }
    }
  }
  return run();
}
