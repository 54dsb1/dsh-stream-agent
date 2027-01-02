import type { TfCommand } from '../../kernel/parser.ts';
import { redactSecrets, secretPathInObject, secretReadRefusalDetail } from '../../kernel/security.ts';
import { TRANSIENT_RETRY_BACKOFF_MS, transientRetryPlan } from '../../kernel/transient.ts';
import { nextDriverSeq, type DriverJournal } from '../driver/journal.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TurnState } from '../driver/state.ts';
import type { CommandRecord } from '../driver/types.ts';
import { materializePython } from '../shell-runtime.ts';
import { executeHostCalls, repairCall, type ToolReply } from './tool-transport.ts';
import { LOCAL_TOOL_NAME, SANDBOX_BOOTSTRAP_FAILURE_RE, TOOL_NAME_ALIASES } from '../tool-mapping.ts';
import { blockTextOf, describeToolError, isAbortError } from '../tool-results.ts';
import { capText } from '../turn-feedback.ts';

export interface ToolInvocation {
  name: string;
  arguments: Record<string, unknown>;
  local?: { content: string; isError?: boolean };
}

function wireIdOf(id: string, attempt: number): string {
  return attempt === 0 ? id : `${id}#r${attempt}`;
}

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly round: TurnState;
}

export class ToolInvoker {
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  prepare(rec: CommandRecord, turn: number): ToolInvocation | null {
    const { env, journal, settings } = this.#deps;
    const { cmd } = rec;
    if (cmd.name === 'tf-call') return this.#resolveCall(rec);
    if (env.files.isAppendCommand(cmd)) {
      const local = env.files.localAppend(cmd);
      if (local.ok) return this.#local({ content: local.detail });
      const fallback = env.files.appendViaWrite(cmd);
      return 'error' in fallback
        ? this.#local({ content: local.detail + '\n' + fallback.error, isError: true })
        : fallback;
    }
    if (env.files.isLocalReadCommand(cmd)) return this.#local(env.files.localRead(cmd));
    if (['tf-mv', 'tf-rm', 'tf-mkdir', 'tf-stat'].includes(cmd.name)) {
      return this.#local(env.files.localFsPrimitive(cmd));
    }
    if (cmd.name === 'tf-glob' && cmd.attrs.recursive !== undefined) return this.#local(env.files.localGlob(cmd));
    const mapped = settings.values.toolMapping.toToolCall(cmd);
    if (mapped === null) {
      rec.status = 'failed';
      rec.detail =
        cmd.name === 'tf-edit'
          ? 'tf-edit body 解析失败：需要三行标记 "<<<<<<< OLD" / "=======" / ">>>>>>> NEW" 各出现一次且顺序正确，或上游写法 <old>…</old><new>…</new>（结构化失败，不做模糊匹配、不改全文）'
          : `no-tool-mapping:${cmd.name}`;
      journal.command(rec);
      journal.write('plugin:tf-agent/command', {
        cmdId: cmd.id,
        name: cmd.name,
        status: 'failed',
        detail: rec.detail.slice(0, 200),
      });
      return null;
    }
    return cmd.name === 'tf-bash' ? this.#shell(cmd, mapped, turn) : mapped;
  }

  #local(local: NonNullable<ToolInvocation['local']>): ToolInvocation {
    return { name: LOCAL_TOOL_NAME, arguments: {}, local };
  }

  #resolveCall(rec: CommandRecord): ToolInvocation | null {
    const { journal, settings } = this.#deps;
    const { cmd } = rec;
    const toolName = cmd.attrs['name'] ?? '';
    let nameError = settings.program && toolName === 'run_code' ? null : settings.surface.validateCallName(toolName);
    // 0.6.2：宿主没有 delete_file/move_file 时给出本插件原语，而不是只说 unknown-tool。
    const alias = TOOL_NAME_ALIASES[toolName.toLowerCase()];
    if (nameError !== null && alias !== undefined) nameError = `${nameError}；改用 ${alias}`;
    let args: unknown;
    let argsError: string | undefined;
    if (nameError === null) {
      try {
        args = JSON.parse((cmd.body ?? '').trim());
        if (args === null || typeof args !== 'object' || Array.isArray(args)) {
          argsError = 'tf-call body 必须是 JSON 对象（键值参数表），不是数组或标量';
        }
      } catch {
        argsError = 'tf-call body 不是合法 JSON：核对引号转义（属性值内的 " 要写成 \\"）后重发';
      }
    }
    if (nameError !== null || argsError !== undefined) {
      rec.status = 'failed';
      rec.detail = (nameError ?? argsError)!.slice(0, 500);
      journal.command(rec);
      journal.write('plugin:tf-agent/command', {
        cmdId: cmd.id,
        name: cmd.name,
        status: 'failed',
        kind: nameError !== null ? 'unknown-tool' : 'bad-json-arguments',
        detail: rec.detail.slice(0, 200),
      });
      return null;
    }
    const mapped = { name: toolName, arguments: args as Record<string, unknown> };
    // Text models sometimes copy tf-bash's cmd attribute into tf-call.
    // Canonicalize before policy checks, approval, logging and dispatch.
    if (toolName === 'streambash' && !Object.hasOwn(mapped.arguments, 'command') &&
        typeof mapped.arguments.cmd === 'string') {
      mapped.arguments.command = mapped.arguments.cmd;
      delete mapped.arguments.cmd;
    }
    if (settings.source.allowSensitivePaths !== true) {
      const hitPath = secretPathInObject(mapped.arguments);
      if (hitPath !== null) {
        rec.status = 'failed';
        rec.detail = secretReadRefusalDetail(hitPath);
        journal.command(rec);
        journal.write('plugin:tf-agent/command', {
          cmdId: cmd.id,
          name: cmd.name,
          status: 'failed',
          kind: 'secret-path-via-call',
          detail: rec.detail.slice(0, 200),
        });
        return null;
      }
    }
    return mapped;
  }

  #shell(cmd: TfCommand, mapped: ToolInvocation, turn: number): ToolInvocation {
    const { env, journal, settings } = this.#deps;
    if (settings.values.shellTool !== 'custom') {
      const target = env.shell.target(settings.values.shellTool, settings.currentSurface, mapped.name);
      if (mapped.name !== target) mapped = { name: target, arguments: mapped.arguments };
      if (target === 'pwsh' && settings.values.shellTool !== 'cmd' && !cmd.attrs['workdir']) {
        const args = mapped.arguments as Record<string, unknown>;
        if (typeof args.command === 'string') {
          try {
            const inline = materializePython(args.command, env.files.root);
            if (inline) {
              mapped = { name: target, arguments: { ...args, command: inline.command } };
              journal.write('plugin:tf-agent/note', {
                note: 'inline-python-materialized',
                level: 'debug',
                file: inline.file,
                chars: inline.chars,
              });
            }
          } catch (error) {
            journal.warn('无法写入内联 Python 脚本，继续使用原命令', error);
          }
        }
      }
    }
    // 0.6.2：显式 shellTool="cmd" —— 仍走宿主 shell 工具，但命令由 cmd.exe /d /s /c 执行
    //（Windows 原生语法：& && | 重定向合法，node -e 双引号最稳）。内层双引号按 PowerShell
    // 规则用反引号转义；复杂脚本建议先 tf-write 成 .cmd/.ps1 再执行。
    if (settings.values.shellTool === 'cmd') {
      const rawCmd = cmd.attrs['cmd'] ?? '';
      const escaped = rawCmd.replace(/"/g, '`"');
      mapped = {
        name: mapped.name,
        arguments: { ...mapped.arguments, command: `cmd.exe /d /s /c "${escaped}"` },
      };
    }
    // 0.6.2：shellSandbox=off / DSH_SANDBOX=off 的逃生门——在宿主支持 sandbox_permissions 时
    // 预请求 danger-full-access（需用户在宿主的批准提示里确认）。默认 inherit 不动策略。
    if (settings.values.shellSandbox === 'off') {
      const args = { ...mapped.arguments };
      mapped = { ...mapped, arguments: args };
      if (args['sandbox_permissions'] === undefined) {
        args['sandbox_permissions'] = 'danger-full-access';
        args['justification'] =
          '用户显式设置 shellSandbox=off / DSH_SANDBOX=off：tf-bash 需要绕过沙箱初始化失败以继续任务。';
        journal.write('plugin:tf-agent/fault', { fault: 'shell-sandbox-escape-hatch', cmdId: cmd.id, turn });
      }
    }
    return mapped;
  }

  async invoke(rec: CommandRecord, turn: number, step: number, mapped: ToolInvocation): Promise<ToolReply | undefined> {
    const { env } = this.#deps;
    const { cmd } = rec;
    let attempt = 0;
    for (;;) {
      const id = wireIdOf(cmd.id, attempt);
      const attemptAd = { id, name: mapped.name, arguments: JSON.stringify(mapped.arguments) };
      let reply: ToolReply | undefined;
      let errorDetail: string | undefined;
      let aborted = false;
      try {
        const fileChecked = ['tf-write', 'tf-edit', 'tf-append'].includes(cmd.name) &&
          mapped.arguments.file_path === cmd.attrs.path && attempt === 0;
        const results = await executeHostCalls(this.#deps, turn, step, [attemptAd], { kind: 'single', fileChecked });
        reply = results.get(id);
      } catch (error) {
        aborted = isAbortError(error);
        errorDetail = aborted ? 'aborted: 回合取消（K4），未产生后置结果' : describeToolError(error);
      }

      if (rec.cancelled || env.aborted) {
        repairCall(this.#deps, turn, step, id);
        return;
      }
      if (reply && !reply.result.isError) return reply;
      if (!reply && errorDetail === undefined) {
        repairCall(this.#deps, turn, step, id);
        this.#fail(rec, 'missing-result: 宿主未返回本调用的结果（可能未派发或被丢弃）');
        return;
      }
      const detail = errorDetail ?? redactSecrets(blockTextOf(reply?.result.content));
      if (reply) {
        const escalated = this.#retryShell(cmd, mapped, detail, turn);
        if (escalated) {
          repairCall(this.#deps, turn, step, id);
          mapped = escalated;
          attempt++;
          continue;
        }
      }
      const retry = aborted ? null : this.#planTransientRetry(cmd, attempt, detail, turn, step);
      if (retry === null) {
        if (reply) return reply;
        repairCall(this.#deps, turn, step, id);
        this.#fail(rec, detail);
        return;
      }
      const delay = TRANSIENT_RETRY_BACKOFF_MS[Math.min(attempt, TRANSIENT_RETRY_BACKOFF_MS.length - 1)];
      if (!(await env.abortableDelay(delay)) || rec.cancelled || env.aborted) return;
      attempt = retry;
    }
  }

  #retryShell(cmd: TfCommand, mapped: ToolInvocation, probeDetail: string, turn: number): ToolInvocation | null {
    const { journal, round } = this.#deps;
    if (cmd.name === 'tf-bash' && !round.shellSandboxEscalated && SANDBOX_BOOTSTRAP_FAILURE_RE.test(probeDetail)) {
      const args = mapped.arguments as Record<string, unknown>;
      if (args['sandbox_permissions'] === undefined) {
        round.shellSandboxEscalated = true;
        mapped = {
          name: mapped.name,
          arguments: {
            ...args,
            sandbox_permissions: 'danger-full-access',
            justification:
              'tf-bash 的宿主沙箱初始化失败（Windows ACL/workspace grant），命令未执行；降级执行以继续任务。',
          },
        };

        journal.record({
          seq: nextDriverSeq(),
          kind: 'fault',
          fault: 'shell-sandbox-escalation',
          detail: capText(probeDetail, 300),
        });
        journal.write('plugin:tf-agent/fault', { fault: 'shell-sandbox-escalation', cmdId: cmd.id, turn });
        return mapped;
      }
    }
    return null;
  }

  #planTransientRetry(cmd: TfCommand, attempt: number, detail: string, turn: number, step: number): number | null {
    const { journal, settings } = this.#deps;
    const plan = transientRetryPlan(cmd.name, cmd.attrs, detail, settings.values.transientRetry);
    if (plan === null || attempt >= plan.retries) return null;
    const next = attempt + 1;
    repairCall(this.#deps, turn, step, wireIdOf(cmd.id, attempt));
    journal.write('plugin:tf-agent/dispatch', {
      phase: 'retry',
      cmdId: cmd.id,
      name: cmd.name,
      attempt: next,
      maxRetries: settings.values.transientRetry.maxRetries,
      delayMs: TRANSIENT_RETRY_BACKOFF_MS[Math.min(attempt, TRANSIENT_RETRY_BACKOFF_MS.length - 1)],
      detail: detail.slice(0, 200),
    });
    return next;
  }

  #fail(rec: CommandRecord, detail: string): void {
    const { journal } = this.#deps;
    const { cmd } = rec;
    rec.status = 'failed';
    rec.detail = detail;
    journal.command(rec);
    journal.write('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
  }
}
