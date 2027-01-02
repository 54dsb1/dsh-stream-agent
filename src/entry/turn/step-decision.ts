import { shouldStopForSteps } from '../../kernel/governor.ts';
import { limitOf } from '../../kernel/limits.ts';
import { hasUnparsedInvoke } from '../../kernel/parser.ts';
import { redactSecrets } from '../../kernel/security.ts';
import { nextDriverSeq, type DriverJournal } from '../driver/journal.ts';
import { DSML_RUNAWAY_NUDGE } from '../driver/policy.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TurnState, StepState, ConversationState, CommandState } from '../driver/state.ts';
import type { CommandRecord } from '../driver/types.ts';
import type { TurnEndReason } from '../stream-contracts.ts';
import { finishMessage, recoveryDelay, StreamRecovery } from '../stream-recovery.ts';
import {
  MAX_INVOKE_CORRECTIONS,
  MAX_PROTOCOL_ECHO_NUDGES,
  capText,
  isActionIntentProse,
  isPluginDigestProse,
  normalizeProse,
  startsWithProtocolEcho,
} from '../turn-feedback.ts';
import type { TurnProgress } from './turn-progress.ts';
import type { StreamOutcome } from './request-pipeline.ts';
import type { StepDraft } from './step-continuation.ts';

// Interruption, pending input, completion, protocol repair and configured guards, in priority order.

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly round: TurnState;
  readonly frame: StepState;
  readonly timeline: ConversationState;
  readonly dispatch: CommandState;
  readonly progressMeter: TurnProgress;
}

export class StepDecision {
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  stopForInactiveHost(turn: number, step: number): TurnEndReason {
    const message = 'DSH 工具上下文已失效，已停止重试。请重新打开会话；若仍报错，请重启 DSH。';
    const { journal, progressMeter } = this.#deps;
    journal.write('plugin:tf-agent/fault', { fault: 'host-context-lost', turn, step });
    progressMeter.deliverFallbackFinal(turn, step, 'host-context-lost', message);
    return { kind: 'error', error: { code: 'DSH_CONTEXT_INACTIVE', message } };
  }

  async decide(
    turn: number,
    step: number,
    streamOutcome: StreamOutcome,
    draft: StepDraft,
    recovery: StreamRecovery,
  ): Promise<TurnEndReason | undefined> {
    const { env, journal, settings, round, progressMeter } = this.#deps;
    if (!env.aborted && env.hostContextLost) return this.stopForInactiveHost(turn, step);
    const { injections, truncated, retryTruncation, protocolRepair, stepProgressed } = draft;
    const {
      interrupted,
      rawProse,
      stepCommandCount,
      finalSeen,
      correction,
      driftExhausted,
      protocolEchoExhausted,
      protocolEcho,
      fakeWriteProse,
      intentOnlyProse,
    } = this.#classify(turn, step, streamOutcome, draft);
    this.#noteRepeatedFailure(turn, streamOutcome, injections, finalSeen);
    const pendingSteerCount = env.pendingSteers.length + (env.inbox?.stepCount ?? 0);
    // A command-only step always gets a result round trip, including same-ID replays.
    // Pending user input takes priority over an answer generated before that input.
    // An incidental history, cache or observation block is never a reason to call the model.
    const reasoningOnly =
      !stepCommandCount &&
      !rawProse &&
      !finalSeen &&
      !correction &&
      !protocolEcho &&
      streamOutcome.reasoningChars > 0 &&
      !retryTruncation &&
      !protocolRepair;
    if (!reasoningOnly) round.reasoningOnlyNudges = 0;
    if (!truncated) round.truncationRetries = 0;
    const hardCap = shouldStopForSteps(step, {
      maxInputTokens: settings.effectiveLimits().maxInputTokens,
      maxSteps: settings.effectiveLimits().maxSteps,
      aggressiveness: settings.values.compactAggressiveness,
    }).atLimit;
    if (stepProgressed && !this.#deps.frame.invalidInvoke && !correction &&
        (streamOutcome.finish.kind === 'tool-calls' || streamOutcome.finish.kind === 'stop') &&
        this.#deps.frame.stepCommandIds.some(id => this.#deps.dispatch.commands.get(id)?.status === 'ok')) {
      recovery.toolRoundTrip();
    }
    const stall = settings.values.stallReentries;
    let end: TurnEndReason | undefined;
    if (env.aborted) {
      end = { kind: 'aborted' };
    } else if (interrupted) {
      const progressed = stepProgressed || !!rawProse || pendingSteerCount > 0;
      end = await this.#recover(turn, step, streamOutcome, recovery, injections, hardCap, progressed);
    } else if (round.askPending && !pendingSteerCount) {
      end = { kind: 'awaiting:user', detail: round.askPending.cmdId + ': ' + round.askPending.question };
    } else if (finalSeen && !pendingSteerCount) {
      end = { kind: 'completed' };
    } else if (driftExhausted || protocolEchoExhausted) {
      if (protocolEchoExhausted) {
        journal.record({
          seq: nextDriverSeq(),
          kind: 'fault',
          fault: 'protocol-echo-exhausted',
          detail: '协议回显重复',
        });
        journal.write('plugin:tf-agent/fault', { fault: 'protocol-echo-exhausted', turn, step });
      }
      end = { kind: 'blocked', detail: driftExhausted ? '工具调用格式反复无效' : '协议回显重复' };
    } else if (truncated && !retryTruncation && !stepCommandCount && !pendingSteerCount) {
      end = { kind: 'blocked', detail: '输出连续中断' };
    } else if (reasoningOnly && !pendingSteerCount) {
      if (round.reasoningOnlyNudges++ < 3) {
        injections.blocks.push({
          role: 'user',
          content: '[tf-stream:continue] 上一步只有思考。可利用已有信息继续，无需重复推理。',
        });
        journal.record({
          seq: nextDriverSeq(),
          kind: 'fault',
          fault: 'reasoning-only-continue',
          detail: 'reasoning only',
        });
      } else end = { kind: 'blocked', detail: '连续请求只有思考' };
    } else if (
      !pendingSteerCount &&
      !stepCommandCount &&
      !retryTruncation &&
      !protocolRepair &&
      !correction &&
      !protocolEcho &&
      !fakeWriteProse &&
      !intentOnlyProse
    ) {
      end = { kind: 'completed' };
    }
    if (!end && hardCap) end = { kind: 'blocked', detail: 'maxSteps=' + step };
    const productiveNow = stall > 0 ? progressMeter.productiveOkCount() : 0;
    if (!end && stall > 0 && round.stallReentries >= stall && productiveNow <= round.progressOkMark) {
      end = { kind: 'blocked', detail: 'stallReentries=' + stall };
    }
    if (end) return this.#finish(turn, step, end, rawProse);
    if (stall > 0) {
      if (productiveNow > round.progressOkMark) {
        round.progressOkMark = productiveNow;
        round.stallReentries = 0;
      } else round.stallReentries++;
    }
  }

  #finish(turn: number, step: number, end: TurnEndReason, rawProse: string): TurnEndReason {
    const { env, journal, frame, progressMeter } = this.#deps;
    if (end.kind === 'completed') {
      const answer = frame.stepFinal?.trim() || rawProse;
      if (answer) {
        try {
          env.ports.events?.finalAnswer?.(turn, step, answer);
        } catch (error) {
          journal.warn('答案写入失败', error);
        }
      }
    } else if (end.kind === 'blocked') {
      journal.record({ seq: nextDriverSeq(), kind: 'fault', fault: 'turn-blocked', detail: end.detail });
    }
    // DSH validates assistant/message against the open step when reloading.
    // StepRunner closes it in finally as soon as decide() returns.
    if (end.kind === 'blocked' || end.kind === 'error' || (end.kind === 'aborted' && !env.aborted)) {
      progressMeter.deliverFallbackFinal(
        turn,
        step,
        end.kind === 'blocked' ? (end.detail ?? 'blocked') : end.kind,
      );
    }
    return end;
  }

  async #recover(
    turn: number,
    step: number,
    streamOutcome: StreamOutcome,
    recovery: StreamRecovery,
    injections: StepDraft['injections'],
    hardCap: boolean,
    progressed: boolean,
  ): Promise<TurnEndReason | undefined> {
    const { env, journal, settings } = this.#deps;
    const { code, detail, fault, retry, rejectedTools, temporary, status, retryAfter } = recovery.interrupt(
      streamOutcome.finish,
      settings.usingFunctions(),
      !progressed && streamOutcome.beforeContent && !this.#deps.frame.stepCommandIds.length &&
        settings.source.streamProbes === 'native' && settings.program?.projection && settings.usingFunctions()
        ? limitOf(settings.limitsFor(settings.values.channel, settings.values.tier), 'maxRetries')
        : undefined,
    );
    journal.record({ seq: nextDriverSeq(), kind: 'fault', fault, detail });
    journal.write('plugin:tf-agent/fault', { fault, turn, step, code, detail, status, retryAfter });
    if (!retry) {
      return streamOutcome.finish.kind === 'aborted'
        ? { kind: 'aborted' }
        : { kind: 'error', error: { message: finishMessage(streamOutcome.finish), code } };
    }
    // A rate limit, server error or broken connection says nothing about
    // function support. Retry the original request with its paired history.
    const keepNative = settings.usingFunctions() && !rejectedTools;
    if (rejectedTools) {
      settings.functionFallback = true;
      settings.syncFunctionProtocol(true);
      journal.write('plugin:tf-agent/note', { note: 'function-text-fallback', turn, step, code });
    }
    if (temporary && !hardCap) {
      const delay = recoveryDelay(limitOf(settings.values.limits, 'retryBackoffMs'), status, retryAfter);
      journal.write('plugin:tf-agent/note', { note: 'stream-backoff', turn, step, code, status, delay });
      if (!(await env.abortableDelay(delay))) return { kind: 'aborted' };
    }
    if (!keepNative || progressed) {
      injections.blocks.push({
        role: 'user',
        content: rejectedTools
          ? '[tf-stream:recovery] 当前接口不支持原生函数，本回合可按文本协议使用工具。已执行操作以返回结果为准。'
          : '[tf-stream:recovery] 上次请求中断。可沿用已收到的工具结果继续，避免重复已执行操作。',
      });
    }
  }

  #classify(turn: number, step: number, streamOutcome: StreamOutcome, draft: StepDraft) {
    const { env, round, frame, timeline } = this.#deps;
    const { retryTruncation, changed } = draft;
    const failed = streamOutcome.finish.kind === 'error' || streamOutcome.finish.kind === 'aborted';
    const interrupted = failed && !streamOutcome.dsmlRunaway;
    const finalSeen = frame.stepFinal !== undefined;
    const normalizedProse = normalizeProse(env.live.prose);
    const digestEcho = isPluginDigestProse(normalizedProse);
    const rawProse = digestEcho ? '' : normalizedProse;
    // A speculative listing must not prevent a direct answer from ending.
    const incidental = rawProse && frame.probes?.inventoryOnly && !frame.functionStep &&
      frame.stepCommandIds.every(id => frame.probes!.owns(id));
    const stepCommandCount = (incidental ? 0 : frame.stepCommandIds.length) + frame.stepNatives.length;
    timeline.deferCompactionForReasoning =
      !failed && (retryTruncation || (streamOutcome.reasoningChars > 0 && stepCommandCount === 0 && rawProse === ''));

    // Preserve the model's own stop signal and unanswered user questions.
    const mayRepair = !finalSeen && round.askPending === null;
    const drift = frame.invalidInvoke || streamOutcome.dsmlRunaway || hasUnparsedInvoke(normalizedProse);
    const correction = mayRepair && !interrupted && drift;
    const driftExhausted = correction && round.invokeEchoNudges >= MAX_INVOKE_CORRECTIONS;
    const fakeWriteProse =
      mayRepair &&
      !failed &&
      !changed &&
      round.fakeWriteNudges < 4 &&
      /^（已执行上一步(?:命令)?[，,；;][^\n]{0,180}(?:写|字节|末字节|已保存|已创建|文件)/.test(normalizedProse);
    // A forged receipt already has its own corrective message. A copied
    // digest is only an echo if no command ran during this step.
    const protocolEcho =
      !fakeWriteProse &&
      ((digestEcho && stepCommandCount === 0) || (rawProse !== '' && startsWithProtocolEcho(rawProse)));
    const mayRetryEcho = mayRepair && !failed && !correction && protocolEcho;
    const protocolEchoExhausted = mayRetryEcho && round.protocolEchoNudges >= MAX_PROTOCOL_ECHO_NUDGES;
    const intentOnlyProse =
      mayRepair &&
      !interrupted &&
      !correction &&
      !protocolEcho &&
      !fakeWriteProse &&
      stepCommandCount === 0 &&
      rawProse !== '' &&
      round.intentOnlyNudges < 1 &&
      isActionIntentProse(rawProse);
    if (correction)
      this.#correctInvoke(turn, step, normalizedProse, streamOutcome.dsmlRunaway, driftExhausted, draft.injections);
    if (fakeWriteProse) this.#correctProse('fake-write-receipt', turn, step, normalizedProse, draft.injections);
    if (intentOnlyProse) this.#correctProse('intent-only-continue', turn, step, rawProse, draft.injections);
    if (mayRetryEcho && !protocolEchoExhausted)
      this.#correctProse('protocol-echo', turn, step, normalizedProse, draft.injections);
    return {
      interrupted,
      rawProse,
      stepCommandCount,
      finalSeen,
      correction,
      driftExhausted,
      protocolEchoExhausted,
      protocolEcho,
      fakeWriteProse,
      intentOnlyProse,
    };
  }

  #correctInvoke(
    turn: number,
    step: number,
    normalizedProse: string,
    runaway: boolean,
    driftExhausted: boolean,
    injections: StepDraft['injections'],
  ): void {
    const { round, journal, settings } = this.#deps;
    const fault = driftExhausted ? 'invoke-format-exhausted' : 'invoke-prose-continue';
    const detail = capText(normalizedProse, 120);
    journal.record({ seq: nextDriverSeq(), kind: 'fault', fault, detail });
    journal.write('plugin:tf-agent/fault', { fault, turn, step, detail });
    if (!driftExhausted) {
      round.invokeEchoNudges++;
      injections.blocks.push({
        role: 'user',
        content: settings.shellHint ?? (settings.usingFunctions()
          ? settings.program?.projection && this.#deps.frame.invalidInvoke
            ? 'Invalid function batch. Use the returned observations as data. Send only the missing action separately with its declared JSON fields. Line numbers start at 1.'
            : 'A call could not be decoded. Use the named functions with their declared JSON arguments. Only retry actions without results.'
          : runaway
            ? DSML_RUNAWAY_NUDGE
            : '[tf-stream:protocol-error] 有调用未能解析。请用 tf-* 标签重发未执行部分，已执行的操作以工具结果为准。' +
              '例如 <tf-bash cmd="pwd"/> 或 <tf-write path="demo.py">print(42)</tf-write>。'),
      });
    }
  }

  #correctProse(
    fault: 'fake-write-receipt' | 'intent-only-continue' | 'protocol-echo',
    turn: number,
    step: number,
    prose: string,
    injections: StepDraft['injections'],
  ): void {
    const { round, journal, settings } = this.#deps;
    let content: string;
    switch (fault) {
      case 'fake-write-receipt':
        round.fakeWriteNudges++;
        content = '[tf-stream:protocol-error] 本步没有对应的写入记录。请以工具返回的实际回执为准。';
        break;
      case 'intent-only-continue':
        round.intentOnlyNudges++;
        content = settings.shellHint ?? (settings.usingFunctions()
          ? 'The action you described did not run. Use a provided function if needed, or answer directly.'
          : '[tf-stream:continue] 动作说明不会执行。需要操作时可用 tf-* 命令，也可直接回答。');
        break;
      case 'protocol-echo':
        round.protocolEchoNudges++;
        content = settings.shellHint ?? (settings.usingFunctions()
          ? 'A copied tool record does not run an action. Use a provided function if needed, or answer directly.'
          : '[tf-stream:protocol-error] 这段系统记录没有执行。tf-* 命令使用尖括号标签，如 <tf-read path="main.py"/>。也可直接回答。');
        break;
    }
    injections.blocks.push({ role: 'user', content });
    journal.record({ seq: nextDriverSeq(), kind: 'fault', fault, detail: capText(prose, 120) });
    journal.write('plugin:tf-agent/fault', {
      fault,
      preview: capText(prose, 200),
      turn,
      ...(fault === 'intent-only-continue' ? { step } : {}),
      ...(fault === 'protocol-echo' ? { attempt: round.protocolEchoNudges } : {}),
    });
  }

  #noteRepeatedFailure(
    turn: number,
    streamOutcome: StreamOutcome,
    injections: StepDraft['injections'],
    finalSeen: boolean,
  ): void {
    const { journal, round, frame, dispatch } = this.#deps;
    const shellSigOf = (rec: CommandRecord): string | null => {
      if (rec.cmd.name !== 'tf-bash' && rec.cmd.name !== 'tf-code') return null;
      const cmd = String(rec.cmd.attrs['cmd'] ?? rec.cmd.attrs['command'] ?? rec.cmd.body ?? '').trim();
      return cmd === '' ? null : cmd.replace(/\s+/g, ' ');
    };
    let failedShell: string | null = null;
    const succeededShells = new Set<string>();
    for (const id of frame.stepCommandIds) {
      if (frame.stepRejected.has(id)) continue;
      const rec = dispatch.commands.get(id);
      if (!rec) continue;
      const sig = shellSigOf(rec);
      if (!sig) continue;
      if (rec.status === 'failed') failedShell ??= sig;
      else if (rec.status === 'ok') succeededShells.add(sig);
    }
    if (round.lastFailedCommandSig !== null && succeededShells.has(round.lastFailedCommandSig)) {
      round.lastFailedCommandSig = null;
    }
    const repeatedFailure = failedShell !== null && round.lastFailedCommandSig === failedShell;
    if (failedShell !== null) round.lastFailedCommandSig = failedShell;
    if (
      failedShell !== null &&
      repeatedFailure &&
      !finalSeen &&
      round.askPending === null &&
      round.repeatFailureNudges < 2 &&
      streamOutcome.finish.kind !== 'error' &&
      streamOutcome.finish.kind !== 'aborted'
    ) {
      round.repeatFailureNudges += 1;
      injections.blocks.push({
        role: 'user' as const,
        content: '[tf-stream:repeat-failure] 同一条命令已连续失败。先看错误原因，避免原样重试。',
      });
      journal.record({
        seq: nextDriverSeq(),
        kind: 'fault',
        fault: 'repeat-failure-nudge',
        detail: capText(redactSecrets(failedShell), 160),
      });
      journal.write('plugin:tf-agent/fault', {
        fault: 'repeat-failure-nudge',
        attempt: round.repeatFailureNudges,
        turn,
      });
    }
  }
}
