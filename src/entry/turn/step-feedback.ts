import { capFeedbackText } from '../../kernel/obs.ts';
import { redactSecrets } from '../../kernel/security.ts';
import type { DriverJournal } from '../driver/journal.ts';
import type { DriverReport } from '../driver/report.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TaskState, StepState, DriverCounters, CommandState } from '../driver/state.ts';
import type { ObservationEntry, StructuredIssue } from '../driver/types.ts';
import type { ObservationDelivery } from './observation-delivery.ts';
import { renderPlanDiff, suggestFor } from '../tool-results.ts';
import { ObservationFeedback } from './observation-feedback.ts';

// A model response may complete without sending its provisional feedback. Keep
// delivery state private to this batch until the next request is selected.
export class FeedbackBatch {
  readonly blocks: Array<{ role: 'user'; content: string }> = [];
  readonly seen: TaskState['deliveredContentSeen'] = new Map();
  highInjected = false;
  readonly #pending: Array<() => void> = [];
  #committed = false;

  readonly stage = (apply: () => void): void => {
    if (this.#committed) throw new Error('feedback already committed');
    this.#pending.push(apply);
  };

  commit(): void {
    if (this.#committed) return;
    this.#committed = true;
    for (const apply of this.#pending) apply();
    this.#pending.length = 0;
  }
}

interface Dependencies {
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
  readonly frame: StepState;
  readonly counters: DriverCounters;
  readonly dispatch: CommandState;
  readonly reporter: DriverReport;
  readonly delivery: ObservationDelivery;
}

export class StepFeedback {
  readonly #observations: ObservationFeedback;
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
    this.#observations = new ObservationFeedback(deps);
  }

  collectIssues(): StructuredIssue[] {
    const { frame, dispatch } = this.#deps;
    const issues: StructuredIssue[] = [];
    for (const rec of dispatch.pendingFeedback) {
      if (rec.status === 'failed' || rec.status === 'rejected') {
        if (dispatch.reportedIssues.has(rec.cmd.id)) continue;
        issues.push({
          cmdId: rec.cmd.id,
          name: rec.cmd.name,
          target: redactSecrets(rec.cmd.attrs['path'] ?? rec.cmd.attrs['cmd'] ?? rec.cmd.attrs['handle'] ?? ''),
          // P8-r2（S1-2）：出口双保险——任何失败 detail 进模型可见错误块前统一脱敏
          //（不变量 6：错误块是模型可见面；局部拼装可能漏过 redactSecrets）。
          reason: redactSecrets(rec.detail ?? 'unknown'),
          suggestion: rec.missingDependencies
            ? `依赖 ${rec.missingDependencies.join(', ')} 未成功（失败或不存在）。请检查依赖 id 是否正确，或改道重发本命令。`
            : suggestFor(rec.cmd),
        });
      }
    }
    for (const [cmdId, rejection] of frame.stepRejected) {
      if (dispatch.reportedIssues.has(cmdId)) continue;
      issues.push({
        cmdId,
        name: rejection.name,
        target: rejection.target,
        reason: redactSecrets(rejection.detail),
        suggestion: '请换一个新的命令 id 重发；同 id 已被不同内容或正在执行的命令占用。',
      });
    }
    return issues;
  }

  buildInjections(issues: readonly StructuredIssue[]): FeedbackBatch {
    const { memory, dispatch } = this.#deps;
    const batch = new FeedbackBatch();
    this.#appendDiagnostics(batch, issues);
    this.#observations.append(batch);
    this.#appendDirectResults(batch);
    const probes = this.#deps.frame.streamResults;
    const result = probes?.size ? probes.feedback(dispatch.commands) : '';
    if (result) batch.blocks.push({ role: 'user', content: result });
    this.#appendContext(batch);
    batch.stage(() => {
      dispatch.commitFeedback();
      for (const [hash, entry] of batch.seen) memory.deliveredContentSeen.set(hash, entry);
    });
    return batch;
  }

  #appendDiagnostics(batch: FeedbackBatch, issues: readonly StructuredIssue[]): void {
    const { memory, frame, dispatch, delivery } = this.#deps;
    const { blocks, stage } = batch;
    for (const issue of issues) {
      if (!frame.streamResults?.take(issue.cmdId, issue.reason) && !frame.functionStep?.take(issue.cmdId, issue.reason))
        blocks.push({
          role: 'user',
          content: `[tf-stream:error id=${issue.cmdId} cmd=${issue.name}${issue.target ? ` target=${issue.target}` : ''}] ${issue.reason}\n建议：${issue.suggestion}`,
        });
      // S2-A（R3）：登记随确认发送延迟（collect 不再即登记）——不发请求的收束装配
      // 丢弃块时，失败在下一装配重新收集并注入（不变量 3：失败必须可见）。
      stage(() => dispatch.reportedIssues.add(issue.cmdId));
    }
    for (const refusal of memory.branchRefusals) {
      const block = `[tf-stream:error id=${refusal.cmdId} cmd=tf-on] branch-refused: ${refusal.reason}`;
      blocks.push({ role: 'user', content: block });
      // S3-5 纪律：状态消费随确认发送延迟（不发请求的收束装配不吞块、不虚报反馈字节）。
      stage(() => delivery.noteFeedback('handle', block));
    }
    if (memory.branchRefusals.length > 0) {
      const consumed = memory.branchRefusals.length;
      stage(() => {
        memory.branchRefusals.splice(0, consumed);
      });
    }
    for (const notice of delivery.churnNotices()) {
      blocks.push({ role: 'user', content: notice.text });
      stage(() => {
        memory.churnNotified.add(notice.path);
        delivery.noteFeedback('dedup', notice.text);
      });
    }
  }

  #appendDirectResults(batch: FeedbackBatch): void {
    const { settings, memory, frame, dispatch, delivery } = this.#deps;
    const { blocks, stage } = batch;
    const dedupLocal = new Map<string, string>();
    for (const rec of dispatch.pendingFeedback) {
      if (rec.status !== 'ok') continue;
      const { id, name } = rec.cmd;
      const output = rec.output ?? '';
      const add = (kind: ObservationEntry['kind'], content: string, native = false) => {
        if (!native || !frame.functionStep?.take(id, content)) blocks.push({ role: 'user', content });
        stage(() => {
          delivery.noteFeedback(kind, content);
        });
      };
      if ((name === 'tf-read' || name === 'tf-peek') && output.startsWith('[tf-stream:receipt] unchanged')) {
        add('handle', output, true);
      } else if (name === 'tf-verify') {
        add('handle', output);
      } else if (delivery.silentDelayedSuccess(rec)) {
        continue;
      } else if (name === 'tf-peek') {
        const peekContent = `[tf-stream:peek handle=${rec.cmd.attrs['handle'] ?? ''} lines=${rec.cmd.attrs['from_line'] ?? 1}-${rec.cmd.attrs['to_line'] ?? 'end'}]\n${rec.output ?? ''}`;
        add(output.startsWith('[unchanged]') ? 'dedup' : 'full', peekContent, true);
      } else if (name === 'tf-history') {
        add('full', frame.functionStep?.owns(id) ? output : `[tf-stream:history id=${id}]\n${output}`, true);
      } else if (name === 'tf-changes' || name === 'tf-diff' || name === 'tf-revert') {
        add('full', `[tf-stream:${name.slice(3)} id=${id}]\n${output}`);
      } else if (name === 'tf-batch') {
        const fp = memory.batchFingerprints.get(rec.cmd.id);
        const prevId = fp !== undefined ? (dedupLocal.get(fp) ?? memory.batchDedupIndex.get(fp)) : undefined;
        if (fp !== undefined && prevId !== undefined && prevId !== rec.cmd.id) {
          const refContent =
            `[tf-stream:observation batch=${rec.cmd.id} dedup=${prevId}]` +
            ` 与批次 ${prevId} 的聚合结果相同（sha256 一致，不重灌全文）；` +
            `原文行段用 tf-peek handle="${rec.handle ?? ''}" 取回`;
          add('handle', refContent);
          continue;
        }
        if (fp !== undefined) {
          dedupLocal.set(fp, rec.cmd.id);
          stage(() => memory.batchDedupIndex.set(fp, rec.cmd.id));
        }
        const stored = rec.observation !== undefined ? delivery.storeResultIfLarge(rec, rec.observation) : null;
        // 0.6.1 审计 P2：无 projectDir / resultStore=false / 落盘失败时，聚合块此前整块
        // 直入请求，绕过 toolResultChars。与第 2 段同口径兜底截断。
        const batchContent = stored ?? capFeedbackText(rec.output ?? '', settings.values.toolResultChars).text;
        add('handle', batchContent);
      }
    }
  }

  #appendContext(batch: FeedbackBatch): void {
    const { settings, memory, reporter } = this.#deps;
    const { blocks, stage } = batch;
    if (settings.values.enablePlan && memory.plan !== null) {
      const plan = memory.plan;
      const announced = memory.planAnnounced;
      const planBlock = renderPlanDiff(plan.revision, plan.items, announced);
      if (planBlock !== null) blocks.push({ role: 'user', content: planBlock });
      stage(() => {
        memory.planAnnounced = plan.items;
      });
    }

    // Expose an optional checklist count to the host only.
    const digest = reporter.stateDigestLine();
    if (digest && digest !== reporter.lastDigestInjected) {
      stage(() => {
        reporter.lastDigestInjected = digest;
        reporter.pushRuntimeContext(digest);
      });
    }

    // 仅在下一请求实际发送时消费工具诊断。
    if (memory.pendingNotes.length > 0) {
      const consumedNotes = memory.pendingNotes.length;
      for (const note of memory.pendingNotes) blocks.push({ role: 'user', content: note });
      stage(() => {
        memory.pendingNotes.splice(0, consumedNotes);
      });
    }

    // 5. 原生 tool_call 结果（阻塞通道回灌，任意档都注入——它们是模型的即时需求）
    if (memory.pendingNativeBlocks.length > 0) {
      // S3-5（R2）：消费延迟到确认发送——收束装配白烧原生结果是 R2 点名的核心形态
      //（块被丢弃但队列已清空，跨回合续跑时原生结果永不注入）。
      const consumedNative = memory.pendingNativeBlocks.length;
      blocks.push(...memory.pendingNativeBlocks);
      stage(() => {
        memory.pendingNativeBlocks.splice(0, consumedNative);
      });
    }
  }
}
