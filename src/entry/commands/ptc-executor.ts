import { redactSecrets } from '../../kernel/security.ts';
import { nextDriverSeq, type DriverJournal } from '../driver/journal.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { CommandRecord } from '../driver/types.ts';
import type { ObservationDelivery } from '../turn/observation-delivery.ts';
import { headTruncateText } from '../ptc-bridge.ts';
import type { ReadPrefetch } from '../context/read-prefetch.ts';
import { codeLogsBody, joinCodeOutput, normalizeSandboxMode, observationKey } from '../tool-results.ts';
import type { CodeOutcome, PtcResolveExtensions } from '../ptc-bridge.ts';

// PTC state ownership and sandbox policy are isolated from host tool retries.

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly prefetcher: ReadPrefetch;
  readonly delivery: ObservationDelivery;
}

export class PtcExecutor {
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  async execute(rec: CommandRecord): Promise<void> {
    const { env, journal, settings } = this.#deps;
    const { cmd } = rec;
    const executor = env.ports.executeCode;
    if (executor === undefined || !settings.values.codeEnabled) {
      rec.status = 'failed';
      rec.detail =
        'no-code-channel: tf-code 未开启（K1 默认关闭；需显式 enableCode: true 且宿主提供 ctx.ptcRuntime 服务缝（@deepseek-ai/dsh-ptc-runtime）后才可用），改道 tf-bash/tf-write';
      journal.command(rec);
      journal.write('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
      return;
    }
    const timeoutAttr = cmd.attrs['timeout'];
    const timeoutMs =
      timeoutAttr !== undefined && /^\d+$/.test(timeoutAttr) ? Number(timeoutAttr) : settings.values.codeTimeoutMs;
    // b 通道 PTC 对齐（第 2 轮）：解析 format/state/sandbox 属性 → PTC resolve 扩展。
    const formatAttr = cmd.attrs['format'];
    const programFormat =
      formatAttr === 'function-body' || formatAttr === 'repl' || formatAttr === 'script' ? formatAttr : undefined;
    if (formatAttr !== undefined) {
      // 再评估修正：format 请求必须落 ledger（可复算），且如实标注"实际形态由宿主决定"。
      journal.write('plugin:tf-agent/code', {
        cmdId: cmd.id,
        requestedFormat: formatAttr,
        accepted: programFormat !== undefined,
        note: '实际执行形态由宿主 runtime.programFormat 决定，插件不改写 resolve',
      });
      if (programFormat === undefined) {
        journal.warn(`tf-code ${cmd.id} 的 format=${formatAttr} 非法（应 function-body|repl|script），已忽略`);
      }
    }
    if (cmd.attrs.release === 'true') return this.#release(rec);
    const ptc = await this.#resolvePolicy(rec);
    if (ptc === null || rec.cancelled || env.aborted) return;
    let outcome;
    try {
      outcome = await executor({
        ...(ptc === undefined ? {} : { ptc }),
        callId: cmd.id,
        // 宿主契约：子调用审计事件带 rootCallId（缺省时宿主取 callId；这里显式给出）。
        rootCallId: cmd.id,
        code: cmd.body ?? '',
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        // K4：回合 signal 直通（cancel 传导到 runtime；不再用独立且永不触发的 controller）
        signal: env.commandSignal(),
        // K2：会话工作区（与 tf-write/tf-read 同一解析语义；未解析到则由宿主取默认目录）
        ...(env.sessionCwd === undefined ? {} : { cwd: env.sessionCwd }),
        ...(env.agentRef === undefined ? {} : { agent: env.agentRef }),
      });
    } catch (error) {
      if (rec.cancelled) return;
      // 执行器自身异常（fail-open）：结构化失败 + 告警，不静默吞
      rec.status = 'failed';
      rec.detail = `code-executor-error: ${error instanceof Error ? error.message : String(error)}`.slice(0, 500);
      journal.command(rec);
      journal.write('plugin:tf-agent/command', {
        cmdId: cmd.id,
        name: cmd.name,
        status: 'failed',
        detail: rec.detail.slice(0, 200),
      });
      journal.warn(`tf-code ${cmd.id} 执行异常`, error);
      return;
    }
    if (!rec.cancelled) this.#recordOutcome(rec, outcome);
  }

  async #release(rec: CommandRecord): Promise<void> {
    const { env, journal } = this.#deps;
    const { cmd } = rec;
    const releaseState = cmd.attrs.state ?? '';
    const known = env.codeStateOwners.get(releaseState);
    if (known === undefined) {
      rec.status = 'failed';
      rec.detail = `state-not-found:${releaseState || '(未指定 state)'}（无保留态可释放；用 tf-code state="名" 先建立状态域）`;
      journal.command(rec);
      journal.write('plugin:tf-agent/code', {
        release: releaseState,
        cmdId: cmd.id,
        status: 'failed',
        reason: 'state-not-found',
      });
      return;
    }
    const runtime = env.ports.ptcRuntimeRelease;
    // 再评估修正：无释放端口时不得"什么都没释放却报成功"——判 failed 并保留身份映射。
    if (runtime === undefined) {
      rec.status = 'failed';
      rec.detail = `release-unavailable:${releaseState}（宿主未提供 ptcRuntimeRelease，无法清空保留态；身份映射保留供重试）`;
      journal.command(rec);
      journal.write('plugin:tf-agent/code', {
        release: releaseState,
        cmdId: cmd.id,
        status: 'failed',
        reason: 'release-unavailable',
      });
      return;
    }
    try {
      // 0.5.3 修复：这里此前写的是 `runtime(owner)`，而 `owner` 在该作用域里从未声明
      // （`let owner` 在下方 state 分支的块内）——运行时抛 ReferenceError 被 catch 吞成
      // "release-failed"，于是 release=true 永远释放不了宿主保留态。
      await runtime(known.owner);
      if (env.codeStateOwners.get(releaseState) === known) env.codeStateOwners.delete(releaseState);
      rec.status = 'ok';
      rec.detail = `state released: ${releaseState}`;
      journal.command(rec);
      journal.write('plugin:tf-agent/code', { release: releaseState, cmdId: cmd.id, status: 'ok' });
    } catch (error) {
      rec.status = 'failed';
      rec.detail = `release-failed:${releaseState}（${error instanceof Error ? error.message : String(error)}）`;
      journal.command(rec);
      journal.write('plugin:tf-agent/code', {
        release: releaseState,
        cmdId: cmd.id,
        status: 'failed',
        reason: 'release-failed',
      });
      journal.warn(`tf-code release ${releaseState} 失败`, error);
    }
  }

  async #resolvePolicy(rec: CommandRecord): Promise<PtcResolveExtensions | undefined | null> {
    const { env } = this.#deps;
    const attrs = rec.cmd.attrs;
    const requested = attrs.sandbox === undefined ? undefined : normalizeSandboxMode(attrs.sandbox);
    if (attrs.sandbox !== undefined && requested === undefined) {
      return this.#reject(
        rec,
        'invalid-sandbox-mode',
        `invalid-attribute: sandbox="${attrs.sandbox}" 不在白名单内（read-only | workspace-write | danger-full-access）`,
      );
    }
    const target = attrs.sandbox_permissions;
    const why = attrs.justification;
    if ((target === undefined) !== (why === undefined) || why?.trim() === '') {
      return this.#reject(
        rec,
        'escalation-pair-missing',
        'invalid-attribute: sandbox_permissions 与 justification 必须成对出现（提权需要一句理由给用户看）',
      );
    }
    const approved = target === undefined ? undefined : await this.#approve(rec, target, why!);
    if (approved === null || rec.cancelled || env.aborted) return null;
    const sandboxPolicy =
      approved ?? (requested === undefined ? undefined : env.ports.resolveSandboxPolicy?.(requested));
    const stateOwner = await this.#owner(rec, requested, approved !== undefined);
    if (stateOwner === undefined && sandboxPolicy === undefined) return undefined;
    return {
      ...(stateOwner === undefined ? {} : { stateOwner }),
      ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
      errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
    };
  }

  #reject(rec: CommandRecord, reason: string, detail: string, origin?: string): null {
    const { journal } = this.#deps;
    rec.status = 'failed';
    rec.detail = detail;
    journal.command(rec);
    journal.write('plugin:tf-agent/code', {
      cmdId: rec.cmd.id,
      status: 'failed',
      reason,
      ...(origin === undefined ? {} : { detail: origin.slice(0, 200) }),
    });
    return null;
  }

  async #approve(rec: CommandRecord, requested: string, justification: string) {
    const { env, journal } = this.#deps;
    const { cmd } = rec;
    const target = normalizeSandboxMode(requested);
    if (!target || target === 'read-only') {
      return this.#reject(
        rec,
        'invalid-escalation-target',
        `invalid-attribute: sandbox_permissions="${requested}" 不是合法的提权目标（只允许 workspace-write | danger-full-access）`,
      );
    }
    const standing = env.ports.resolveSandboxPolicy?.();
    const standingMode = (standing as { mode?: unknown } | undefined)?.mode;
    if (!env.ports.approveEscalation || typeof standingMode !== 'string') {
      return this.#reject(
        rec,
        'escalation-unavailable',
        'escalation-unavailable: 宿主未提供沙箱策略/审批服务，无法提权（不要绕过沙箱；改道声明能力或请用户调整策略）',
      );
    }
    try {
      const approvedMode = await env.ports.approveEscalation(
        { requestedMode: target, justification, effectiveMode: standingMode, subject: 'program' },
        {
          ...(env.agentRef === undefined ? {} : { agent: env.agentRef }),
          callId: cmd.id,
          toolName: 'tf-code',
          signal: env.commandSignal(),
        },
      );
      if (rec.cancelled || env.aborted) return null;
      if (approvedMode !== target) throw new Error('审批返回的权限与请求不匹配');
      journal.write('plugin:tf-agent/code', {
        cmdId: cmd.id,
        escalation: 'approved',
        from: standingMode,
        to: approvedMode,
        note: '单次生效，不落盘',
      });
      return { ...(standing as Record<string, unknown>), mode: approvedMode };
    } catch (error) {
      if (rec.cancelled || env.aborted) return null;
      const detail = error instanceof Error ? error.message : String(error);
      return this.#reject(rec, 'escalation-denied', `escalation-denied: ${detail}`, detail);
    }
  }

  async #owner(rec: CommandRecord, requestedMode: string | undefined, escalated: boolean): Promise<object | undefined> {
    const { env, journal } = this.#deps;
    const { cmd } = rec;
    const stateAttr = cmd.attrs.state;
    if (!stateAttr) return;
    if (escalated) {
      // 宿主同构：提权执行不携带 stateOwner——旧内存态不得在新策略下复活。
      journal.write('plugin:tf-agent/code', {
        cmdId: cmd.id,
        state: stateAttr,
        dropped: true,
        reason: 'sandbox 单次提权：本次执行不携带 stateOwner',
      });
      journal.warn(`tf-code state="${stateAttr}" 在提权执行中不生效（宿主契约：策略变化后的执行使用全新环境）`);
      return;
    }
    const known = env.codeStateOwners.get(stateAttr);
    if (known && known.mode === requestedMode) return known.owner;
    if (known) {
      journal.write('plugin:tf-agent/code', {
        cmdId: cmd.id,
        state: stateAttr,
        dropped: true,
        reason: `sandbox 策略变化（${known.mode ?? 'default'} → ${requestedMode ?? 'default'}）`,
      });
      journal.warn(
        `tf-code state="${stateAttr}" 的沙箱策略已变化（${known.mode ?? 'default'} → ${requestedMode ?? 'default'}）：保留态按宿主契约作废（不跨策略复用内存）`,
      );
      env.codeStateOwners.delete(stateAttr);
      // The old identity is no longer reachable through the map or dispose.
      try {
        await env.ports.ptcRuntimeRelease?.(known.owner);
      } catch (error) {
        journal.warn(`tf-code release ${stateAttr} 失败`, error);
      }
      if (rec.cancelled || env.aborted) return;
    }
    const owner = {};
    env.codeStateOwners.set(stateAttr, { owner, ...(requestedMode === undefined ? {} : { mode: requestedMode }) });
    return owner;
  }

  #recordOutcome(rec: CommandRecord, outcome: CodeOutcome): void {
    const { env, journal, settings, prefetcher, delivery } = this.#deps;
    const { cmd } = rec;
    const codeOutput = joinCodeOutput(outcome.valueJson, outcome.logs);
    const observation = settings.obs.observe({
      tool: 'tf-code',
      ok: outcome.ok,
      key: observationKey(cmd),
      content: outcome.ok ? codeOutput : joinCodeOutput(undefined, outcome.logs, outcome.error ?? 'unknown'),
      callId: cmd.id,
    });
    rec.observation = observation;
    rec.handle = observation.handle ?? undefined;
    journal.record({
      seq: nextDriverSeq(),
      kind: 'observation',
      handle: observation.handle,
      key: observationKey(cmd),
      infoGain: observation.info_gain,
      reason: observation.reason,
    });
    // K2 沙箱事实记账（成功与失败都记；enforcement=partial 必须显式可见）
    const sandbox = outcome.sandbox;
    if (sandbox !== undefined) {
      journal.record({
        seq: nextDriverSeq(),
        kind: 'sandbox',
        cmdId: cmd.id,
        mode: sandbox.mode,
        enforcement: sandbox.enforcement,
        denied: sandbox.denied === true,
      });
      journal.write('plugin:tf-agent/command', {
        cmdId: cmd.id,
        name: cmd.name,
        sandbox: true,
        mode: sandbox.mode,
        enforcement: sandbox.enforcement,
        denied: sandbox.denied,
        cwd: outcome.cwd ?? env.sessionCwd ?? null,
      });
    }
    if (!outcome.ok) {
      rec.status = 'failed';
      // K3 结构化失败注入：kind + 可重试结论 + 诊断（含沙箱事实）+ 程序日志正文。
      // 0.5.2（审计 M10）：宿主把一次运行的输出渲染成 {logs, sandbox, result} 并列三元组
      //（`logs.join("\n")` 与 `result` 同块回给模型）。0.5.1 只回 200 字符 "logs tail"，
      // 于是程序自己打印的诊断被丢弃——模型看到 "exit 1" 却看不到原因，只能盲改。
      const kind = outcome.kind ?? 'exception';
      const retryable = outcome.retryable === true;
      const head = `[kind=${kind} retry=${retryable ? 'yes' : 'no'}] ${outcome.error ?? 'unknown'}`;
      const logsBody = codeLogsBody(outcome.logs, settings.values.codeValueInjectLimit);
      // P8-r2（S1-2）：失败 detail 过 redactSecrets——程序 print 密钥再 throw 时，
      // 这段（error 诊断 + logs 正文）经 #collectIssues 进 [tf-stream:error]（不变量 6）。
      rec.detail = redactSecrets(logsBody === null ? head : `${head}\n${logsBody}`);
      journal.command(rec);
      journal.write('plugin:tf-agent/command', {
        cmdId: cmd.id,
        name: cmd.name,
        status: 'failed',
        kind,
        retryable,
        logsChars: (outcome.logs ?? '').length,
        detail: (outcome.error ?? '').slice(0, 200),
      });
      return;
    }
    rec.status = 'ok';
    // P8-r2（S2-2）：barrier 成功 = 代码/环境事实变化 → run 谓词缓存键推进（下一 verdict 必重跑）。
    // P8-r3（S2-3）：tf-code 是任意程序，静态不可判 → 仍一律推进（保守方向）。
    // P8-r2（S2-6）：程序可改任意路径——写路径不可枚举，预取/sha 缓存整表失效
    // （不变量 2/3：写后读必须看到新内容）。
    // P8-r3（S3-8）：失效条件此前只覆盖"内环开启且 allowWrite"——**默认桥接通道**
    // （codeLoop 关、绑定面仍带 tools.write）成功写完文件后缓存完全不失效，随后 tf-read /
    // 预取会读到旧内容。现在：①内环允许写 → 失效；②内环关闭（默认桥接，写绑定在）→ 失效；
    // 只有"内环开启且写族被过滤掉"这一种（写不可能发生）才跳过。
    if (!settings.values.codeLoop.enabled || settings.values.codeLoop.allowWrite) {
      prefetcher.clearWriteDependentCaches('code-loop-write');
    }
    const valueJson = outcome.valueJson ?? '';
    const logsBody = codeLogsBody(outcome.logs, settings.values.codeValueInjectLimit);
    rec.detail = `${valueJson.length} chars${logsBody === null ? '' : ` + logs ${(outcome.logs ?? '').length} chars`}`;
    // F3：首成功/变化结果完整注入——值在上限内时挂到 rec.output（need_result 通道），
    // 超限保持骨架 + 句柄形态（中间结果不回灌的红线不破）。
    // 0.5.2：上限 0 = 不限制；logs 与 result 并列注入，超预算只截 logs、不吞 result。
    //（P8-r3 S3-9：上两行此前重复出现两份，已删。）
    // 0.5.4-P8（H1-②）：codeLoop 开启时**只回投影结果**——无论首成功（full）还是骨架，
    // 注入值一律过 head 行截断（默认 40 行；原文完整在观测句柄里，tf-peek 可取回）。
    // 关闭时逐字节现状（仅骨架路径注入）。
    const inject = joinCodeOutput(valueJson, outcome.logs, undefined, settings.values.codeValueInjectLimit);
    if (inject.trim() !== '') {
      if (settings.values.codeLoop.enabled) {
        rec.output = headTruncateText(inject, settings.values.codeLoop.headLines);
      } else if (observation.payload.kind === 'skeleton') {
        rec.output = inject;
      }
    }
    // 0.5.0（§5.6(1)）：效果落账（标准通道折叠单元 = 单次工具调用）
    delivery.recordEffect(cmd, rec, valueJson);
    journal.command(rec, { handle: rec.handle, infoGain: observation.info_gain });
    journal.write('plugin:tf-agent/command', {
      cmdId: cmd.id,
      name: cmd.name,
      status: 'ok',
      handle: rec.handle,
      infoGain: observation.info_gain,
      chars: valueJson.length,
      valueInjected: rec.output !== undefined,
      enforcement: sandbox?.enforcement,
    });
  }
}
