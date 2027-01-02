import { ShellPreparation } from '../session/shell-preparation.js';
import { NativeRead } from './native-read.js';
import { StreamShell } from './stream-shell.js';
import { programCalls, programRejection } from '../session/program-step.js';
import { FUNCTION_TOOLS, HISTORY_TOOLS, functionStep, parseFunctions } from '../../kernel/function-tools.js';
import { limitOf } from '../../kernel/limits.js';
import { TfStreamParser,                } from '../../kernel/parser.js';
import { repetitiveReasoning } from '../../kernel/progress.js';
                                                            
                                                                       
import { nextDriverSeq,                    } from '../driver/journal.js';
import { DSML_RUNAWAY_ABORT_CHARS } from '../driver/policy.js';
                                                          
                                                            
             
            
            
            
                 
                    
               
                            
                                                                     
import { NativeFeedback } from '../native-feedback.js';
import { toWireMessages } from '../request-messages.js';
import { debugTrace } from '../session-events.js';
import { RequestUsage, StreamBlocks } from '../stream-blocks.js';
                                                                                          
                                                              
                                                           
import { REASONING_CHANNEL_NUDGE } from '../turn-feedback.js';
                                                              
import { StreamReader } from './stream-reader.js';
import { StreamProbes } from './stream-probes.js';

class ResponseState {
           usage = new RequestUsage();
           blocks = new StreamBlocks();
  nativeRead             ;
  shellPreparation                   ;
  readSignal              ;
  reasoningChars = 0;
  replayState         ;
  finish                          = null;
  dsmlRunaway = false;
  // Only an entire, standalone legacy command reply can substitute for a
  // function call. Once ordinary text starts, never parse tags in this reply.
  legacyCandidate                = '';
}

// Stream one model response. Account for usage, route text and native tool calls, release the stream.

                        
                              
                                  
                                    
                             
                            
                            
                                    
                                       
                                  
                                       
                            
                                       
 

export class ModelStream {
  #autoCommandNumber = 0;

           #deps              ;

  constructor(deps              ) {
    this.#deps = deps;
  }

  // ------------------------------------------------------------------ 流消费

  /** 诊断探针：会话对象的事件账面（内存事件数/末尾 seq）。 */
  #sessionProbe()          {
    const { env } = this.#deps;
    const session = (
      env.agentRef   
                                                                                                   
                   
    )?.session;
    if (session === undefined || typeof session.snapshotEvents !== 'function') return 'no-session-probe';
    try {
      const all = session.snapshotEvents(0) ?? [];
      const last = all[all.length - 1];
      return {
        count: all.length,
        lastSeq: last?.seq,
        lastType: last?.type,
        types: all.slice(-6).map(e => `${e.type ?? '?'}#${e.seq ?? '?'}`),
      };
    } catch (error) {
      return `probe-error: ${String(error)}`;
    }
  }

  async consumeStream(
    turn        ,
    step        ,
    messages                          ,
  )           
                             
                                                                        
                                                                                                                   
                                                                    
                           
                           
                         
                                                           
                                                                     
                         
     {
    const { env, settings, dispatch, frame, round } = this.#deps;
    frame.begin();
    dispatch.queue.beginStream();
    round.truncation = null;
    env.live.begin(turn, step, env.sessionId, env.agentRef);
    if (settings.values.provider === '' || settings.values.model === '') {
      // 无模型路由（桌面端未选择模型且无默认）：失败注入引导，不静默烧流
      env.live.close();
      return {
        finish: {
          kind: 'error'         ,
          message: '未解析到可用模型路由（provider/model 为空）：请先在界面选择模型后重试',
          code: 'NO_MODEL_ROUTE',
        },
        usage: null,
        reasoningChars: 0,
        dsmlRunaway: false,
      };
    }
    const parser = new TfStreamParser({
      branchPrewrite: settings.values.branchPrewrite.enabled,
      // 解析器每步新建，幂等表跨步存在。匿名调用不能误命中上步的 cmd1。
      nextAutoId: () => {
        let id        ;
        do {
          id = 'cmd' + ++this.#autoCommandNumber;
        } while (dispatch.commands.has(id));
        return id;
      },
    });
    const functions = settings.usingFunctions();
    const response = new ResponseState();
    const bindings = settings.probeTools();
    if (functions && settings.source.streamProbes === 'native' && settings.program?.sdk && settings.program.projection) {
      response.nativeRead = new NativeRead(settings.program.sdk, settings.program.projection.tools, env.workspaceRoot);
    }
    if (settings.shellMarker) {
      frame.shell = new StreamShell(settings.shellMarker, turn, step, (channel, index, text) => {
        if (channel === 'reasoning') env.live.pushReasoning(index, text);
        else { env.live.textIndex = index; env.live.pushText(text); }
      }, command => {
        if (!env.aborted) this.#deps.dispatcher.handleParserEvent({type:'command',command},turn,step);
      });
    } else if (bindings.length) frame.probes = new StreamProbes(bindings, turn, step, settings.source.streamProbes === 'adaptive');
    const reader = new StreamReader(env.commandSignal(), {
      firstTokenMs: settings.values.streamFirstTokenTimeoutMs,
      idleMs: settings.values.streamIdleTimeoutMs,
      warn: this.#deps.journal.warn,
    });
    response.readSignal = reader.signal;
    let markedContent = false;
    let requestedMaxTokens = 0;
    try {
      const options = this.#wireOptions(messages, functions, reader.signal);
      requestedMaxTokens = options.maxTokens ?? 0;
      const stream = this.#start(turn, step, messages.length, options);
      await reader.read(stream, chunk => {
        if (!markedContent && reader.firstContentMs !== undefined) {
          env.diagnostics.content();
          markedContent = true;
        }
        this.#accept(turn, step, chunk, response, parser, functions);
        if (response.dsmlRunaway) reader.abort('dsml-runaway-abort');
      });
    } catch (error) {
      response.finish ??= {
        kind: 'error',
        code: 'ADAPTER_THROWN',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    response.readSignal = undefined;
    const finish = this.#finishReason(reader, response);
    const streamEnd = performance.now();
    const streamMs = reader.elapsedMs;
    env.diagnostics.stream(streamMs);
    this.#recordSpeed(response.usage, streamMs, reader.firstContentMs);
    debugTrace('stream.finish', finish);
    frame.probes?.close();
    frame.shell?.end(!env.aborted && finish.kind === 'stop' && !response.blocks.invalid && !response.blocks.calls().length);
    if (frame.shell?.invalid || (frame.shell && finish.kind === 'tool-calls')) frame.invalidInvoke = true;
    const actions = frame.streamResults;
    if (actions?.size) {
      const overlap = actions.overlap;
      const settled = frame.stepCommandIds.filter(id => actions.owns(id) &&
        ['ok', 'failed'].includes(dispatch.commands.get(id)?.status ?? '')).length;
      await this.#deps.dispatcher.drain(step);
      this.#deps.journal.write('plugin:tf-agent/note', {
        note: frame.shell ? 'stream-shell' : 'stream-probes', turn, step, count: actions.size, settled, ...overlap,
        waitMs: Math.max(0, reader.elapsedMs - streamMs),
      });
    }
    const natives = this.#completeCalls(turn, step, parser, functions, response, finish);
    const prepared = response.shellPreparation?.summary(streamEnd);
    if (prepared) this.#deps.journal.write('plugin:tf-agent/note', {
      note: 'shell-preparation', turn, step, ...prepared, accepted: !!frame.functionStep,
    });
    const repetitive = this.#report(
      turn,
      step,
      response,
      finish,
      streamMs,
      reader.firstContentMs,
      requestedMaxTokens,
      natives,
    );
    settings.captureNotes(turn, step);
    if (natives.length && !env.aborted) {
      if (finish.kind === 'stop' || finish.kind === 'tool-calls') {
        // The stream timeout no longer applies but cancellation still belongs to this turn.
        await this.#deps.nativeCalls.executeNativeCalls(turn, step, natives, env.commandSignal());
      } else {
        this.#deps.journal.record({
          seq: nextDriverSeq(),
          kind: 'fault',
          fault: 'native-calls-discarded',
          detail: `finish=${finish.kind} calls=${natives.length}`,
        });
      }
    }
    return {
      finish,
      beforeContent: reader.firstContentMs === undefined && !response.blocks.callCount && !response.blocks.invalid &&
        !response.usage.totals?.outputTokens && !response.usage.totals?.inputTokens,
      usage: response.usage.totals,
      reasoningChars: response.reasoningChars,
      repetitive,
      nativeWindow: response.nativeRead && { read: response.nativeRead, streamEnd },
      dsmlRunaway: response.dsmlRunaway,
    };
  }

  #wireOptions(messages                          , functions         , signal             )                       {
    const { env, settings, timeline, hints } = this.#deps;
    const effLimits = settings.limitsFor(settings.values.channel, settings.values.tier);
    const wireMaxTokens = limitOf(effLimits, 'maxTokens');
    const wireThinkingBudget = limitOf(effLimits, 'thinkingBudget');
    const wireStreamUsage = limitOf(effLimits, 'streamUsage');
    const wireMaxRetries = limitOf(effLimits, 'maxRetries');
    const wireRetryBackoffMs = limitOf(effLimits, 'retryBackoffMs');
    const rawWireTools = settings.program ? (functions ? settings.program.projection?.tools ?? settings.program.tools : undefined) : functions
      ? (settings.withHistory ? HISTORY_TOOLS : FUNCTION_TOOLS)
      : settings.values.assemblyPolicy === 'plan'
        ? timeline.lastPlan === null || timeline.lastPlan.tools === null
          ? undefined
          : timeline.lastPlan.tools
        : settings.values.nativeTools &&
            settings.currentSurface !== undefined &&
            settings.currentSurface.schemas.length > 0
          ? settings.currentSurface.schemas
          : undefined;
    // 0.5.4-P8 批次二（H2-⑦）：工具定义按需展开（nativeTools 通道；默认关 = 逐字节现状）。
    // plan 投影模式不套用——它的声明面本就 ≤7 名（RA-3），索引无增益。
    const wireTools =
      functions || rawWireTools === undefined || settings.values.assemblyPolicy === 'plan'
        ? rawWireTools
        : (hints.toolIndexForWire(rawWireTools).tools                       );
    const wireThinkingMode = settings.values.thinkingMode;
    // xuxiang 默认 reasoning_effort='high'：思考开启且用户未显式给 effort 时补默认。
    const wireEffort = settings.values.reasoningEffort ?? (wireThinkingMode === 'enabled' ? 'high' : undefined);
    return {
      provider: settings.values.provider,
      model: settings.values.model,
      reasoningEffort: wireEffort,
      // 推理回传策略：drop-stale 剥离 replayState（回放状态不回传），provider-required 原样。
      messages: toWireMessages(
        messages,
        settings.values.reasoningStrategy,
        functions ? settings.functionHistory : undefined,
        settings.modelSource(),
      ),
      ...(wireTools === undefined ? {} : { tools: wireTools, toolChoice: 'auto'          }),
      ...(wireMaxTokens > 0 ? { maxTokens: wireMaxTokens } : {}),
      ...(wireStreamUsage === 1 ? { streamOptions: { includeUsage: true } } : {}),
      ...(wireThinkingMode === 'disabled' && wireThinkingBudget === 0
        ? {}
        : {
            thinking: {
              mode: wireThinkingMode,
              ...(wireThinkingBudget > 0 ? { budgetTokens: wireThinkingBudget } : {}),
            },
          }),
      ...(wireMaxRetries > 0 ? { maxRetries: wireMaxRetries } : {}),
      ...(wireRetryBackoffMs > 0 ? { retryBackoffMs: wireRetryBackoffMs } : {}),
      // 0.6.1 审计 P2：取消必须传导到本次请求——旧实现只挂本流内部 controller，
      // turn cancel 发生在 surface.resolve 期间时仍会发出一次完整 LLM 请求（纯计费）。
      signal,
      sessionId: env.sessionId,
    };
  }

  #start(turn        , step        , count        , wireOptions                      ) {
    const { env, settings, memory, counters } = this.#deps;
    if (env.aborted) throw new DOMException('turn cancelled before request', 'AbortError');
    counters.requestCount += 1;
    memory.taskRequestCount += 1;
    env.diagnostics.request();
    const stream = env.ports.stream(wireOptions);
    if (process.env.STREAM_LOOP_DEBUG === '1')
      debugTrace('stream.call', {
        turn,
        step,
        provider: settings.values.provider,
        model: settings.values.model,
        messages: count,
        sessionProbe: this.#sessionProbe(),
      });
    env.live.startAttempt(turn, step);
    return stream;
  }

  #accept(
    turn        ,
    step        ,
    chunk                 ,
    response               ,
    parser                ,
    functions         ,
  )       {
    const { journal, counters } = this.#deps;
    const { blocks, usage } = response;
    const probes = this.#deps.frame.probes;
    if (probes && !this.#deps.env.aborted &&
        (chunk.type === 'tool-call-delta' || (chunk.type === 'block-end' && chunk.block.type === 'tool-call'))) {
      probes.beforeNative(cmd => this.#startProbe(turn, step, cmd));
    } else if (chunk.type === 'text-delta' || chunk.type === 'finish' ||
        (chunk.type === 'block-end' && chunk.block.type !== 'reasoning')) probes?.close();
    switch (chunk.type) {
      case 'text-delta':
        blocks.appendText(chunk.index, chunk.text);
        this.#text(turn, step, chunk.index, chunk.text, parser, response, functions);
        break;
      case 'reasoning-delta':
        blocks.appendReasoning(chunk.index, chunk.text);
        response.reasoningChars += chunk.text.length;
        this.#reasoning(turn, step, chunk, functions);
        break;
      case 'tool-call-delta':
        blocks.add(chunk, functions);
        break;
      case 'block-end':
        if (chunk.block.type === 'text' && typeof chunk.block.text === 'string') {
          const tail = blocks.endText(chunk.index, chunk.block.text, journal.warn);
          if (tail) this.#text(turn, step, chunk.index, tail, parser, response, functions);
          this.#deps.frame.shell?.endBlock('text', chunk.index, blocks.matchesText(chunk.index, chunk.block.text));
        } else {
          blocks.add(chunk, functions);
          if (chunk.block.type === 'reasoning' && typeof chunk.block.text === 'string') {
            const tail = blocks.endReasoning(chunk.index, chunk.block.text);
            if (tail) {
              response.reasoningChars += tail.length;
              this.#reasoning(turn, step, { type: 'reasoning-delta', index: chunk.index, text: tail }, functions);
            }
            this.#deps.frame.shell?.endBlock('reasoning', chunk.index, blocks.matchesReasoning(chunk.index, chunk.block.text));
            if (!this.#deps.env.aborted && blocks.matchesReasoning(chunk.index, chunk.block.text)) {
              this.#deps.frame.probes?.endBlock(chunk.index, cmd => this.#startProbe(turn, step, cmd));
            }
          }
        }
        break;
      case 'usage':
        usage.add(chunk.usage, counters.usage);
        journal.record({
          seq: nextDriverSeq(),
          kind: 'usage',
          turn,
          inputTokens: chunk.usage.inputTokens,
          outputTokens: chunk.usage.outputTokens,
          ...(chunk.usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: chunk.usage.cacheReadTokens }),
          ...(chunk.usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: chunk.usage.cacheWriteTokens }),
        });
        break;
      case 'finish':
        response.finish = chunk.reason;
        if (functions) response.replayState = chunk.replayState;
        break;
    }
    const read = response.nativeRead;
    if (!read || response.finish || blocks.invalid || this.#deps.env.aborted) return;
    if (chunk.type === 'tool-call-delta') {
      // Avoid concatenating or parsing every partial JSON buffer.
      if (!chunk.argumentsDelta.trimEnd().endsWith('}')) return;
    } else if (chunk.type !== 'block-end' || chunk.block.type !== 'tool-call') return;
    const item = blocks.callAt(chunk.index);
    if (item?.name === 'streambash' && blocks.callCount <= 16) {
      const tools = this.#deps.settings.program?.projection?.tools;
      if (tools) (response.shellPreparation ??= new ShellPreparation(tools)).prepare(item);
    }
    this.#advanceRead(response, turn, step, chunk.type === 'tool-call-delta' ? 'delta' : 'block');
  }

  #advanceRead(response               , turn        , step        , phase                               ) {
    const { dispatch, dispatcher, frame, env } = this.#deps;
    const { nativeRead: read, blocks } = response;
    if (!read || !response.readSignal || response.readSignal.aborted || response.finish ||
        env.aborted || env.turnNumber !== turn || blocks.invalid || blocks.callCount > 16 ||
        frame.stepCommandIds.some(id => !read.owns(id))) return;
    const next = read.advance(blocks.calls(), phase, id => dispatch.commands.get(id)?.status);
    if (!next) return;
    dispatcher.handleParserEvent({ type: 'command', command: next.cmd }, turn, step);
    dispatcher.afterActive(() => this.#advanceRead(response, turn, step, 'settled'));
  }

  #text(
    turn        ,
    step        ,
    index        ,
    text        ,
    parser                ,
    response               ,
    functions         ,
  )       {
    const { env, journal, dispatcher } = this.#deps;
    if (this.#deps.frame.shell) {
      this.#deps.frame.shell.feed('text', index, text);
      return;
    }
    env.live.textIndex = index;
    if (functions) {
      if (response.legacyCandidate === null) {
        env.live.pushText(text);
        return;
      }
      const pending = response.legacyCandidate + text;
      const start = pending.trimStart();
      if ('<tf-'.startsWith(start) || start.startsWith('<tf-')) {
        response.legacyCandidate = pending;
      } else {
        response.legacyCandidate = null;
        env.live.pushText(pending);
      }
      return;
    }
    for (const event of parser.feed(text)) dispatcher.handleParserEvent(event, turn, step);
    const pendingDsml = parser.pendingDsmlChars();
    if (pendingDsml <= DSML_RUNAWAY_ABORT_CHARS || parser.pendingDsmlKnownCommand()) return;
    response.dsmlRunaway = true;
    response.finish = {
      kind: 'aborted',
      message: `dsml-runaway-abort：未闭合 DSML invoke ${pendingDsml} 字符`,
      code: 'DSML_RUNAWAY',
    };
    journal.record({
      seq: nextDriverSeq(),
      kind: 'fault',
      fault: 'dsml-runaway-abort',
      detail: `未闭合 DSML invoke 超过 ${DSML_RUNAWAY_ABORT_CHARS} 字符（${pendingDsml}）→ 中止本请求，改用 tf-* 标签纠正`,
    });
    journal.write('plugin:tf-agent/fault', {
      fault: 'dsml-runaway-abort',
      chars: pendingDsml,
      threshold: DSML_RUNAWAY_ABORT_CHARS,
      turn,
      step,
    });
  }

  #reasoning(
    turn        ,
    step        ,
    chunk                                                       ,
    functions         ,
  )       {
    const { env, journal, round } = this.#deps;
    if (this.#deps.frame.shell) {
      this.#deps.frame.shell.feed('reasoning', chunk.index, chunk.text);
      return;
    }
    if (!round.reasoningHit) {
      const probe = round.reasoningProbeTail + chunk.text;
      // 0.6.3（R54）：判据收窄到**真命令名**（旧判据只要出现 `<tf-` 就报——模型在思考里
      // 讨论协议写法、或读 xlsx 的 `<c r="G10">` 时会误命中，纠正块恰好落在最贵那一步之前）。
      // 台账仍记事实，但不为"想到了协议"注入噪声。
      if (
        /<tf-(final|write|edit|append|read|grep|glob|bash|peek|code|plan|call|ask|skill|changes|diff|revert|batch|verify|mv|rm|mkdir|stat|yield)\b/.test(
          probe,
        )
      ) {
        round.reasoningHit = true;
        env.repairs.set(
          'reasoning',
          functions
            ? 'Tool text in reasoning did not run. Use the provided functions for actions.'
            : REASONING_CHANNEL_NUDGE,
        );
        journal.record({
          seq: nextDriverSeq(),
          kind: 'fault',
          fault: 'protocol-error:reasoning-channel',
          detail: 'reasoning-delta 命中 <tf-：思考通道不解析命令（0 执行），注入一次纠正',
        });
        journal.write('plugin:tf-agent/fault', { fault: 'protocol-error:reasoning-channel', turn, step });
      }
      round.reasoningProbeTail = probe.slice(-24);
    }
    env.live.pushReasoning(chunk.index, chunk.text);
    if (!env.aborted) this.#deps.frame.probes?.feed(chunk.index, chunk.text, cmd => this.#startProbe(turn, step, cmd));
  }

  #startProbe(turn        , step        , command           )       {
    const { dispatch, dispatcher, journal } = this.#deps;
    if (dispatch.commands.has(command.id)) return;
    dispatcher.handleParserEvent({ type: 'command', command }, turn, step);
    journal.write('plugin:tf-agent/note', { note: 'stream-probe-start', turn, step, cmdId: command.id });
  }

  #finishReason(reader              , response               )                   {
    const { env, journal } = this.#deps;
    if (env.aborted) return { kind: 'aborted', message: 'turn cancelled' };
    if (reader.timeoutDetail) return { kind: 'error', code: 'STREAM_TIMEOUT', message: reader.timeoutDetail };
    if (response.finish) return response.finish;
    journal.warn('流未以 finish chunk 终止（按契约这是异常，已归一为 error）');
    return { kind: 'error', message: 'stream ended without a finish chunk', code: 'NO_FINISH' };
  }

  #recordSpeed(usage              , streamMs        , firstContentMs         )       {
    const { counters } = this.#deps;
    const requestUsage = usage.totals;
    if (requestUsage !== null) {
      const requestPromptTokens =
        requestUsage.inputTokens + requestUsage.cacheReadTokens + requestUsage.cacheWriteTokens;
      if (requestPromptTokens > 0) counters.lastPromptTokens = requestPromptTokens;
    }
    if (firstContentMs !== undefined) {
      counters.lastTtftMs = firstContentMs;
      const decodeMs = Math.max(1, streamMs - firstContentMs);
      if (requestUsage !== null && requestUsage.outputTokens > 0) {
        counters.speedDecodeTokens += requestUsage.outputTokens;
        counters.speedDecodeMs += decodeMs;
        counters.lastTps = Math.round((requestUsage.outputTokens / (decodeMs / 1000)) * 10) / 10;
      }
    }
  }

  #completeCalls(
    turn        ,
    step        ,
    parser                ,
    functions         ,
    response               ,
    finish                  ,
  ) {
    const { env, journal, settings, round, frame, timeline, dispatch, dispatcher } = this.#deps;
    const { blocks, replayState, reasoningChars } = response;
    // 流终止：冲刷 parser（truncated / done）。
    // v0.6.6：runaway 时 parser.end() 会再吐一条 `unclosed-dsml-invoke`——那次事实已经由
    // `dsml-runaway-abort` 记过账，这里抑制重复的 truncated-command。
    const incoming = blocks.calls();
    if (!functions) {
      for (const event of parser.end()) dispatcher.handleParserEvent(event, turn, step);
    } else if (response.legacyCandidate) {
      const text = response.legacyCandidate;
      // Do not dispatch speculatively. Explanations can start with a literal
      // tag, and a real function call can arrive after the last text chunk.
      const events = !settings.program && finish.kind === 'stop' && !incoming.length && !blocks.invalid
        ? [...parser.feed(text), ...parser.end()] : [];
      if (events.some(e => e.type === 'command') &&
          events.every(e => e.type === 'command' || e.type === 'done' || (e.type === 'text' && !e.text.trim()))) {
        for (const event of events) dispatcher.handleParserEvent(event, turn, step);
      } else {
        env.live.pushText(text);
      }
    }
    const natives = functions || settings.functionFallback || settings.program ? [] : blocks.hostCalls(turn, step);
    if (blocks.invalid || (!functions && (settings.functionFallback || settings.program) && incoming.length)) frame.invalidInvoke = true;
    // Incomplete or ambiguous native batches never reach the host executor.
    if (functions && (finish.kind === 'tool-calls' || (finish.kind === 'stop' && incoming.length))) {
      const calls = settings.program ? programCalls(incoming, settings.program.projection?.tools, response.shellPreparation) : parseFunctions(incoming, settings.withHistory);
      const issue = frame.invalidInvoke ? 'invalid-stream'
        : !incoming.length ? 'empty'
        : !calls?.length ? settings.program ? programRejection(incoming, settings.program.projection?.tools) : 'invalid-arguments'
        : response.nativeRead && !response.nativeRead.matchesBatch(calls) ? 'early-read-mismatch'
        : frame.stepCommandIds.some(id => !response.nativeRead?.owns(id) && !frame.probes?.owns(id)) ? 'mixed-commands'
        : calls.some(c => !response.nativeRead?.owns(c.id) && dispatch.commands.has(c.id)) ? 'duplicate-id'
        : undefined;
      if (issue || !calls) {
        const read = response.nativeRead;
        const verified = !calls && !frame.invalidInvoke && !env.aborted && read &&
          frame.stepCommandIds.every(id => read.owns(id)) ? read.confirmedPrefix(incoming) : undefined;
        if (verified) {
          // Correlate the observations, but do not replay the incomplete assistant block.
          frame.functionStep = new NativeFeedback(functionStep(verified, new Map(), undefined));
        }
        frame.invalidInvoke = true;
        journal.write('plugin:tf-agent/fault', { fault: 'invalid-function-batch', turn, step, count: incoming.length, issue,
          ...(verified && { recoveredReads: verified.length }) });
      } else {
        const single = incoming.length === 1 && settings.program?.projection ? incoming[0] : undefined;
        const probeId = single?.name ? frame.probes?.claim(single.name, single.arguments, dispatch.commands) : undefined;
        const pending = response.nativeRead?.commit(calls) ?? calls;
        frame.functionStep = new NativeFeedback(functionStep(calls, blocks.ordered(), replayState), probeId, response.nativeRead?.aliases);
        if (probeId) journal.write('plugin:tf-agent/note', {note:'stream-probe-reuse', turn, step, cmdId:probeId});
        else for (const c of pending) dispatcher.handleParserEvent({ type: 'command', command: c.cmd }, turn, step);
      }
    }
    // v0.3.2：finish=max-tokens 本身就是"输出被截断"的硬信号（即使命令恰好闭合，
    // 正文也可能停在半句）。与 parser 的 truncated 事件合并成一次续写事由。
    if (finish.kind === 'max-tokens' && round.truncation === null) {
      const onlyThought =
        reasoningChars > 0 && !env.live.prose.trim() && !frame.stepCommandIds.length && !natives.length;
      round.truncation = { reason: onlyThought ? 'reasoning-limit' : 'max-tokens', raw: env.live.prose };
    }
    // v0.6.6：runaway 早退不用"盲续写"——清掉截断事由（续写只会让模型把同一段原生
    // DSML 再写一遍），改为一次格式纠正（每回合一次）驱动重入。
    if (response.dsmlRunaway) {
      round.truncation = null;
    }
    // 本步摘要：下一步请求装配前落追加区（#commitStepDigest）
    frame.stepNatives =
      finish.kind === 'stop' || finish.kind === 'tool-calls'
        ? natives.map(c => ({ id: c.id, name: c.name ?? 'unknown', arguments: c.arguments }))
        : [];
    timeline.lastStepDigest = {
      turn,
      step,
      prose: env.live.prose,
      cmdIds: [...frame.stepCommandIds],
      natives: [...frame.stepNatives],
    };
    return natives;
  }

  #report(
    turn        ,
    step        ,
    response               ,
    finish                  ,
    streamMs        ,
    firstContentMs                    ,
    requestedMaxTokens        ,
    natives                                       ,
  )          {
    const { env, journal, frame, counters } = this.#deps;
    const { usage, reasoningChars } = response;
    const requestUsage = usage.totals;
    const nativeCallsWillRun = (finish.kind === 'stop' || finish.kind === 'tool-calls') && natives.length > 0;
    const nativeAds                          = nativeCallsWillRun
      ? natives.map(c => ({ id: c.id, name: c.name ?? 'unknown', arguments: c.arguments || '{}' }))
      : [];
    // 0.6.2（第四轮）：流中工具派发已把"本段思考/正文"随广告落盘（游标已推进）——
    // 流末消息只写尚未落盘的尾部，思考链不再整段重复出现（桌面端重复/错序的根因）。
    const { reasoning: liveReasoning, reasoningTail: reasoningText, proseTail } = env.live.close();
    const repetitive = reasoningChars >= 8192 && repetitiveReasoning(liveReasoning);
    let settlement                                                 ;
    try {
      // v0.3.2：落盘正文归一化（去纯空白消息 / 压缩连续空行）——0.3.1 常见 "\n\n\n\n"
      // 空气泡，桌面端过程区看起来就是"被截断的空白"。
      settlement = env.ports.events?.assistantMessage(turn, step, proseTail, {
        finish,
        usage: usage.event(),
        toolCalls: nativeAds,
        ...(reasoningText !== '' ? { reasoning: reasoningText } : {}),
      });
    } catch (error) {
      journal.warn('assistant 事件写入失败', error);
    }
    env.live.endAttempt(settlement);
    journal.write('plugin:tf-agent/step', {
      turn,
      step,
      reasoningChars,
      request: counters.requestCount,
      ...(repetitive ? { reasoningRepetitive: true } : {}),
      finish: finish.kind,
      usageReported: requestUsage !== null,
      estimatedInputTokens: counters.lastWireEstimate,
      streamMs,
      firstContentMs,
      usageChunks: usage.chunks,
      requestedMaxTokens,
      ...(requestUsage === null ? {} : { requestUsage: { ...requestUsage } }),
      commandCount: frame.stepCommandIds.length,
      nativeCalls: natives.length,
      proseChars: env.live.prose.length,
    });
    return repetitive;
  }
}
