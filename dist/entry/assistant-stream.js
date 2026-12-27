// The desktop consumes a sequence of attempts. Advance the saved-text cursor
// only when the corresponding session event was committed.
                                                         
import { LIVE_ECHO_PREFIXES, normalizeProse } from './turn-feedback.js';

export class AssistantStream {
           #ports                                                             ;
  #agentRef          ;
  #sessionId         ;
  #reasoningLastIndex                = null;
  prose = '';

           #warn                          ;

  constructor(ports             , warn = ports.onWarning) {
    this.#ports = ports;
    this.#warn = warn;
  }

  begin(turn        , step        , sessionId                    , agent         )       {
    this.#sessionId = sessionId;
    this.#agentRef = agent;
    this.#reasoningLastIndex = null;
    this.prose = '';
    this.#liveReasoningParts = [];
    this.#liveReasoningCommittedChars = 0;
    this.#liveProseCommitted = 0;
    this.textIndex = 0;
    this.#liveStreamOpen = true;
    this.#liveTurn = turn;
    this.#liveStep = step;
    this.#resetLiveTextGuard();
  }

  pushReasoning(index        , text        )       {
    if (this.#reasoningLastIndex !== index) {
      this.#liveReasoningParts.push(text);
      this.#reasoningLastIndex = index;
    } else {
      this.#liveReasoningParts[this.#liveReasoningParts.length - 1] += text;
    }
    this.#frameDelta('reasoning-delta', index, text);
  }

  pushText(text        )       {
    this.prose += text;
    const visible = this.#guardLiveText(text);
    if (visible) this.#frameDelta('text-delta', this.textIndex, visible);
  }

  close() {
    this.#liveStreamOpen = false;
    const reasoning = this.#liveReasoningText();
    return {
      reasoning,
      reasoningTail: reasoning.slice(this.#liveReasoningCommittedChars).trim(),
      proseTail: normalizeProse(this.prose.slice(this.#liveProseCommitted)),
    };
  }

  /** v0.3.1 实时帧状态：agent 生命周期内的 attempt 序号与帧序号（revision 逐帧 +1，
   *  契约见 dsh-api-session-controller SessionAssistantStreamAccumulator.accept）。 */
  #attemptCounter = 0;
  #frameRevision = 0;
  #frameChunkIndex = 0;
  #frameAttemptId                     = undefined;
  /** 实时帧熔断：发射抛错（无监听器异常/宿主总线异常）后本会话不再发（fail-open）。 */
  #frameBroken = false;
  /**
   * 0.6.2（第四轮）：流内实时帧的分段游标。
   *
   * 旧行为：工具在流中派发前把 attempt 以 abandoned 收束，之后**不再开新 attempt**——
   * 流中工具调用之后的思考 delta 全部被丢弃（`#frameDelta` 见不到 attemptId
   * 直接 return），而流末落盘的 assistant/message 又带着**整段**思考再出现一次。桌面端
   * 于是看到"思考链截断/重复/前后错序"。
   *
   * 新行为：派发前把"本段已流出的思考 + 正文"随工具广告一起落成一条 assistant/message
   * （committed 结算），并把游标推进；后续思考在下一个 delta 到来时惰性开新 attempt。
   * 流末消息只带**未落盘**的尾部，思考链按发生顺序完整且不重复。
   */
  #liveReasoningParts           = [];
  /** 已随 assistant/message 落盘的思考字符数（对 `parts.join('
')` 的偏移）。
   *  用字符偏移而不是段下标：同一 reasoning index 的后续 delta 会**续写最后一段**，
   *  段下标不变但内容已增长——用下标会把这部分新思考误判为"已落盘"而丢掉。 */
  #liveReasoningCommittedChars = 0;
  #liveProseCommitted = 0;
  textIndex = 0;
  #liveStreamOpen = false;
  #liveTurn = 0;
  #liveStep = 0;
  /** v0.7.5：实时正文帧内部回显过滤（按 attempt 重置；与落盘过滤同口径）。 */
  #liveTextGuardState                                    = 'undecided';
  #liveTextGuardPending = '';

  // ---------------------------------------------------------- v0.3.1 实时帧（agent/assistant-stream）

  /**
   * 思考过程实时帧（桌面端 live 显示的数据源）。契约对齐宿主两端的 fold：
   * dsh-api-session-controller SessionAssistantStreamAccumulator.accept（服务端，要求
   * revision 逐帧 +1、chunk index 逐块 +1）与客户端 ClientAssistantStream.acceptFrame
   * （start 只在无活跃 attempt 时接受）。发射异常即熔断（本会话不再发，fail-open）。
   */
  #frameEmit(frame                         )       {
    if (this.#frameBroken || this.#ports.emitHostEvent === undefined || this.#agentRef === undefined) return;
    try {
      this.#ports.emitHostEvent('agent/assistant-stream', { agent: this.#agentRef, frame });
    } catch (error) {
      this.#frameBroken = true;
      this.#warn?.('assistant-stream 实时帧发射失败（已熔断，本会话不再发）', error);
    }
  }

  /** 流开始帧：分配 attemptId（session 内唯一），index 清零。 */
  startAttempt(turn        , step        )       {
    if (this.#ports.emitHostEvent === undefined || this.#agentRef === undefined || this.#sessionId === undefined) return;
    this.#frameAttemptId = `${this.#sessionId}:${++this.#attemptCounter}`;
    this.#frameChunkIndex = 0;
    this.#frameEmit({ type: 'start', attemptId: this.#frameAttemptId, revision: ++this.#frameRevision, turn, step });
  }

  #resetLiveTextGuard()       {
    this.#liveTextGuardState = 'undecided';
    this.#liveTextGuardPending = '';
  }

  /** v0.7.5：过滤实时正文帧里的插件回执/写正文回史模板。普通正文原样透传；候选前缀
   *  先暂存到可判定为止，确认是内部回显后整段静默到本 attempt 结束，避免先显示后消失。 */
  #guardLiveText(text        )         {
    if (text === '') return '';
    if (this.#liveTextGuardState === 'suppress') return '';
    if (this.#liveTextGuardState === 'pass') {
      if (/（本步的(?:写入|代码)\/(?:代码|写入)内容/.test(text)) {
        this.#liveTextGuardState = 'suppress';
        return '';
      }
      return text;
    }
    if (/^\s+$/.test(text)) return text;
    let pending = this.#liveTextGuardPending + text;
    const trimmed = pending.replace(/^\s+/, '');
    const leading = pending.slice(0, pending.length - trimmed.length);
    pending = trimmed;
    if (pending === '') {
      this.#liveTextGuardPending = '';
      return leading;
    }
    if (LIVE_ECHO_PREFIXES.some((prefix) => pending.startsWith(prefix))) {
      this.#liveTextGuardState = 'suppress';
      this.#liveTextGuardPending = '';
      return leading;
    }
    if (LIVE_ECHO_PREFIXES.some((prefix) => prefix.startsWith(pending))) {
      this.#liveTextGuardPending = pending;
      return leading;
    }
    this.#liveTextGuardState = 'pass';
    this.#liveTextGuardPending = '';
    return leading + pending;
  }

  /** 思考 delta 帧（正文不逐帧透传：流文本是协议标记，实时显示会闪现乱码）。
   *  0.6.2（第四轮）：流中工具派发会先收束当前 attempt；后续思考 delta 到达时**惰性
   *  开新 attempt**（`start` 只在无活跃 attempt 时被客户端接受），思考链不再被截断。 */
  #frameDelta(type                                  , index        , text        )       {
    if (this.#frameAttemptId === undefined) {
      if (!this.#liveStreamOpen || this.#frameBroken) return;
      this.startAttempt(this.#liveTurn, this.#liveStep);
      if (this.#frameAttemptId === undefined) return;
    }
    this.#frameEmit({
      type: 'chunk',
      attemptId: this.#frameAttemptId,
      revision: ++this.#frameRevision,
      index: this.#frameChunkIndex++,
      time: Date.now(),
      chunk: { type, index, text },
    });
  }

  /** 流末结算帧：durable 结算已落（有 seq）才发 committed，否则 abandoned。 */
  endAttempt(settlement                                                 )       {
    if (this.#frameAttemptId === undefined) return;
    this.#frameEmit({
      type: 'end',
      attemptId: this.#frameAttemptId,
      revision: ++this.#frameRevision,
      index: this.#frameChunkIndex,
      outcome: settlement !== undefined && settlement.seq !== undefined
        ? { kind: 'committed', eventType: settlement.eventType, seq: settlement.seq }
        : { kind: 'abandoned' },
    });
    this.#frameAttemptId = undefined;
    this.#resetLiveTextGuard();
  }

  /** 0.6.2（第四轮）：思考通道全文（按块 index 分段、跨段以换行拼接）。
   *  分段只是显示/落盘形态；游标用字符偏移（见 #liveReasoningCommittedChars）。 */
  #liveReasoningText()         {
    return this.#liveReasoningParts.join('\n');
  }

  /** 0.6.2（第四轮）：当前实时 attempt 自上次落盘以来的思考/正文（不推进游标）。 */
  segment()                                        {
    if (this.#frameAttemptId === undefined) return {};
    const reasoning = this.#liveReasoningText().slice(this.#liveReasoningCommittedChars).trim();
    const text = normalizeProse(this.prose.slice(this.#liveProseCommitted));
    return {
      ...(reasoning === '' ? {} : { reasoning }),
      ...(text === '' ? {} : { text }),
    };
  }

  /** 0.6.2（第四轮）：确认本段已随 assistant/message 落盘——游标推进，流末消息不再重复。
   *  只在本段**确有内容**时推进：无 emitHostEvent 的离线/headless 路径没有实时 attempt，
   *  `segment()` 返回空对象；此时推进游标会把整段思考从流末消息里抹掉（C1b 回归）。 */
  commitSegment(live                                       )       {
    if (live.reasoning === undefined && live.text === undefined) return;
    this.#liveReasoningCommittedChars = this.#liveReasoningText().length;
    this.#liveProseCommitted = this.prose.length;
  }

  /**
   * 0.6.2（第四轮）：流中内部操作（无宿主工具调用）前的 attempt 收束。
   * 有已流出内容 → 落一条 reasoning/text 的 assistant/message 并 committed 收束；
   * 否则 abandoned（不产生空消息）。写入失败时游标不推进——内容仍由流末消息承载，不丢。
   */
  settleWithoutTool(turn        , step        )       {
    if (this.#frameAttemptId === undefined) return;
    const live = this.segment();
    if (live.reasoning === undefined && live.text === undefined) {
      this.endAttempt(undefined);
      return;
    }
    let settlement                                                                                    ;
    try {
      settlement = this.#ports.events?.assistantMessage(turn, step, live.text ?? '', {
        finish: { kind: 'stop' },
        ...(live.reasoning === undefined ? {} : { reasoning: live.reasoning }),
      });
    } catch (error) {
      this.#warn?.('流中内部操作前的 assistant 消息写入失败（fail-open，内容留给流末消息）', error);
    }
    if (settlement !== undefined && settlement.seq !== undefined) this.commitSegment(live);
    this.endAttempt(settlement);
  }
}
