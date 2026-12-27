import type { TfCommand } from '../../kernel/parser.ts';
import { redactSecrets } from '../../kernel/security.ts';
import { projectOutput } from '../../kernel/tool-batch.ts';
import { nextDriverSeq, type DriverJournal } from '../driver/journal.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TaskState, CommandState } from '../driver/state.ts';
import type { CommandRecord } from '../driver/types.ts';
import type { ReadPrefetch } from '../context/read-prefetch.ts';
import { blockTextOf, contentFingerprint, describeToolError, isAbortError } from '../tool-results.ts';
import { type BatchPlan, type BatchItem, planBatch } from './batch-plan.ts';
import { executeHostCalls, type ToolReply } from './tool-transport.ts';

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
  readonly dispatch: CommandState;
  readonly prefetcher: ReadPrefetch;
}

interface Outcome {
  sections: string[];
  status: Map<number, 'ok' | 'failed'>;
  reads: Array<{ path: string; content: string }>;
  okCount: number;
}

export class BatchExecutor {
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  /** One host dispatch and one command receipt, even with partial failures.
   * Each successful item can also be retrieved by handle. */
  async executeBatchCommand(rec: CommandRecord, cmd: TfCommand, turn: number, step: number): Promise<void> {
    const { env, journal, settings } = this.#deps;
    const plan = planBatch(settings, env.sessionCwd ?? env.workspaceRoot, cmd);
    if (!plan.ok) {
      rec.status = 'failed';
      rec.detail = plan.detail;
      journal.record({
        seq: nextDriverSeq(),
        kind: 'command',
        id: cmd.id,
        name: cmd.name,
        status: 'failed',
        detail: plan.detail,
      });
      journal.write('plugin:tf-agent/command', {
        cmdId: cmd.id,
        name: cmd.name,
        status: 'failed',
        kind: plan.kind,
        detail: plan.detail.slice(0, 300),
      });
      return;
    }
    const calls = plan.items.flatMap(it =>
      it.kind === 'call'
        ? [
            {
              id: it.callId,
              name: it.mapped.name,
              arguments: JSON.stringify(it.mapped.arguments),
            },
          ]
        : [],
    );
    let results: Map<string, ToolReply> | undefined;
    let missing = 'missing-result: 宿主未返回该调用的结果';
    try {
      results = await executeHostCalls(this.#deps, turn, step, calls, { kind: 'batch' });
    } catch (error) {
      missing = isAbortError(error)
        ? 'aborted: 回合取消（K4），未产生后置结果'
        : `execute-error: ${describeToolError(error)}`;
    }
    if (rec.cancelled || env.aborted) return;
    const outcome: Outcome = { sections: [], status: new Map(), reads: [], okCount: 0 };
    for (const item of plan.items) {
      this.#project(outcome, item, results?.get(item.callId), plan.head, missing);
    }
    this.#publish(rec, plan, outcome);
  }

  #project(out: Outcome, it: BatchItem, reply: ToolReply | undefined, head: number, missing: string): void {
    const { settings, dispatch, prefetcher } = this.#deps;
    const label = `op=${it.opIndex} tool=${it.tool}${it.target !== '' ? ` target=${it.target}` : ''}`;
    const fail = (reason: string) => {
      out.sections.push(`--- ${label} status=failed ---\n${redactSecrets(reason)}`);
      out.status.set(it.opIndex, 'failed');
    };
    const success = (text: string) => {
      out.sections.push(`--- ${label} status=ok ${text}`);
      out.okCount++;
      // A failure in a forEach expansion stays visible even if later items succeed.
      if (!out.status.has(it.opIndex)) out.status.set(it.opIndex, 'ok');
    };
    if (it.kind === 'empty') return success('zero-hit ---\n（glob 未命中任何文件）');
    if (it.kind === 'error') return fail(it.error);
    if (!reply) return fail(missing);
    const redacted = redactSecrets(blockTextOf(reply.result.content));
    if (reply.result.isError) return fail(redacted.slice(0, 500));
    const proj = projectOutput(redacted, it.projection, head);
    if ('error' in proj) return fail(proj.error);
    const obs = settings.obs.observe({
      tool: it.tool,
      ok: true,
      key: `${it.tool}:${it.target}:${it.callId}`,
      content: redacted,
      callId: it.callId,
    });
    dispatch.reportedObservations.add(obs.seq);
    if (it.tool === 'tf-read') {
      out.reads.push({ path: prefetcher.prefetchRelPathOf(it.target), content: redacted.slice(0, 20_000) });
    }
    success(
      `lines=${proj.matched}${it.projection.count === true ? ' count=true' : ''} ---\n${proj.text || '（无输出/无命中行）'}`,
    );
  }

  #publish(rec: CommandRecord, plan: BatchPlan, outcome: Outcome): void {
    const { settings, memory, journal, dispatch } = this.#deps;
    const { cmd } = rec;
    const { opCount, items } = plan;
    const { sections, okCount, reads, status } = outcome;
    const aggregate = sections.join('\n');
    const obs = settings.obs.observe({
      tool: 'tf-batch',
      ok: okCount > 0,
      key: `batch:${cmd.id}`,
      content: aggregate,
      callId: cmd.id,
    });
    dispatch.reportedObservations.add(obs.seq);
    rec.observation = obs;
    rec.handle = obs.handle ?? undefined;
    rec.batchReadSources = reads.length ? reads : undefined;
    memory.batchFingerprints.set(cmd.id, contentFingerprint(aggregate));
    const counts = { cmdId: cmd.id, name: cmd.name, ops: opCount, items: items.length, ok: okCount };
    if (!okCount) {
      const reasons = sections
        .slice(0, 4)
        .map(s => s.replaceAll('\n', ' '))
        .join('；');
      rec.status = 'failed';
      rec.detail = `batch-all-failed: 0/${opCount} 个操作成功——${reasons}`.slice(0, 900);
      journal.command(rec);
      journal.write('plugin:tf-agent/command', { ...counts, status: 'failed', kind: 'batch-all-failed' });
      return;
    }
    rec.status = 'ok';
    rec.output = `[tf-stream:observation batch=${cmd.id} ops=${opCount} ok=${okCount}]\n${aggregate}`;
    rec.detail = `${okCount}/${items.length} 项成功，${rec.output.length} chars（投影后）`;
    journal.command(rec, { handle: rec.handle });
    journal.write('plugin:tf-agent/command', {
      ...counts,
      status: 'ok',
      maxParallel: settings.values.maxParallelToolCalls,
      chars: rec.output.length,
      opStatus: [...status].map(([op, state]) => ({ op, status: state })),
    });
  }
}
