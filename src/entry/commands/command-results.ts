import { failureDetail } from '../../kernel/obs.ts';
import type { TfCommand } from '../../kernel/parser.ts';
import { sha256Text } from '../compaction-runtime.ts';
import { nextDriverSeq, type DriverJournal } from '../driver/journal.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TaskState, TurnState, StepState } from '../driver/state.ts';
import type { CommandRecord } from '../driver/types.ts';
import type { FileBindings } from '../context/file-bindings.ts';
import type { ObservationDelivery } from '../turn/observation-delivery.ts';
import type { ReadPrefetch } from '../context/read-prefetch.ts';
import { MAX_ERROR_DETAIL_CHARS } from '../tool-mapping.ts';
import {
  WRITE_BODY_COMMANDS,
  blockTextOf,
  decodeUtf16TextFile,
  normalizeTaskPath,
  observationKey,
  observationToolName,
  shellFailed,
  writeDiskBrief,
  writeDiskSummary,
} from '../tool-results.ts';
import type { TurnProgress } from '../turn/turn-progress.ts';
import { resolve } from 'node:path';
import type { ToolInvocation } from './tool-invocation.ts';
import type { ToolReply } from './tool-transport.ts';

// Normalize one completed attempt, update evidence and notify dependent caches.

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
  readonly round: TurnState;
  readonly frame: StepState;
  readonly progressMeter: TurnProgress;
  readonly bindings: FileBindings;
  readonly prefetcher: ReadPrefetch;
  readonly delivery: ObservationDelivery;
}

export class CommandResults {
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  publish(rec: CommandRecord, turn: number, step: number, mapped: ToolInvocation, first: ToolReply): void {
    const { env, journal, settings, round, bindings, delivery } = this.#deps;
    const { cmd } = rec;
    const { contentText, isError, writtenBody } = this.#normalize(rec, turn, step, mapped, first);
    const observation = settings.obs.observe({
      tool: observationToolName(cmd),
      ok: !isError,
      key: observationKey(cmd),
      content: contentText,
      callId: cmd.id,
    });
    rec.observation = observation;
    // 0.6.2（第四轮）：写句柄的取回正文 = 落盘后的文件内容（不影响观测本身）。
    if (writtenBody !== null && observation.handle !== null) {
      settings.obs.overrideRetrievedContent(observation.handle, writtenBody);
    }
    // 0.6.0（PE-3）：tf-read 成功 → 登记句柄的文件快照（path/mtimeMs/size）；
    // tf-peek 之前用它做 stat 校验——文件被外部改动后不得把旧文冒充当前内容。
    // 写入成功时也登记内容句柄，以便用文件版本判断是否过期。
    // stat/纪元可核对；随后 #noteFileMutation 用 keepHandle 把新句柄提升到新纪元。
    if ((cmd.name === 'tf-read' || WRITE_BODY_COMMANDS.has(cmd.name)) && !isError) {
      bindings.registerFileBinding(cmd, observation.handle);
    }
    if (!isError) {
      this.#observeRevision(cmd, contentText);
      const files = env.ports.continuity?.files;
      if (files) {
        if (cmd.name === 'tf-read' || WRITE_BODY_COMMANDS.has(cmd.name)) files.observe(cmd.attrs.path ?? '');
        if (cmd.name === 'tf-rm') files.confirmMissing(cmd.attrs.path ?? '');
        if (cmd.name === 'tf-mv') {
          files.confirmMissing(cmd.attrs.from ?? '');
          files.observe(cmd.attrs.to ?? '');
        }
      }
      if (cmd.name === 'tf-rm') env.revisionGuard.invalidate(cmd.attrs.path ?? '');
      if (cmd.name === 'tf-mv') {
        env.revisionGuard.invalidate(cmd.attrs.from ?? '');
        env.revisionGuard.invalidate(cmd.attrs.to ?? '');
      }
    } else if (cmd.name === 'tf-read' && env.ports.continuity?.files.confirmMissing(cmd.attrs.path ?? '')) {
      env.revisionGuard.invalidate(cmd.attrs.path ?? '');
    }
    journal.record({
      seq: nextDriverSeq(),
      kind: 'observation',
      handle: observation.handle,
      key: observationKey(cmd),
      infoGain: observation.info_gain,
      reason: observation.reason,
    });

    if (isError) {
      rec.status = 'failed';
      const hint = cmd.name === 'tf-bash' ? env.shell.shadowDiagnostic(contentText) : '';
      rec.detail = hint + failureDetail(contentText, MAX_ERROR_DETAIL_CHARS - hint.length);
      rec.handle = observation.handle ?? undefined;
      // P8-r3（S2-1）：写失败 → 从同流写序表移除（失败已在 #collectIssues/台账可见；
      // 留在表里会让同流读永远等一个不会 ok 的写）。
      journal.command(rec);
      journal.write('plugin:tf-agent/command', {
        cmdId: cmd.id,
        name: cmd.name,
        status: 'failed',
        detail: rec.detail.slice(0, 200),
      });
      return;
    }
    rec.status = 'ok';
    // P8-r2（S2-2）：barrier 成功 → run 谓词缓存键推进（tf-bash 可能改代码/环境；
    // 旧「通过」结论不得被下一条 final 复用）。
    // P8-r3（S2-3）：只读命令（ls / git status 等）不推进——否则看一眼就白跑一次全量测试。
    // 0.5.1（1.1）：阻塞式提问的 pending 形态 → 本回合 awaiting（用户在 UI 里还能回答）。
    // 宿主 dsh-tool-ask-user 的 timed ask 在等待超时后返回 {pending:true,...}；
    // 有答案批次时返回 {answers:[...]}——后者不是 awaiting，模型应继续工作。
    if (cmd.name === 'tf-ask' && /"pending"\s*:\s*true/.test(contentText)) {
      round.askPending = { cmdId: cmd.id, question: cmd.attrs['q'] ?? '' };
    }
    rec.detail = WRITE_BODY_COMMANDS.has(cmd.name)
      ? `written ${(cmd.body ?? '').length} chars`
      : `${contentText.length} chars`;
    rec.handle = observation.handle ?? undefined;
    this.#recordMutation(rec, mapped);
    delivery.recordEffect(cmd, rec, contentText);
    journal.command(rec, { handle: rec.handle, infoGain: observation.info_gain });
    journal.write('plugin:tf-agent/command', {
      cmdId: cmd.id,
      name: cmd.name,
      status: 'ok',
      handle: rec.handle,
      infoGain: observation.info_gain,
      // v0.4.2：写入类命令的 chars = 写入正文的大小（与 digest 一致），不是回执包装长度。
      // P8-r3（S2-5）：非写族记实际注入正文长度（旧实现恒 0，账本 chars 对读命令无意义）。
      chars: WRITE_BODY_COMMANDS.has(cmd.name) ? (cmd.body ?? '').length : contentText.length,
    });
  }

  #normalize(rec: CommandRecord, turn: number, step: number, mapped: ToolInvocation, first: ToolReply) {
    const { env, journal, settings, memory, frame, bindings } = this.#deps;
    const { cmd } = rec;
    let contentText = blockTextOf(first?.result?.content);
    let isError = first?.result?.isError === true || shellFailed(mapped.name, first?.result);
    if (isError && cmd.name === 'tf-edit' && mapped.name === 'edit' && cmd.attrs['replace_all'] !== 'true') {
      const multiple = /old_string matched (\d+) times\b/i.exec(contentText);
      if (multiple && Number(multiple[1]) > 1) {
        contentText += '\n' + bindings.editConflictHint(cmd, Number(multiple[1]));
      }
    }
    // v0.6.3（成本轮）：宿主 read 对 UTF-16 文本（PowerShell `>` 重定向的产物）只回
    // "binary file"——模型随后重写脚本、换文件名、再读回，55085/585 各烧 2-5 步。
    // 读失败且是 binary 时，插件自己按 BOM/null 字节嗅探解码（只认 UTF-16 文本，
    // 真二进制/xlsx zip 原样保持失败），成功则按正常读取注入。
    if (cmd.name === 'tf-read' && isError && /binary file/i.test(contentText)) {
      const base = env.sessionCwd ?? env.workspaceRoot ?? process.cwd();
      const rel = cmd.attrs['path'] ?? '';
      let abs = '';
      try {
        abs = rel === '' ? '' : resolve(base, rel);
      } catch {
        abs = '';
      }
      const decoded = abs === '' ? null : decodeUtf16TextFile(abs, cmd.attrs['offset'], cmd.attrs['limit']);
      if (decoded !== null) {
        contentText = `${decoded.text}\n（编码探测：该文件是 ${decoded.encoding} 文本，宿主 read 报 binary；已按文本解码显示）`;
        isError = false;
        journal.write('plugin:tf-agent/command', {
          cmdId: cmd.id,
          name: cmd.name,
          kind: 'utf16-read-fallback',
          encoding: decoded.encoding,
          chars: decoded.text.length,
        });
      }
    }
    if (cmd.name === 'tf-bash') {
      if (isError)
        journal.write('plugin:tf-agent/fault', { fault: 'shell-execution-failed', cmdId: cmd.id, turn, step });
      else if (settings.values.mode === 'a') {
        const command = cmd.attrs['cmd'] ?? cmd.attrs['command'] ?? cmd.body ?? '';
        // Hash small successful pairs only. No raw command or output survives in
        // the experiment book. Repeated work is observable, never skipped.
        const fingerprint = command && command.length <= 32768 && contentText.length <= 65536 &&
          contentText.trim() && contentText.trim() !== '(no output)' && !contentText.includes('[truncated')
          ? sha256Text(JSON.stringify([mapped.name, mapped.arguments, contentText])) : undefined;
        frame.evidence.add(command, contentText, fingerprint);
      }
      contentText = env.shell.feedback(cmd, mapped.name, contentText, isError);
    }
    if (!isError && WRITE_BODY_COMMANDS.has(cmd.name) && (cmd.attrs['path'] ?? '') !== '') {
      const shadowHint = env.shell.noteScript(cmd.attrs['path'] ?? '');
      // 写成功结果只走回执/句柄，不进易变观测全文；必须作为显式 user note 注入下一请求。
      if (shadowHint !== null) memory.pendingNotes.push(shadowHint);
    }
    // 0.6.2：host read 会把单行截到 2000 字符且不提供字符级续读提示。检测到截断标记时
    // 追加一条精确 offset_chars 的续读指令（读文件只为算偏移，不改变原观察内容）。
    if (cmd.name === 'tf-read' && !isError && /\(line truncated to \d+ chars?\)/i.test(contentText)) {
      contentText += `\n${env.files.readTruncationHint(cmd.attrs['path'] ?? '')}`;
    }
    // 0.6.2（第四轮）：写类命令的**取回正文**改为落盘后的文件内容。宿主 write 的回包只是
    // "Wrote N bytes / Created file"，tf-peek 用它等于只拿到元数据——回验纪律明确指引
    // "需要原文用 tf-peek"，这是那条指引必须真实成立的前提。
    // 注意：不改观测内容本体（分类/[unchanged]/写→读去重都按工具回包口径，保持现状），
    // 只覆盖该句柄的取回正文（peek 的唯一读取源）。读不到就保留原回包，不编造。
    const writtenBody =
      !isError && WRITE_BODY_COMMANDS.has(cmd.name) && (cmd.attrs['path'] ?? '') !== ''
        ? env.files.writtenFileText(cmd.attrs['path'])
        : null;
    // v0.6.3（C 组）：落盘事实摘要（字节数/末字节/尾换行）直接跟在工具回执后。
    // 宿主 write 回包只有 "Created file / Wrote N bytes"，模型为确认字节与末尾换行反复
    // tf-read、写 2-3 份等价校验脚本（long-lb2 约 16% 输出耗在 BOM/字节/换行自证上）。
    // 只在**成功落盘且取回正文非 null**时追加；不改 writtenBody/句柄取回正文（peek 仍是原文）。
    if (writtenBody !== null && !contentText.includes('落盘校验')) {
      contentText += `\n${writeDiskSummary(writtenBody)}`;
    }
    // v0.6.3：落盘事实另存一份短摘要（digest/ACK 用；观测本身仍是 handle 档不注入）。
    if (writtenBody !== null) memory.writeDiskById.set(cmd.id, writeDiskBrief(writtenBody));
    return { contentText, isError, writtenBody };
  }

  #observeRevision(cmd: TfCommand, contentText: string): void {
    const { env, settings, delivery } = this.#deps;
    // 4.1：tf-read 成功 → 登记文件读观察（全文或行段），供后续 tf-edit/append 的 revision 守卫。
    if (cmd.name === 'tf-read' && env.ports.revisionFacts !== undefined) {
      const readPath = cmd.attrs['path'] ?? '';
      const rev = env.ports.revisionFacts.revision(readPath);
      if (rev !== null) {
        const off = cmd.attrs['offset'];
        const lim = cmd.attrs['limit'];
        const hasRange = off !== undefined || lim !== undefined;
        // 0.6.1 审计 P2：投影（select/head/lines/where/count）与行锚索引只把部分内容
        // 投给模型，不能登记成"全文读过"——否则 guardEdit 会放行未读行的编辑。
        const projectionOnly = env.files.isLocalReadCommand(cmd) || delivery.projectionSpecFor(cmd) !== null ||
          /\(line truncated to \d+ chars?\)/i.test(contentText);
        const indexOnly =
          settings.values.peekIndex &&
          settings.values.maxReadChars > 0 &&
          contentText.length > settings.values.maxReadChars;
        if (!projectionOnly && !indexOnly) {
          const start = off !== undefined && /^\d+$/.test(off) ? Number(off) : 1;
          const end = lim !== undefined && /^\d+$/.test(lim) ? start + Number(lim) : Number.MAX_SAFE_INTEGER;
          env.revisionGuard.observeRead(readPath, rev, hasRange ? { start, end } : undefined);
        }
      }
    }
    // 4.1：写后推进版本（避免连续编辑被自身写入的版本前进误判冲突）。
    if (
      (cmd.name === 'tf-write' || cmd.name === 'tf-edit' || cmd.name === 'tf-append') &&
      env.ports.revisionFacts !== undefined
    ) {
      const writePath = cmd.attrs['path'] ?? '';
      const rev = env.ports.revisionFacts.revision(writePath);
      // Only a successful whole-file write establishes a new full baseline.
      // Re-sampling at the next write would silently authorize external edits.
      if (rev !== null && cmd.name === 'tf-write') env.revisionGuard.observeRead(writePath, rev);
      else if (rev !== null) env.revisionGuard.noteWrite(writePath, rev);
    }
  }

  #recordMutation(rec: CommandRecord, mapped: ToolInvocation): void {
    const { memory, progressMeter, prefetcher } = this.#deps;
    const { cmd } = rec;
    if (
      (cmd.name === 'tf-write' || cmd.name === 'tf-edit' || cmd.name === 'tf-append') &&
      typeof cmd.attrs['path'] === 'string' &&
      cmd.attrs['path'] !== ''
    ) {
      // 修复限制 1：登记本任务自写路径（tf-read 命中时只注入回执，掐断"写→读回验"循环）
      memory.writtenPaths.add(normalizeTaskPath(cmd.attrs['path']));
      // 最新写入的内容句柄可以在版本变化时保留。
      if (rec.handle) {
        memory.writeHandleByPath.set(normalizeTaskPath(cmd.attrs['path']), rec.handle);
      }
    } else if (cmd.name === 'tf-mv' && typeof cmd.attrs['to'] === 'string' && cmd.attrs['to'] !== '') {
      memory.writtenPaths.add(normalizeTaskPath(cmd.attrs['to']));
      if (typeof cmd.attrs['from'] === 'string' && cmd.attrs['from'] !== '') {
        memory.writtenPaths.delete(normalizeTaskPath(cmd.attrs['from']));
        memory.writeHandleByPath.delete(normalizeTaskPath(cmd.attrs['from']));
      }
    } else if (cmd.name === 'tf-rm' && typeof cmd.attrs['path'] === 'string' && cmd.attrs['path'] !== '') {
      memory.writtenPaths.delete(normalizeTaskPath(cmd.attrs['path']));
      memory.writeHandleByPath.delete(normalizeTaskPath(cmd.attrs['path']));
    } else if (cmd.name === 'tf-mkdir' && typeof cmd.attrs['path'] === 'string' && cmd.attrs['path'] !== '') {
      memory.writtenPaths.add(normalizeTaskPath(cmd.attrs['path']));
    }
    // S2-2（不变量 2）：写族成功落定 → 预取缓存同路径条目立即失效（写序不破）。
    // P8-r2（S2-6）：tf-call 的写族工具（write/edit/apply_patch/office…）同样失效；
    // 路径不可得（内环写 / 无路径参数写类工具）→ 整表失效。全部统一走 #noteFileMutation
    //（连带 #diskShaCache 条目作废，S3-5）。
    if (cmd.name === 'tf-write' || cmd.name === 'tf-edit' || cmd.name === 'tf-append') {
      prefetcher.noteFileMutation(cmd.attrs['path'] ?? '');
    } else if (cmd.name === 'tf-mv') {
      prefetcher.noteFileMutation(cmd.attrs['from'] ?? '');
      prefetcher.noteFileMutation(cmd.attrs['to'] ?? '');
    } else if (cmd.name === 'tf-rm' || cmd.name === 'tf-mkdir') {
      prefetcher.noteFileMutation(cmd.attrs['path'] ?? '');
    } else if (cmd.name === 'tf-call' && !rec.programMutation && progressMeter.isMutationOk(rec)) {
      prefetcher.noteCallMutation(mapped.arguments);
    }
  }
}
