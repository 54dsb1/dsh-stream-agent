import { normalizeSha16, renderVerifyLine } from '../../kernel/content-identity.ts';
import { historyLineRef, readHistoryLines, searchHistory } from '../../kernel/history-index.ts';
import { isSecretPath, secretReadRefusalDetail } from '../../kernel/security.ts';
import { recoverHistoryDocument } from '../compaction-runtime.ts';
import { nextDriverSeq, type DriverJournal } from '../driver/journal.ts';
import { parsePlanItems, planActiveDuplicates } from '../driver/policy.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TaskState, CommandState, StepState } from '../driver/state.ts';
import type { CommandRecord } from '../driver/types.ts';
import type { FileBindings } from '../context/file-bindings.ts';
import type { HistoryArchive } from '../context/history-archive.ts';
import type { PeekExecutor } from './peek-executor.ts';
import { type ChecklistItem, RECEIPT_TABLE_MAX } from '../tool-results.ts';

// Commands answered by local state, without advertising a host tool invocation.

interface Dependencies {
  readonly env: DriverSession;
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
  readonly frame: StepState;
  readonly dispatch: CommandState;
  readonly archiveIndex: HistoryArchive;
  readonly bindings: FileBindings;
  readonly peeks: PeekExecutor;
}

export class InternalCommands {
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  changes(rec: CommandRecord): void {
    const { env, journal } = this.#deps;
    const { cmd } = rec;
    const result = env.changes.execute(cmd);
    Object.assign(rec, result);
    journal.record({
      seq: nextDriverSeq(),
      kind: 'command',
      id: cmd.id,
      name: cmd.name,
      status: result.status,
      detail: result.detail,
    });
    if (cmd.name === 'tf-revert' && result.status === 'failed') {
      journal.write('plugin:tf-agent/command', {
        cmdId: cmd.id,
        name: cmd.name,
        status: result.status,
        detail: result.detail.slice(0, 200),
      });
    }
  }

  verify(rec: CommandRecord): void {
    const { journal, settings, bindings } = this.#deps;
    const { cmd } = rec;
    if (!settings.values.contentIdentity.enabled) {
      rec.status = 'failed';
      rec.detail = 'content-identity-disabled: tf-verify 未启用（contentIdentity.enabled=false）';
      journal.command(rec);
      journal.write('plugin:tf-agent/command', {
        cmdId: cmd.id,
        name: cmd.name,
        status: 'failed',
        kind: 'content-identity-disabled',
      });
      return;
    }
    const declared = normalizeSha16(cmd.attrs['sha'] ?? '');
    if (declared === null) {
      rec.status = 'failed';
      rec.detail = `bad-sha: "${cmd.attrs['sha'] ?? ''}" 不是 16 位十六进制（sha256 截断口径）`;
      journal.command(rec);
      journal.write('plugin:tf-agent/command', {
        cmdId: cmd.id,
        name: cmd.name,
        status: 'failed',
        kind: 'bad-sha',
        detail: rec.detail.slice(0, 200),
      });
      return;
    }
    const verifyPath = cmd.attrs['path'] ?? '';
    if (settings.source.allowSensitivePaths !== true && isSecretPath(verifyPath)) {
      rec.status = 'failed';
      rec.detail = secretReadRefusalDetail(verifyPath);
      journal.command(rec);
      journal.write('plugin:tf-agent/command', {
        cmdId: cmd.id,
        name: cmd.name,
        status: 'failed',
        kind: 'secret-path',
        detail: rec.detail.slice(0, 200),
      });
      return;
    }
    const actual = bindings.diskSha16(verifyPath);
    const match = actual !== null && actual === declared;
    rec.status = 'ok';
    rec.output = renderVerifyLine(verifyPath, match ? declared : (actual ?? declared), match);
    rec.detail = match ? 'verify: match' : `verify: mismatch（磁盘哈希 ${actual ?? 'unavailable'}）`;
    // P8-r1（S2-候选）：tf-verify 是"内容已核对"的证据，同口径标验收（零正文不等于零证据）。
    journal.command(rec);
    journal.write('plugin:tf-agent/command', {
      cmdId: cmd.id,
      name: cmd.name,
      status: 'ok',
      kind: 'verify',
      path: verifyPath,
      match,
      sha: declared,
      actual: actual ?? null,
    });
  }

  history(rec: CommandRecord): void {
    const { settings, journal } = this.#deps;
    if (!settings.values.governance.enabled || !settings.values.governance.history) {
      rec.status = 'failed';
      rec.detail = 'history-disabled（compactionGovernance.enabled/history 已关闭）';
      journal.command(rec);
      return;
    }
    const { handle } = rec.cmd.attrs;
    if (handle) return this.#readHistory(rec, handle);
    this.#searchHistory(rec);
  }

  #readHistory(rec: CommandRecord, handle: string): void {
    const { env, settings, journal, archiveIndex } = this.#deps;
    const { cmd } = rec;
    const doc =
      archiveIndex.historyDocs.find(d => d.handle === handle) ??
      (env.sessionId !== undefined && settings.values.governance.wal
        ? recoverHistoryDocument(env.files.root, settings.values.governance.archiveDir, env.sessionId, handle)
        : null);
    if (doc === null) {
      rec.status = 'failed';
      rec.detail = `unknown-history-handle:${handle}（已归档 ${archiveIndex.historyDocs.length} 条；先用 queries 检索）`;
      journal.command(rec);
      journal.write('plugin:tf-agent/command', {
        cmdId: cmd.id,
        name: cmd.name,
        status: 'failed',
        detail: rec.detail,
      });
      return;
    }
    const fromRaw = cmd.attrs['from_line'];
    const toRaw = cmd.attrs['to_line'];
    const columnRaw = cmd.attrs['from_col'];
    if (
      [fromRaw, toRaw, columnRaw].some(
        value => value !== undefined && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))),
      )
    ) {
      rec.status = 'failed';
      rec.detail = 'invalid-line-range: from_line、to_line、from_col 须为安全整数';
      journal.command(rec);
      return;
    }
    const from = Number(fromRaw ?? '1');
    const to = toRaw === undefined ? Number.MAX_SAFE_INTEGER : Number(toRaw);
    const read = readHistoryLines(doc, from, to, {
      maxLines: 80,
      maxChars: 6_000,
      fromColumn: Number(columnRaw ?? '1'),
    });
    rec.status = 'ok';
    const native = this.#deps.frame.functionStep?.owns(cmd.id);
    const next =
      read.nextLine === undefined
        ? ''
        : native ? '\nNext history ' + JSON.stringify({
          handle: doc.handle, from_line: read.nextLine, ...(toRaw && { to_line: to }),
          ...(read.nextColumn && { from_col: read.nextColumn }),
        })
        : `\n续读: <tf-history handle="${doc.handle}" from_line="${read.nextLine}"${toRaw === undefined ? '' : ` to_line="${Math.max(from, to)}"`}${read.nextColumn === undefined ? '' : ` from_col="${read.nextColumn}"`}/>`;
    rec.output = `[tf-history ${historyLineRef(doc.handle, read.from, read.to)} / ${read.totalLines} lines]\n${read.text}${next}`;
    rec.detail = `${read.text.length} chars（L${read.from}-${read.to}/${read.totalLines}）`;
    journal.command(rec, { handle: doc.handle });
    journal.write('plugin:tf-agent/command', {
      cmdId: cmd.id,
      name: cmd.name,
      status: 'ok',
      handle: doc.handle,
      from: read.from,
      to: read.to,
    });
  }

  #searchHistory(rec: CommandRecord): void {
    const { journal, archiveIndex } = this.#deps;
    const { cmd } = rec;
    const native = this.#deps.frame.functionStep?.owns(cmd.id);
    const raw = cmd.attrs['queries'] ?? cmd.attrs['query'] ?? '';
    const queries = raw
      .slice(0, 2_000)
      .split(/[,;|\n]/)
      .map(s => s.trim())
      .filter(s => s !== '')
      .slice(0, 8);
    if (queries.length === 0) {
      rec.status = 'failed';
      rec.detail = 'queries-required（tf-history queries="报错关键词,文件路径" 或 query="…"）';
      journal.command(rec);
      return;
    }
    const limitRaw = cmd.attrs['limit'];
    if (limitRaw !== undefined && !/^\d+$/.test(limitRaw)) {
      rec.status = 'failed';
      rec.detail = `invalid-limit:${limitRaw}（limit 须为正整数）`;
      journal.command(rec);
      return;
    }
    archiveIndex.restoreHistoryIndex();
    const hits = searchHistory(archiveIndex.historySearchIndex(), queries, {
      chronological: cmd.attrs['chronological'] === 'true',
      limit: limitRaw === undefined ? 10 : Math.min(20, Math.max(1, Number(limitRaw))),
    });
    rec.status = 'ok';
    const historyHeader = `[tf-history hits=${hits.length}]`;
    if (hits.length === 0) {
      rec.output = `${historyHeader} 无命中：${queries.join(' / ')}（已归档 ${archiveIndex.historyDocs.length} 条；可用更短关键词或 handle 直接读）`;
      rec.detail = 'no-hits';
    } else {
      rec.output = `${historyHeader}\n${hits
        .map(hit => {
          const attrs = [`[L${hit.line}]`, `handle=${hit.handle}`];
          if (hit.tool !== undefined) attrs.push(`tool=${hit.tool}`);
          if (hit.target !== undefined && hit.target !== '') attrs.push(`target=${hit.target}`);
          attrs.push(`score=${hit.score}`);
          return `${attrs.join(' ')}\n  ${hit.snippet}`;
        })
        .join('\n')}` + (native ? '\nRead a hit with history(handle, from_line, to_line).' : '\n（用 tf-history handle=<h> from_line=<L#> to_line=<L#> 读原文）');
      rec.detail = `${hits.length} hits`;
    }
    journal.command(rec);
    journal.write('plugin:tf-agent/command', {
      cmdId: cmd.id,
      name: cmd.name,
      status: 'ok',
      queries,
      hits: hits.length,
    });
  }

  peek(rec: CommandRecord): void {
    const { journal, dispatch, peeks } = this.#deps;
    const { cmd } = rec;
    const handle = cmd.attrs['handle'] ?? '';
    // 0.5.2（审计 C-6）：receipt:N 引用空间——回执是"已发生事实"的最小凭证（路径 + 行数 +
    // 指纹），0.5.1 只把它闪一次就没了：模型跨几步后想确认"我到底写过什么"只能重读文件。
    const receiptRef = /^receipt:(\d+)$/.exec(handle.trim());
    if (receiptRef !== null) {
      const stored = dispatch.receipts.get(Number(receiptRef[1]));
      if (stored === undefined) {
        rec.status = 'ok';
        // S3-E（R3）：文案与实际行为一致——回执表会话级有界（保留最近 RECEIPT_TABLE_MAX
        // 条，超限淘汰最旧），不存在或已被淘汰都落在这条消息里。
        rec.output = `receipt:${receiptRef[1]} 不存在或已被淘汰（回执表保留最近 ${RECEIPT_TABLE_MAX} 条；可能序号超范围或已被淘汰）`;
        rec.detail = 'unknown-receipt';
        journal.command(rec);
        return;
      }
      rec.status = 'ok';
      rec.output = stored;
      rec.detail = `${stored.length} chars（receipt 引用取回）`;
      journal.command(rec);
      journal.write('plugin:tf-agent/command', {
        cmdId: cmd.id,
        name: cmd.name,
        status: 'ok',
        receipt: Number(receiptRef[1]),
      });
      return;
    }
    peeks.retrievePeek(rec, true);
  }

  plan(rec: CommandRecord): void {
    const { journal, settings, memory } = this.#deps;
    const { cmd } = rec;
    if (!settings.values.enablePlan) {
      rec.status = 'failed';
      rec.detail = 'plan-disabled: 任务清单未启用（enablePlan: false）';
      journal.command(rec);
      journal.write('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
      return;
    }
    const items = parsePlanItems(cmd.body ?? '');
    const activeDup = planActiveDuplicates(cmd.body ?? '');
    if (activeDup > 0) {
      journal.record({
        seq: nextDriverSeq(),
        kind: 'fault',
        fault: 'plan-active-duplicate',
        detail: `${activeDup} 条额外活动项声明被忽略：一次最多一个活动项（对齐上游 in_progress 唯一约束）`,
      });
      journal.write('plugin:tf-agent/plan', {
        revision: (memory.plan?.revision ?? 0) + 1,
        fault: 'plan-active-duplicate',
        ignored: activeDup,
      });
    }
    if (items.length === 0) {
      rec.status = 'failed';
      rec.detail = 'bad-plan: tf-plan body 需要至少一行清单项（格式：- [id] 描述）';
      journal.command(rec);
      journal.write('plugin:tf-agent/command', { cmdId: cmd.id, name: cmd.name, status: 'failed', detail: rec.detail });
      return;
    }
    const next = new Map<string, ChecklistItem>();
    for (const item of items) {
      next.set(item.id, { text: item.text, status: item.active ? 'in_progress' : 'open' });
    }
    const revision = (memory.plan?.revision ?? 0) + 1;
    memory.plan = { revision, items: next };
    rec.status = 'ok';
    rec.detail = `plan v${revision}: ${items.length} 个清单项`;
    journal.command(rec);
    journal.record({
      seq: nextDriverSeq(),
      kind: 'plan',
      revision,
      open: [...next.values()].filter(i => i.status === 'open').length,
      total: next.size,
    });
    journal.write('plugin:tf-agent/plan', {
      revision,
      cmdId: cmd.id,
      items: items.map(i => ({ id: i.id, text: i.text, status: next.get(i.id)!.status })),
    });
  }
}
