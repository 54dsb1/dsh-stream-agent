// Convert host session events and preserve user attachments.
                                                                           
import { detailString } from './host-capabilities.js';
                                                                                    
import { normalizeProse, visibleAssistantProse } from './turn-feedback.js';
import { randomUUID } from 'node:crypto';

// ---------------------------------------------------------------------------
// 会话事件写入器（真实宿主路径；形状镜像内建 loop 的 append 调用）
// ---------------------------------------------------------------------------

/**
 * 会话日志 assistant 消息的 model source（v0.4.1-beta.2 修复，与 0.3.2 同一套）。
 * 宿主校验器（dsh-session assertMessageEventShape → hasProviderModel）要求
 * `source = {kind:'model', provider:<非空字符串>, model:<非空字符串>}`；缺 provider/model
 * 的日志在读取时抛 `message must have model source`，整条会话被判 corrupt——桌面端
 * 表现为"历史加载失败"。0.4.1-beta.1 及更早版本只写了 `{kind:'model'}`，本类型把实时
 * provider/model 带进写入路径（applySelection 换模后随动）。
 */
/** v0.4.2：assistant 消息的宿主来源（会话日志 source 与请求装配的 RenderMessage.source
 *  共用）。kind 固定 'model'（宿主 forAdapter/validateReplay 都先读 source.kind）。 */
                                  
                
                   
                
 

/**
 * 从 duck-typed Session 构造 TurnEventWriter。
 * 事件形状对照：turn/start {turn}（:731）、step/start {turn,step}（:757）、
 * step/end {turn,step}（:781）、turn/end {turn,reason}（:819）、
 * assistant/message {turn,step,message,usage?,stream}（:949，surfaceOp:'append'）、
 * assistant/attempt {turn,step,stream}（:924）。assistant message 形状镜像
 * dsh-llm createAssistantMessage（lib/types/message.js:64-73）：{id, role:'assistant',
 * content:[{type:'text',text}], source:{kind:'model', provider, model}}（探针 C 实测可写）。
 *
 * v0.4.1-beta.2：modelInfo 在**写入时**调用（不缓存）——applySelection 运行时换模后随动；
 * 缺省（离线/无模型路由信息）时 provider/model 落 'unknown'，保证日志形状仍可通过
 * 宿主校验（空字符串同样会被 hasProviderModel 拒绝）。
 */
/**
 * 读取既有会话事件中已出现的最大 turn（turn/start 或 turn/end）。
 * 续写会话时驱动器必须从该值+1 继续写 turn/start/end；否则在已结束的 turn 后再写
 * turn=1 会被宿主 v4 校验判 corrupt：`turn/start does not open the expected turn`。
 */
export function lastRecordedTurn(session         )         {
  const s = session     
                                                           
                                
               ;
  let events                     = [];
  if (typeof s?.snapshotEvents === 'function') {
    try { events = s.snapshotEvents(0) ?? []; } catch { events = []; }
  } else if (Array.isArray(s?.events)) {
    events = s.events;
  }
  let last = 0;
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue;
    const e = event                                                 ;
    if (e.type !== 'turn/start' && e.type !== 'turn/end') continue;
    const turn = e.data?.turn;
    if (typeof turn === 'number' && Number.isSafeInteger(turn) && turn > last) last = turn;
  }
  return last;
}

export function createSessionEventWriter(session         , modelInfo                                    )                              {
  const s = session                                                                                     ;
  if (s === undefined || typeof s.append !== 'function') return undefined;
  const append = (type        , data         , opts          )       => {
    s.append (type, data, opts);
  };
  /** v0.3.1：带结算信息的 append（seq 供 assistant-stream end 帧配对）。 */
  let settledKey = '', settledText = '', lastText = '';
  let lastRequestContextKey = '';
  /** 宿主 usage 投影只读最后一条 usage raw chunk（assistant/attempt 无顶层 usage 字段）；
   *  全零样本是中止/空流的占位，不能覆盖 contextPressure 的最后有效样本。 */
  const meaningfulUsage = (usage                                                                                                                ) => {
    if (usage === undefined) return undefined;
    const total = usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
    return total > 0 ? usage : undefined;
  };
  const usageStream = (usage                                                                                                                )            => {
    const meaningful = meaningfulUsage(usage);
    if (meaningful === undefined) return [];
    return [{ type: 'chunk', time: Date.now(), chunk: { type: 'usage', usage: meaningful } }];
  };
  const appendSettling = (type                                           , data         , opts          )                                                                         => {
    const appended = s.append (type, data, opts)                                                ;
    const seq = typeof appended === 'number' ? appended : appended?.seq;
    if (type === 'assistant/message') {
      const row = data                                                                                                    ;
      const text = row.message.content.filter(block => block.type === 'text').map(block => block.text).join('');
      if (!row.interrupted && text) {
        const key = row.turn + '/' + row.step;
        if (key !== settledKey) { settledKey = key; settledText = ''; }
        settledText += text;
        lastText = text;
      }
    }
    return { eventType: type, ...(typeof seq === 'number' ? {seq} : {}) };
  };
  return {
    turnStart(turn) {
      append('turn/start', { turn });
    },
    stepStart(turn, step) {
      append('step/start', { turn, step });
    },
    requestContext(context) {
      const key = `${context.provider}\u0000${context.model}\u0000${context.contextWindow ?? ''}`;
      if (key === lastRequestContextKey) return;
      append('request/context', {
        provider: context.provider,
        model: context.model,
        ...(context.contextWindow === undefined ? {} : { contextWindow: context.contextWindow }),
      });
      lastRequestContextKey = key;
    },
    assistantMessage(turn, step, text, info) {
      const visibleText = visibleAssistantProse(text);
      const reportedUsage = meaningfulUsage(info.usage);
      const usageField = reportedUsage === undefined ? {} : { usage: reportedUsage };
      const streamField = reportedUsage === undefined ? [] : usageStream(reportedUsage);
      const toolCalls = info.toolCalls ?? [];
      const reasoning = info.reasoning;
      if (info.finish.kind === 'error' || info.finish.kind === 'aborted') {
        if (visibleText.length > 0 || reasoning?.trim()) {
          // 中断但有部分正文：assistant/message + interrupted（镜像内建 :891-905）
          return appendSettling('assistant/message', {
            turn, step,
            message: makeAssistantMessage(visibleText, [], reasoning, modelInfo?.()),
            interrupted: true,
            ...usageField,
            stream: [],
          }, { surfaceOp: 'append' });
        }
        return appendSettling('assistant/attempt', { turn, step, stream: streamField });
      }
      if (visibleText.length === 0 && toolCalls.length === 0) {
        // 成功终止、无文本也无原生调用：先看**思考块**是否为空，再决定空内容分支。
        // 0.5.4（P4 推理连续性）：内建 :906-915 的"空内容 → attempt"判据是**整条 content
        // 为空**（内建把 reasoning 也算进 content）；本插件 reasoning 是独立参数，只按
        // prose 判空会把"只思考、然后只发 tf-* 命令"的步骤（最常见形态：命令被 parser
        // 抽走后 prose 为空）整块抹掉思考——桌面端思考区空白、回放无据，正是"工具回环
        // 打断/弱化思考"的一种。思考非空 → 落 assistant/message（content=[reasoning]，
        // 形状仍是"content 非空数组 + model source"，过宿主 assertMessageEventShape）。
        if (reasoning !== undefined && reasoning.trim() !== '') {
          return appendSettling('assistant/message', {
            turn, step,
            message: makeAssistantMessage('', [], reasoning, modelInfo?.()),
            ...usageField,
            stream: [],
          }, { surfaceOp: 'append' });
        }
        // 真的空内容（无正文/无思考/无调用）：assistant/attempt（镜像内建 :906-915）；
        // 但 usage 必须随 stream 落盘，否则宿主 tokenUsage/contextPressure 会漏记这一步。
        return appendSettling('assistant/attempt', { turn, step, stream: streamField });
      }
      return appendSettling('assistant/message', {
        turn, step,
        message: makeAssistantMessage(visibleText, toolCalls, reasoning, modelInfo?.()),
        ...usageField,
        stream: [],
      }, { surfaceOp: 'append' });
    },
    advertiseToolCalls(turn, step, calls, extra) {
      if (calls.length === 0) return undefined;
      // v0.3.0：v4 会话格式的工具生命周期广告。形状 = 内建 loop 的 assistant/message
      // （content 里的 tool-call 块），arguments 必须与随后 tool/call 里的字符串逐字节相同
      // （宿主校验器用严格相等比对 name/arguments）。
      // 0.6.2（第四轮）：同一条消息承载本工具调用之前已流出的思考与正文——实时 attempt
      // 以 committed 收束后，桌面端思考链按发生顺序完整可见（不再"广告前 abandoned、
      // 之后的思考丢弃、流末整段重发"）。
      const reasoning = extra?.reasoning;
      const text = visibleAssistantProse(extra?.text ?? '');
      return appendSettling('assistant/message', {
        turn, step,
        message: makeAssistantMessage(text, calls, reasoning, modelInfo?.()),
        stream: [],
      }, { surfaceOp: 'append' });
    },
    repairToolCall(turn, step, callId) {
      // v0.3.0：派发异常后的生命周期闭合。先读会话快照确认事实，已有 result 就什么都不写
      // （重复 result 会让日志再次 corrupt）。
      const snap = (s                                                              ).snapshotEvents;
      const events = typeof snap === 'function' ? snap.call(s) : [];
      let started = false;
      let settled = false;
      for (const event of events) {
        const e = event                                                                                       ;
        if (e.type === 'tool/call' && e.data?.callId === callId) started = true;
        if (e.type === 'tool/result' && e.data?.message?.toolCallId === callId) settled = true;
      }
      if (settled) return;
      if (started) {
        append('tool/result', {
          turn, step,
          message: {
            id: `tool-result-${callId}-${randomUUID()}`,
            role: 'tool',
            source: { kind: 'tool', callId },
            toolCallId: callId,
            isError: true,
            content: [{ type: 'text', text: 'Error: tool call ended without a recorded result（插件在派发异常后补写的闭合结果）' }],
          },
        }, { surfaceOp: 'append' });
        return;
      }
      // 未开始：宿主 v4 校验唯一接受的形状（notStartedRepair：id 前缀 / 固定正文 /
      // error.name=ToolNotStartedError + code=TOOL_NOT_STARTED / 无 sourceEventSeqs）。
      append('tool/result', {
        turn, step,
        message: {
          id: `interrupted-tool-result-${callId}-0`,
          role: 'tool',
          source: { kind: 'tool', callId },
          toolCallId: callId,
          isError: true,
          content: [{ type: 'text', text: 'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.' }],
        },
        error: { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' },
      }, { surfaceOp: 'append' });
    },
    stepEnd(turn, step) {
      append('step/end', { turn, step });
    },
    turnEnd(turn, reason) {
      append('turn/end', { turn, reason });
    },
    finalAnswer(turn, step, text) {
      const visibleText = visibleAssistantProse(text);
      if (visibleText === '') return;
      if (settledKey === turn + '/' + step && [lastText, settledText].some(t => normalizeProse(t) === normalizeProse(visibleText))) return;
      append('assistant/message', {
        turn, step,
        message: makeAssistantMessage(visibleText, [], undefined, modelInfo?.()),
        stream: [],
      }, { surfaceOp: 'append' });
    },
    toolLog(turn, step) {
      return { turn, step };
    },
  };
}

                                                                                                                                                                       

/**
 * 构造 assistant 消息（形状镜像 dsh-llm createAssistantMessage，lib/types/message.js:64-73）。
 * v0.4.1-beta.2：source 必须携带非空 provider/model（宿主 hasProviderModel 校验，缺了整条日志
 * 判 corrupt）；写入方未提供或为空串时落 'unknown'——日志保持可加载，不谎报模型。
 */
function makeAssistantMessage(text        , toolCalls                                   = [], reasoning         , modelInfo                  )                                                                                                                                  {
  const content                          = [];
  // v0.3.1：reasoning 块在首位（镜像内建 BlockAssembler 的流序：思考先于正文）。
  if (reasoning !== undefined && reasoning.trim() !== '') content.push({ type: 'reasoning', text: reasoning });
  if (text.length > 0) content.push({ type: 'text', text });
  for (const call of toolCalls) content.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments });
  const provider = modelInfo?.provider !== undefined && modelInfo.provider !== '' ? modelInfo.provider : 'unknown';
  const model = modelInfo?.model !== undefined && modelInfo.model !== '' ? modelInfo.model : 'unknown';
  return {
    id: randomUUID(),
    role: 'assistant',
    content,
    source: { kind: 'model', provider, model },
  };
}

/**
 * 把宿主 UserMessage.content 拆成文本镜像 + 非文本块（图片/文件）。
 * 宿主 admitPromptContent 后图片是 {type:'image', attachment}，文件是 {type:'file', attachment}；
 * 文本块沿用原有 '\n' 拼接口径。只含图片/文件（无文本）的消息也是合法用户输入。
 */
export function extractUserMessageContent(content         )                                              {
  if (typeof content === 'string') return { text: content, media: [] };
  if (!Array.isArray(content)) return { text: '', media: [] };
  const textParts           = [];
  const media                     = [];
  for (const raw of content) {
    if (typeof raw === 'string') { textParts.push(raw); continue; }
    if (raw === null || typeof raw !== 'object') continue;
    const block = raw                           ;
    if ((block.type === undefined || block.type === 'text') && typeof block.text === 'string') {
      textParts.push(block.text);
      continue;
    }
    if ((block.type === 'image' || block.type === 'file') && block.attachment !== undefined && block.attachment !== null) {
      media.push({
        type: block.type,
        attachment: block.attachment,
        ...(block.type === 'image' && block.offloaded === true ? { offloaded: true          } : {}),
      });
    }
  }
  return { text: textParts.join('\n'), media };
}

/** 诊断追踪（STREAM_LOOP_DEBUG=1 时向 stderr 打里程碑；生产默认关闭，不产生噪音）。 */
export function debugTrace(milestone        , detail          )       {
  if (process.env.STREAM_LOOP_DEBUG !== '1') return;
  console.error(`[stream-loop:debug] ${milestone}${detail === undefined ? '' : ` :: ${detailString(detail)}`}`);
}

// The host projects the active branch, compacted ranges and attachment
// offloads. Reading the raw event log instead would resurrect hidden messages.
// Only restore conversation content. Tools, replay signatures, temporary
// runtime samples and agent instructions have separate lifecycles.
export function conversationHistory(session         )                  {
  const host = session                                                         ;
  if (typeof host?.deriveMessages !== 'function') return [];
  const history                  = [];
  for (const item of host.deriveMessages()) {
    if (!item || typeof item !== 'object') continue;
    const { role, source, content } = item     
                                                                                                                                
     ;
    if (role === 'user') {
      // DSH supplies an agent's original assignment as a labelled relay,
      // sometimes its only user-role input. Preserve it as history only.
      const relay = (source?.kind === 'agent-message' || source?.kind === 'subagent-settled') &&
        typeof source.senderSessionId === 'string' && source.senderSessionId.length > 0;
      if (!relay && source?.kind !== 'user' && source?.kind !== 'compact-checkpoint') continue;
      const { text, media } = extractUserMessageContent(content);
      if (text || media.length) history.push({ role, content: text, ...(media.length ? { media } : {}) });
    } else if (role === 'assistant' && source?.kind === 'model') {
      const text = extractUserMessageContent(content).text;
      if (!text.trim()) continue;
      history.push({ role, content: text, source: {
        kind: 'model', provider: source.provider || 'unknown', model: source.model || 'unknown',
      } });
    }
  }
  return history;
}
