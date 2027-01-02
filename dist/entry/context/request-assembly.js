import {
  MAX_DECLARED_TOOLS,
  budgetContributions,
  budgetRefusal,
  projectAssembly,
                        
} from '../../kernel/assembly.js';
import { PrefixBrokenError, assertRequestPrefix, contextRebasedLine,                    } from '../../kernel/render.js';
import { resolveRuntimeWindow } from '../compaction-runtime.js';
import { nextDriverSeq,                    } from '../driver/journal.js';
import { MAX_PREFIX_AUTO_CONTINUES, isDurableBlock } from '../driver/policy.js';
                                                          
                                                            
                                                                                                           
import { NativeFeedback } from '../native-feedback.js';
import { markPlannedRebase } from '../rebase-registry.js';
import { contentTokenWeight } from '../request-messages.js';
import { capText } from '../turn-feedback.js';
import { stepHistory } from './step-history.js';

// Wire history, prefix verification, step digests and recovery after a prefix mismatch.

                        
                              
                                  
                                    
                             
                            
                            
                                       
                                  
 

export class RequestAssembly {
  #prefixResendsSession = 0;
  /** 0.6.0（RA-5）：装配 plan 模式回退次数与最后一次原因（回退后本会话固定 host）。 */
  assemblyFallbacks = 0;
  assemblyFallbackReason                     = undefined;
  /** 探针（faultPrefixDrift）已注入的回合集（oncePerTurn 语义）。 */
           #faultDriftTurns = new Set        ();

           #deps              ;

  constructor(deps              ) {
    this.#deps = deps;
  }

  commitFunctionStep(current                , turn        , step        , advice         )       {
    const { journal, settings, memory, frame, timeline, dispatch } = this.#deps;
    const { results, cursor, failed } = current.finish(
      dispatch.commands,
      frame.stepRejected,
      memory.writeDiskById,
      settings.obs.directoryDelta(timeline.deltaCursor),
      [advice],
    );
    timeline.deltaCursor = Math.max(timeline.deltaCursor, cursor);
    const block = settings.functionHistory.remember(
      current.step,
      settings.modelSource(),
      results,
      settings.values.reasoningStrategy === 'provider-required',
      contentTokenWeight,
    );
    // An invalid batch has no faithful native replay. Keep only the redacted
    // read receipts, without any provider state or synthetic assistant turn.
    settings.renderer.appendHistory(frame.invalidInvoke ? { role: 'user', content: block.content } : block);
    journal.write('plugin:tf-agent/note', { note: 'function-results', turn, step, count: results.length, failed });
    frame.functionStep = undefined;
  }

  /** Text-mode actions have no native tool-call block. Retain the action digest instead. */
  commitStepDigest()       {
    const { settings, memory, frame, timeline, dispatch } = this.#deps;
    const digest = timeline.lastStepDigest;
    timeline.lastStepDigest = null;
    if (digest === null) return;
    const { assistant, receipts } = stepHistory(
      digest,
      frame,
      dispatch,
      memory,
      settings.values.selfReadFeedback === 'full',
    );
    if (assistant)
      settings.renderer.appendHistory({ role: 'assistant', content: assistant, source: settings.modelSource() });
    for (const content of receipts) settings.renderer.appendHistory({ role: 'user', content });
  }

  /** v0.3.2：把已随请求发出的易变尾转正为追加区历史（下一请求仍可见，不再一次性蒸发）。
   *  只转正"事实类"块（观测/peek/原生结果/回灌）；nudge / degraded / error 这类
   *  瞬态指令不回灌历史——否则下一回合模型会把过期的"预算告急""final 被拒"当现状。
   *  v0.4.3：返回转正块数（诊断用）；承诺前缀基线（#lastRequest.promised）在调用方于本方法
   *  之后取 stableMessages()——v0.4.3.1 起与块序解耦（核查 §2.5）。 */
  commitDeliveredTail()         {
    const { settings, timeline } = this.#deps;
    const delivered = timeline.deliveredTail;
    timeline.deliveredTail = null;
    if (delivered === null) return 0;
    let promoted = 0;
    for (const block of delivered.blocks) {
      if (!isDurableBlock(block)) continue;
      settings.renderer.appendHistory({ role: block.role, content: block.content });
      promoted += 1;
    }
    return promoted;
  }

  // ------------------------------------------------------- v0.4.3 P0-6 wire 断言

  /**
   * 0.5.0（§8.3 判定表 + §8.5 配置）；0.6.1 修订：前缀不单调统一"接受继续"。
   * 返回 'ok'（放行——接受为缓存重置点）或 'fail'（fail-closed 收场，detail 供 blocked
   * 文案与中止说明）。比较与分类在内核 assertRequestPrefix：
   *   - stable-drift / append-drift / shrink（prefixPolicy ≠ 'fail'）：**发送前接受**——
   *     照常发送同一份 next（0 额外请求 / 0 重复计费 / 0 注入文本），基线随本请求推进，
   *     后续请求恢复单调（缓存恢复命中）。违约请求本就只有这一版可发：接受即物理最优，
   *     阻断与重发只会徒增中断与开销。不设限流（接受不产生任何额外 token），计数仅作观测。
   *   - prefixPolicy='fail'（显式回退面）：三类一律 fail-closed——绝不换基，违约必报错。
   *   - planned-rebase 永不进入本断言——压缩/通道切换在发送前已重置基线（#lastRequest=null）。
   */
  assertWirePrefix(
    next                          ,
    turn        ,
    step        ,
  )                                                          {
    const { journal, settings, timeline } = this.#deps;
    const baseline = timeline.lastRequest;
    if (baseline === null) return { verdict: 'ok' };
    try {
      assertRequestPrefix(baseline, next);
      return { verdict: 'ok' };
    } catch (error) {
      if (!(error instanceof PrefixBrokenError)) throw error;
      const cause = error.prefixCause;
      const diag = `index=${error.index} stablePrefixLen=${error.stablePrefixLen} cause=${cause} 期望="${capText(error.expected, 80)}" 实际="${capText(error.actual, 80)}"`;
      if (settings.values.prefixPolicy === 'fail') {
        const verdict =
          cause === 'append-drift'
            ? 'append-drift：prefixPolicy=fail 绝不换基（§12.4 回退面）'
            : cause === 'shrink'
              ? '承诺前缀收缩（prefixPolicy=fail：绝不换基，违约必报错）'
              : 'stable-drift（prefixPolicy=fail：绝不换基，违约必报错）';
        const full = this.prefixFailClosed(error, turn, step, verdict);
        return { verdict: 'fail', detail: full };
      }
      // 0.6.1：接受为缓存重置点——记账后照常发送同一份 next（P0-6④用词，核查 §4.2：
      // 断言在发送前，"放行"= 0 额外请求；显式缓存重置点（下一请求基线 = 本次发送内容）。
      this.#prefixResendsSession += 1;
      timeline.resetSeq += 1;
      timeline.resetCause = 'prefix-reset';
      const detail = `前缀不单调（${cause}）→ 接受为缓存重置点，同一份 next 照常发送（0 额外请求；会话第 ${this.#prefixResendsSession} 次违约）：${diag}`;
      journal.record({ seq: nextDriverSeq(), kind: 'fault', fault: 'prefix-reset', detail });
      journal.write('plugin:tf-agent/fault', {
        fault: 'prefix-reset',
        cause,
        index: error.index,
        stablePrefixLen: error.stablePrefixLen,
        turn,
      });
      journal.warn(`P0-6 前缀不单调（${cause}）：接受为缓存重置点继续对话（${diag}）`, error);
      return { verdict: 'ok' };
    }
  }

  /**
   * v0.4.3（P0-6⑤）：前缀破坏的 fail-closed 收场事实链——prefix-broken 台账 + 账本 +
   * 开发者日志 + receipt 最小对账。返回 detail 供 blocked 文案与中止说明复用。
   * 异常上抛开发者日志（#warn），但不作为用户可见终态（runTurn 不再把它炸出去）。
   */
  prefixFailClosed(error                   , turn        , step        , origin        )         {
    const { journal } = this.#deps;
    const cause = error.prefixCause;
    const diag = `index=${error.index} stablePrefixLen=${error.stablePrefixLen} cause=${cause} 期望="${capText(error.expected, 80)}" 实际="${capText(error.actual, 80)}"`;
    const detail = `${origin}：${diag}`;
    journal.record({ seq: nextDriverSeq(), kind: 'fault', fault: 'prefix-broken', detail });
    journal.write('plugin:tf-agent/fault', {
      fault: 'prefix-broken',
      cause,
      index: error.index,
      stablePrefixLen: error.stablePrefixLen,
      expected: capText(error.expected, 80),
      actual: capText(error.actual, 80),
      turn,
      step,
    });
    journal.warn(`P0-6 前缀破坏（fail-closed，拒绝发送不做静默修复）：${detail}`, error);
    // receipt 最小对账——pending 意图一律标 unknown（不重放、不声称回滚）。
    this.#reconcilePendingIntents('prefix-broken');
    return detail;
  }

  // ------------------------------------------------------ 0.6.0 请求装配（RA-1/RA-4/RA-5）

  /**
   * RA-1/RA-4：把当前渲染状态投影成 AssemblyPlan（kernel/assembly.ts 纯函数）。
   * 返回的 messages 就是本请求要发送的内容；同一状态连续投影逐字节一致。
   *  - 首请求（本任务第 1 个请求）不声明工具（RA-3：0 schema）；
   *  - 预算超限 → 'budget'（调用方 fail-closed，0 发送）；
   *  - 投影异常 → 回退 host（RA-5），本会话固定 host。
   */
  projectAssembly(
    turn        ,
    step        ,
  ) 
                                                                  
                                        
                       {
    const { journal, settings, memory, timeline } = this.#deps;
    try {
      if (settings.values.assemblyFaultInject?.project === true)
        throw new Error('装配投影注入失败（assemblyFaultInject.project）');
      const snap = settings.renderer.assemblySnapshot();
      // 0.8.2：plan 投影是纯文本契约，无法携带图片/文件块；含附件时回退 host 装配。
      if (snap.append.some(b => (b.media?.length ?? 0) > 0)) {
        this.assemblyFallback('附件消息需要宿主装配（plan 投影仅支持文本）');
        timeline.lastRequest = null;
        return { kind: 'host' };
      }
      const firstRequest = memory.taskRequestCount === 0;
      const surface = settings.currentSurface;
      const decls                            =
        settings.values.nativeTools && !firstRequest && surface !== undefined && surface.schemas.length > 0
          ? // 0.6.0 复查修复（同 assemblyDryRun）：先按名字典序排序、再截断（assembly.ts 契约）。
            [...surface.schemas]
              .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
              .slice(0, MAX_DECLARED_TOOLS)
              .map(d => ({ name: d.name, description: d.description, parameters: d.parameters }))
          : null;
      const asRole = (role        )                                  =>
        role === 'assistant' ? 'assistant' : role === 'system' ? 'system' : 'user';
      const tail = snap.tail.map(b => ({ role: asRole(b.role), content: b.content }));
      const history = snap.append.map(b => ({
        role: asRole(b.role),
        content: b.content,
        ...(b.source === undefined ? {} : { source: b.source }),
      }));
      const configuredMaxInput = settings.effectiveLimits().maxInputTokens;
      const budgetLimit =
        settings.values.governance.enabled && settings.values.surfaceCompaction
          ? resolveRuntimeWindow({
              model: settings.values.model,
              configuredMaxInput,
              highWater: settings.effectiveWatermarks().highWater,
              governance: settings.values.governance,
            }).maxInput
          : configuredMaxInput;
      const plan = projectAssembly({
        channel: snap.parts.system,
        protocol: snap.parts.protocol,
        // 契约：system 的 tools 块是**说明文本**（恒定）；声明面只进请求的 tools 字段。
        // 两者混用会让"首请求 0 schema、后续声明 ≤7"改动 system 前缀 → 每次都被前缀断言拦下。
        toolsBlock: snap.parts.toolSchemas,
        tools: decls,
        invariants: snap.parts.invariants,
        // state 块留空：本插件的"状态"（计划差分 / 句柄目录增量 / 观测事实）走追加区与
        // 易变尾块——那是与 host 模式**同一份事实来源**。把它再抄进 system 会让 system
        // 每回合变化，直接击穿前缀缓存（§4.5 A3 的反面）。
        state: '',
        history,
        tail,
        reasoning: settings.values.reasoningStrategy,
        budgetLimit,
      });
      timeline.lastPlan = plan;
      if (plan.budget.overBy > 0) {
        const detail = budgetRefusal(plan);
        const contributions = budgetContributions(plan, { maxItems: 5 });
        journal.record({
          seq: nextDriverSeq(),
          kind: 'fault',
          fault: 'assembly-budget',
          detail: `${plan.budget.estimatedInputTokens}t > ${plan.budget.limit}t（超出 ${plan.budget.overBy}）`,
        });
        journal.write('plugin:tf-agent/fault', {
          fault: 'assembly-budget',
          turn,
          step,
          estimated: plan.budget.estimatedInputTokens,
          limit: plan.budget.limit,
          overBy: plan.budget.overBy,
          contributions: contributions.map(c => ({ label: c.label, tokens: c.tokens })),
        });
        return { kind: 'budget', detail };
      }
      const messages                  = plan.messages.map(m => ({
        role: asRole(m.role),
        content: m.content,
        ...(m.source === undefined ? {} : { source: m.source                            }),
      }));
      return { kind: 'plan', messages, tailLen: tail.length };
    } catch (error) {
      this.assemblyFallback(`投影异常：${error instanceof Error ? error.message : String(error)}`);
      // 本请求改用 host 内容发送：旧（plan）基线不再适用，否则会误报一次前缀破坏。
      timeline.lastRequest = null;
      return { kind: 'host' };
    }
  }

  /** RA-5：回退到 host 路径（本会话固定），事件落 records + 台账（可检索）。 */
  assemblyFallback(reason        )       {
    const { journal, settings } = this.#deps;
    if (settings.values.assemblyPolicy === 'host') return;
    settings.values.assemblyPolicy = 'host';
    this.assemblyFallbacks += 1;
    this.assemblyFallbackReason = reason;
    journal.record({ seq: nextDriverSeq(), kind: 'fault', fault: 'assembly-fallback', detail: capText(reason, 200) });
    journal.write('plugin:tf-agent/fault', {
      fault: 'assembly-fallback',
      reason: capText(reason, 200),
      fallbacks: this.assemblyFallbacks,
    });
    journal.warn(`RA-5 装配回退：plan → host（${capText(reason, 160)}）`);
  }

  /**
   * 0.6.0：前缀 fail-closed 后同轮自动续跑——不要求用户再发一条消息。
   * 失败已经记账并完成 pending 对账；这里只做三件事：重置渲染器与 wire 基线、写入
   * 一条模型可见的恢复事实、把同一回合推进到下一请求。每回合有上限，耗尽后走中止说明。
   */
  tryPrefixAutoContinue(turn        , step        , detail        )          {
    const { env, journal, settings, round, timeline } = this.#deps;
    if (settings.values.autoContinueOnPrefixFail !== true) return false;
    if (round.prefixAutoContinues >= MAX_PREFIX_AUTO_CONTINUES) {
      const exhausted = '前缀恢复失败，本回合已中止。';
      journal.record({ seq: nextDriverSeq(), kind: 'fault', fault: 'prefix-auto-exhausted', detail: exhausted });
      journal.write('plugin:tf-agent/fault', {
        fault: 'prefix-auto-exhausted',
        turn,
        step,
        attempts: round.prefixAutoContinues,
        detail: capText(detail, 200),
      });
      return false;
    }
    round.prefixAutoContinues += 1;
    try {
      // rebase 是唯一被允许的改写口：重置稳定段基线，下一次 render 不会再次撞同一条断言。
      settings.renderer.rebase({
        reason: `前缀失败自动续跑（第 ${round.prefixAutoContinues}/${MAX_PREFIX_AUTO_CONTINUES} 次）`,
      });
      markPlannedRebase(env.sessionId);
    } catch (error) {
      // 换基失败 = 续跑不可能发生：必须留痕（否则"为什么没续跑"在台账里查不到）。
      const detail = error instanceof Error ? error.message : String(error);
      journal.record({
        seq: nextDriverSeq(),
        kind: 'fault',
        fault: 'prefix-auto-rebase-failed',
        detail: capText(detail, 200),
      });
      journal.write('plugin:tf-agent/fault', {
        fault: 'prefix-auto-rebase-failed',
        turn,
        step,
        attempt: round.prefixAutoContinues,
        detail: capText(detail, 200),
      });
      journal.warn('前缀失败自动续跑：上下文换基失败', error);
      return false;
    }
    // wire 承诺基线一并重置——本次失败的那份 next 不发送，下一次是新时代第一条。
    timeline.lastRequest = null;
    timeline.resetSeq += 1;
    timeline.resetCause = 'prefix-auto-continue';
    const recovery = [
      contextRebasedLine('prefix-auto-continue'),
      `[tf-stream:prefix-recovered] 上一请求未发送（前缀校验失败：${capText(detail, 200)}）。`,
      `已自动重建上下文基线（第 ${round.prefixAutoContinues}/${MAX_PREFIX_AUTO_CONTINUES} 次），不需要用户操作。`,
      '已记账的副作用意图标记为 unknown（未确认执行），不要假设它们成功；已确认成功的命令不要重复；',
      '继续完成原任务；需要原文时用 tf-peek 按句柄取回。',
    ].join('\n');
    settings.renderer.appendHistory({ role: 'user', content: recovery });
    journal.record({
      seq: nextDriverSeq(),
      kind: 'fault',
      fault: 'prefix-auto-continue',
      detail: `第 ${round.prefixAutoContinues}/${MAX_PREFIX_AUTO_CONTINUES} 次：${capText(detail, 160)}`,
    });
    journal.write('plugin:tf-agent/fault', {
      fault: 'prefix-auto-continue',
      turn,
      step,
      attempt: round.prefixAutoContinues,
      maxAttempts: MAX_PREFIX_AUTO_CONTINUES,
      cause: 'prefix-broken',
      detail: capText(detail, 200),
    });
    return true;
  }

  /** v0.4.3（P0-6⑤）：最小对账——把 pending 意图整批标 unknown（ack 语义写死：
   *  只解除恢复锁，不重放工具、不声称回滚）。IO 失败 fail-open + 告警（意图保持 pending,
   *  恢复锁不解除——宁可多一次人工核对，不可虚报已对账）。 */
  #reconcilePendingIntents(cause        )       {
    const { env, journal } = this.#deps;
    try {
      const result = env.ports.reconcilePendingIntents?.(cause);
      journal.record({
        seq: nextDriverSeq(),
        kind: 'fault',
        fault: 'intent-reconciled',
        detail: `${cause}：pending 意图整批标记 unknown（acked=${result?.acked ?? 0}；只解除恢复锁，不重放工具，不声称回滚）`,
      });
    } catch (error) {
      journal.warn('P0-6⑤ 最小对账失败（fail-open：意图保持 pending，恢复锁不解除）', error);
    }
  }

  /** v0.4.3（离线探针，faultPrefixDrift 专用）：篡改上一请求承诺前缀基线的一个字节，模拟
   *  "历史被改写"——真实世界只因未来装配回归而发生；探针让 P0-6 三类处置可离线复演。
   *  kind='stable' 篡改稳定段（index 1，task 块）；kind='append' 篡改承诺前缀内的第一个
   *  转正块（index = stableLen；承诺前缀无转正块时该请求跳过）。oncePerTurn=true
   *  时每回合只注入一次。只改基线快照（发送原文与 renderHash 不受影响）。
   *  v0.4.3.1：基线 = promised（转正后 stable），篡改点语义不变。 */
  faultDriftBaseline(turn        )       {
    const { settings, timeline } = this.#deps;
    const cfg = settings.values.faultPrefixDrift;
    if (cfg === undefined) return;
    // 0.6.0（§0 A4/A5）：rearm=true —— 基线为空（通常是刚自动续跑换基过）时合成一条
    // 基线继续注入，复演"前缀持续失败直到续跑耗尽"；默认 false 保持 0.4.x 探针语义。
    const synthetic =
      cfg.rearm === true
        ? {
            promised: settings.renderer.stableMessages(),
            stableLen: Math.min(2, settings.renderer.stableMessages().length),
          }
        : null;
    const baseline = timeline.lastRequest ?? synthetic;
    if (baseline === null) return;
    const promised = [...baseline.promised];
    // shrink：给承诺前缀补一条多余消息 → 下一请求必然比承诺短（next.length < promised.length）。
    if (cfg.kind === 'shrink') {
      if (promised.length === 0) return;
      if (cfg.oncePerTurn === true) {
        if (this.#faultDriftTurns.has(turn)) return;
        this.#faultDriftTurns.add(turn);
      }
      // 补两条多余承诺（下一条请求被截掉 1 条尾块后，必然比承诺短 → shrink）
      promised.push({ role: 'user', content: '（探针：多余承诺块 A）' });
      promised.push({ role: 'user', content: '（探针：多余承诺块 B）' });
      timeline.lastRequest = { promised, stableLen: Math.min(baseline.stableLen, promised.length) };
      return;
    }
    let index        ;
    if (cfg.kind === 'stable') {
      if (baseline.stableLen < 2) return; // 没有可篡改的稳定段（system 之下）
      index = 1;
    } else {
      if (promised.length <= baseline.stableLen) return; // 无转正块可篡改
      index = baseline.stableLen;
    }
    // oncePerTurn 标记放在"确认可篡改"之后——否则首个无法篡改的请求会把整个回合
    // 的探针名额消耗掉（0.5.0 修正：探针在多请求剧本里第一次到位时才生效）。
    if (cfg.oncePerTurn === true) {
      if (this.#faultDriftTurns.has(turn)) return;
      this.#faultDriftTurns.add(turn);
    }
    promised[index] = { ...promised[index] , content: `${promised[index] .content}（探针篡改）` };
    timeline.lastRequest = { promised, stableLen: baseline.stableLen };
  }
}
