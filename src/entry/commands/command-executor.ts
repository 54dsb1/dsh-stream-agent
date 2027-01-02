import type { TfCommand } from '../../kernel/parser.ts';
import type { BatchExecutor } from './batch-executor.ts';
import type { DriverJournal } from '../driver/journal.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TaskState, TurnState, StepState, CommandState } from '../driver/state.ts';
import type { CommandRecord } from '../driver/types.ts';
import type { FileBindings } from '../context/file-bindings.ts';
import type { HistoryArchive } from '../context/history-archive.ts';
import type { ObservationDelivery } from '../turn/observation-delivery.ts';
import type { PeekExecutor } from './peek-executor.ts';
import type { ReadPrefetch } from '../context/read-prefetch.ts';
import { blockTextOf, contentFingerprint } from '../tool-results.ts';
import { programWindow, recordProgram } from './program-evidence.ts';
import type { TurnProgress } from '../turn/turn-progress.ts';
import { CommandAdmission } from './command-admission.ts';
import { InternalCommands } from './internal-commands.ts';
import { PtcExecutor } from './ptc-executor.ts';
import { CommandResults } from './command-results.ts';
import { ToolInvoker } from './tool-invocation.ts';
import type { ToolReply } from './tool-transport.ts';

// A single routing point. Host admission precedes every built-in and file operation.
interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
  readonly round: TurnState;
  readonly frame: StepState;
  readonly dispatch: CommandState;
  readonly archiveIndex: HistoryArchive;
  readonly progressMeter: TurnProgress;
  readonly bindings: FileBindings;
  readonly prefetcher: ReadPrefetch;
  readonly batches: BatchExecutor;
  readonly peeks: PeekExecutor;
  readonly delivery: ObservationDelivery;
}

export class CommandExecutor {
  readonly #deps: Dependencies;
  readonly #admission: CommandAdmission;
  readonly #internal: InternalCommands;
  readonly #ptc: PtcExecutor;
  readonly #tools: ToolInvoker;
  readonly #results: CommandResults;

  constructor(deps: Dependencies) {
    this.#deps = deps;
    this.#admission = new CommandAdmission(deps);
    this.#internal = new InternalCommands(deps);
    this.#ptc = new PtcExecutor(deps);
    this.#tools = new ToolInvoker(deps);
    this.#results = new CommandResults(deps);
  }

  dropStreamWrite(rec: CommandRecord, reason: 'failed' | 'exception'): void {
    const { journal, dispatch } = this.#deps;
    if (dispatch.queue.settleWrite(rec)) {
      journal.write('plugin:tf-agent/cache', { cause: 'stream-write-settled-unready', cmdId: rec.cmd.id, reason });
    }
  }

  async executeCommand(rec: CommandRecord, turn: number, step: number): Promise<void> {
    const { env, journal, settings, prefetcher, batches } = this.#deps;
    const { cmd } = rec;
    if (env.gate !== undefined) {
      const verdict = await env.gate.admit({
        action: cmd.name,
        taskId: env.taskId,
        detail:
          cmd.name === 'tf-write'
            ? `path=${cmd.attrs['path'] ?? ''}`
            : (cmd.attrs['cmd'] ?? cmd.attrs['description'] ?? cmd.attrs['path'] ?? ''),
      });
      if (verdict.verdict === 'deny') {
        rec.status = 'rejected';
        rec.detail = `${verdict.reason}: ${verdict.detail}`;
        journal.command(rec);
        journal.write('plugin:tf-agent/command', {
          cmdId: cmd.id,
          name: cmd.name,
          status: 'rejected',
          detail: rec.detail,
        });
        return;
      }
    }
    // A gate may outlive cancellation. Never start a new operation after it resolves.
    if (rec.cancelled || env.aborted || !this.#admission.admit(rec, turn, step)) return;
    // A whole-file digest or speculative snapshot cannot satisfy a projection.
    const fresh = cmd.name === 'tf-read' && (env.files.isLocalReadCommand(cmd) ||
      cmd.attrs.offset !== undefined || cmd.attrs.limit !== undefined ||
      this.#deps.delivery.projectionSpecFor(cmd) !== null ||
      env.ports.continuity?.files.conflict(cmd.attrs.path ?? ''));
    if ((cmd.name === 'tf-read' || cmd.name === 'tf-peek') && !this.#admission.needsRead(rec, fresh)) return;
    if (!fresh && cmd.name === 'tf-read' && settings.values.speculativePrefetch.enabled && prefetcher.consumePrefetch(rec))
      return;

    switch (cmd.name) {
      case 'tf-changes':
      case 'tf-diff':
      case 'tf-revert':
        return this.#internal.changes(rec);
      case 'tf-verify':
        return this.#internal.verify(rec);
      case 'tf-history':
        return this.#internal.history(rec);
      case 'tf-peek':
        return this.#internal.peek(rec);
      case 'tf-plan':
        return this.#internal.plan(rec);
      case 'tf-code':
        return this.#ptc.execute(rec);
      case 'tf-batch':
        return batches.executeBatchCommand(rec, cmd, turn, step);
      default:
        return this.#executeTool(rec, turn, step);
    }
  }

  #capture(cmd: TfCommand): boolean {
    const { env, journal } = this.#deps;
    const op =
      cmd.name === 'tf-write' ? 'write' : cmd.name === 'tf-edit' ? 'edit' : cmd.name === 'tf-append' ? 'append' : null;
    if (op === null) return false;
    env.changes.capture(cmd);
    try {
      env.ports.onIntent?.({
        cmdId: cmd.id,
        op,
        path: cmd.attrs.path ?? '',
        fingerprint: contentFingerprint(cmd.body ?? ''),
      });
    } catch (error) {
      journal.warn('F6 写前意图落盘失败（fail-open，继续派发；崩溃窗口内该写入不可判定）', error);
    }
    return true;
  }

  #settle(rec: CommandRecord, detail?: string): void {
    const { env, journal } = this.#deps;
    const ok = rec.status === 'ok' && !rec.cancelled;
    try {
      env.ports.onIntentReceipt?.({
        cmdId: rec.cmd.id,
        ok,
        detail: rec.cancelled ? 'cancelled' : (detail ?? rec.detail)?.slice(0, 120),
      });
    } catch (error) {
      journal.warn('F6 意图回执落盘失败（fail-open）', error);
    }
    env.changes.settle(rec.cmd, ok);
  }

  async #executeTool(rec: CommandRecord, turn: number, step: number): Promise<void> {
    const { env } = this.#deps;
    // prepare() can append locally. Capture the old bytes and persist the intent first.
    const writes = this.#capture(rec.cmd);
    let detail: string | undefined;
    try {
      const call = this.#tools.prepare(rec, turn);
      if (!call) {
        detail = 'no-tool-mapping';
        return;
      }
      const { settings, frame, prefetcher } = this.#deps;
      const program = !!settings.program && call.name === 'run_code' && settings.values.mode === 'a';
      const request = program ? frame.functionStep?.step.calls.find(item => item.id === rec.cmd.id) : undefined;
      // Projected reads can start before the final call list arrives.
      // They cannot mutate the workspace, and never need a session read.
      const window = settings.source.streamProbes === 'native' && request?.name === 'run_code'
        ? programWindow(env.agentRef) : undefined;
      let reply: ToolReply | undefined;
      if (call.local) {
        env.live.settleWithoutTool(turn, step);
        reply = {
          callId: rec.cmd.id,
          result: { content: [{ type: 'text', text: call.local.content }], isError: call.local.isError === true },
        };
      } else {
        reply = await this.#tools.invoke(rec, turn, step, call);
      }
      if (!reply || rec.cancelled || env.aborted) return;
      if (program) {
        const actions = window && await window(reply.callId, turn, step);
        if (rec.cancelled || env.aborted) return;
        try {
          recordProgram({
            actions, request, id: rec.cmd.id, code: call.arguments.code,
            output: blockTextOf(reply.result.content), failed: reply.result.isError,
            book: env.diagnostics.experiments, evidence: frame.evidence,
            invalidate(path) {
              rec.programMutation = true;
              if (path) prefetcher.noteFileMutation(path, false);
              else prefetcher.noteCallMutation(undefined);
            },
          });
        } catch {
          // A malformed optional host trace cannot turn a completed action
          // into a failed tool call, or make the model repeat its work.
          this.#deps.journal.write('plugin:tf-agent/note', { note: 'program-evidence-unavailable', turn, step });
        }
      }
      this.#results.publish(rec, turn, step, call, reply);
      if (rec.status === 'failed') this.dropStreamWrite(rec, 'failed');
    } finally {
      if (writes) this.#settle(rec, detail);
    }
  }
}
