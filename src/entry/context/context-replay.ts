import {
  CONTENT_STATE_MAX_LINES,
  renderContentStateBlock,
  type ContentStateEntry,
} from '../../kernel/content-identity.ts';
import { capFeedbackText } from '../../kernel/obs.ts';
import type { RenderMessage } from '../../kernel/render.ts';
import { nextDriverSeq, type DriverJournal } from '../driver/journal.ts';
import { CONTENT_STATE_TOTAL_BYTES } from '../driver/policy.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TaskState, TurnState } from '../driver/state.ts';
import type { FileBindings } from './file-bindings.ts';
import type { ObservationDelivery } from '../turn/observation-delivery.ts';
import type { ReadPrefetch } from './read-prefetch.ts';
import { contentFingerprint } from '../tool-results.ts';
import { CONTENT_STATE_MAX_FILE_BYTES } from '../workspace-files.ts';
import { statSync } from 'node:fs';

// Rebuild durable context after rebases and deliver explicitly requested observation replays.

interface Dependencies {
  readonly journal: DriverJournal;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
  readonly round: TurnState;
  readonly bindings: FileBindings;
  readonly prefetcher: ReadPrefetch;
  readonly delivery: ObservationDelivery;
}

export class ContextReplay {
  /** P8-r1（S2-2）：上一次 durable 重放块的内容指纹（状态块文本 / 笔记条目集）。
   *  相同则跳过重放——否则每过一次压缩边界都无条件追加一份，上下文单调增长且反复失效缓存。 */
  #lastContentStateReplay: string | null = null;
  #lastNotesReplay: string | null = null;

  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  /** 把待回灌的重复命令物化成注入块（仅在轮到它们进入下一次请求时调用）。
   *  0.5.0：回灌侧上限 readFeedbackLimit 缺省 0 = 不截断（读取侧 maxReadChars 已控住，§7.5）；
   *  效果压缩（§5.6(1)）：被回灌命令的效果已落账、验证通过且不在最近 keepRecent 个效果内
   *  → 折叠为 [applied pN] 一行（丢弃原始输出正文，原文按句柄 tf-peek 可取回）。 */
  materializeReplays(): RenderMessage[] {
    const { journal, settings, round, delivery } = this.#deps;
    if (round.pendingReplays.length === 0) return [];
    const limit = settings.values.readFeedbackLimit;
    const out: RenderMessage[] = [];
    for (const item of round.pendingReplays) {
      // 效果折叠优先：旧效果不再重发原始输出（重复付费），一行效果 + 句柄取回路径
      const effectLine = delivery.elidableEffectLineFor(item.cmdId);
      if (effectLine !== null) {
        const folded = `[tf-stream:replay id=${item.cmdId} name=${item.name} handle=${item.handle}]\n${effectLine}\n（原始输出已按效果压缩折叠；原文用 tf-peek handle="${item.handle}" from_line=.. to_line=.. 取回）`;
        delivery.noteFeedback('dedup', folded);
        out.push({ role: 'user', content: folded });
        journal.record({
          seq: nextDriverSeq(),
          kind: 'observation',
          handle: item.handle,
          key: `replay:${item.cmdId}`,
          infoGain: 'full',
          reason: 'duplicate-replay-folded',
        });
        journal.write('plugin:tf-agent/command', {
          cmdId: item.cmdId,
          name: item.name,
          status: 'duplicate-replay-folded',
          handle: item.handle,
        });
        continue;
      }
      const content = settings.obs.peek(item.handle, 1, Number.MAX_SAFE_INTEGER);
      if (content === null || content === '') continue;
      // P1-1：回灌同样受"任意工具结果"上限约束。此前只认 readFeedbackLimit（默认 0 = 不截断），
      // 于是幂等重发一条大输出命令会把原文整段重新灌回上下文——这是 tf-* 面最大的单块注入口。
      // 两个上限都在位时取较小值；都为 0 才是真的不限制。
      // 0.5.3 修复：tf-read 不叠加 toolResultChars——读取面有自己的双旋钮（maxReadChars /
      // readFeedbackLimit），且 limits.md 的口径就是"非 tf-read"。旧写法让模型重读大文件时
      // 只拿回 8192 字符却被告知"这是原结果"，据此改文件就会改错。
      const toolCap = item.name === 'tf-read' ? 0 : settings.values.toolResultChars;
      const effectiveCap = limit > 0 && toolCap > 0 ? Math.min(limit, toolCap) : Math.max(limit, toolCap);
      const cappedReplay = capFeedbackText(content, effectiveCap);
      const body = cappedReplay.text;
      // v0.6.3（R45 成本轮）：重复命令回灌同样过内容级去重——用同 id 重发同一条大读取时，
      // 原实现把整段原文再灌一次（tf-read 的 cap 为 0 = 不截断，最大单块注入口）。同一段
      // 正文已在上下文里时只发一行指针，内容没变就不必再付一次注意力成本。
      const replayRepeat = cappedReplay.truncated ? null : delivery.repeatObservationNotice(body, item.handle);
      const replayContent =
        replayRepeat !== null
          ? `[tf-stream:replay id=${item.cmdId} name=${item.name} handle=${item.handle}]\n` +
            '这条命令与之前完全相同（幂等）：没有重复执行。\n' +
            `${replayRepeat}`
          : `[tf-stream:replay id=${item.cmdId} name=${item.name} handle=${item.handle}]\n` +
            '这条命令与之前完全相同（幂等）：没有重复执行，以下回灌它的原结果。\n' +
            `${body}\n（需要其它行段用 tf-peek handle="${item.handle}" from_line=.. to_line=..）`;
      if (replayRepeat === null && !cappedReplay.truncated) delivery.markObservationDelivered(body, item.handle);
      // v0.4.3（P0-7①）：原结果完整回灌 = full；超限截断形态 = handle（头 + 句柄）。
      delivery.noteFeedback(
        replayRepeat !== null ? 'dedup' : cappedReplay.truncated ? 'handle' : 'full',
        replayContent,
      );
      if (cappedReplay.truncated) {
        journal.write('plugin:tf-agent/cache', {
          cause: 'tool-result-capped',
          cmdId: item.cmdId,
          tool: item.name,
          site: 'replay',
          omittedChars: cappedReplay.omitted,
          cap: effectiveCap,
        });
      }
      out.push({
        role: 'user',
        content: replayContent,
      });
      journal.record({
        seq: nextDriverSeq(),
        kind: 'observation',
        handle: item.handle,
        key: `replay:${item.cmdId}`,
        infoGain: 'full',
        reason: 'duplicate-replay',
      });
      journal.write('plugin:tf-agent/command', {
        cmdId: item.cmdId,
        name: item.name,
        status: 'duplicate-replay',
        handle: item.handle,
        chars: content.length,
      });
    }
    round.pendingReplays = [];
    return out;
  }

  /**
   * 压缩边界 durable 重放块（H2-⑥c + H2-⑨）：内容状态块 + 最近笔记块。
   * 只在 dropAppendHead / rebase 之后、下一请求 render 之前调用（durable 前缀一部分，
   * appendHistory 只追加——前缀不变量不破）。空条目不产生块（前缀逐字节不变）。
   */
  appendDurableReplayBlocks(): void {
    const { journal, settings, memory, bindings, prefetcher } = this.#deps;
    // H2-⑥(c)：内容状态块（path → 当前 sha → 句柄，最近优先，上限 64 行）。
    // 哈希源 = 磁盘现状（tf-verify / expect_sha 同一口径）；句柄 = 该路径最近一次登记的观测。
    // S2-2（P8-r1）：与上次重放内容**相同则跳过**（连续压缩且文件未变 → 不重复追加；
    //   条目集变化/内容更新才重放）。S2-3（P8-r1）：path 渲染前归一到 projectDir 相对
    //   （与 tf-verify / tf-read 入参同口径；盘符/绝对前缀不进模型可见块）。
    if (settings.values.contentIdentity.enabled) {
      const entries: ContentStateEntry[] = [];
      // S3-4：单文件 > 1MB 不进状态块（同步读大文件会卡事件循环；跳过并记账，不静默）。
      // 哈希侧另有 path+mtime+size 缓存（#diskSha16Detailed），同文件跨边界不重复读。
      // P8-r3（S3-9）：单文件门之外再加**总字节上限**——64 条 × 1MB 的同步读同样是秒级卡顿；
      // 累计超过 CONTENT_STATE_TOTAL_BYTES 即停止（记账 skipped-byte-budget，不静默）。
      let skippedTooLarge = 0;
      let skippedByBudget = 0;
      let totalBytes = 0;
      for (const e of settings.obs.contentIdentityEntries(CONTENT_STATE_MAX_LINES)) {
        let size = 0;
        try {
          const info = statSync(e.path);
          size = info.size;
        } catch {
          continue; // 文件已消失：不进状态块（不编造哈希）
        }
        if (totalBytes + size > CONTENT_STATE_TOTAL_BYTES) {
          skippedByBudget += 1;
          continue;
        }
        totalBytes += size;
        const detailed = bindings.diskSha16Detailed(e.path, CONTENT_STATE_MAX_FILE_BYTES);
        if (detailed.reason === 'too-large') {
          skippedTooLarge += 1;
          continue;
        }
        if (detailed.sha === null) continue; // 密钥路径：不进状态块（不编造哈希）
        entries.push({ path: prefetcher.prefetchRelPathOf(e.path), sha: detailed.sha, handle: e.handle });
      }
      if (skippedTooLarge > 0) {
        journal.write('plugin:tf-agent/cache', {
          cause: 'content-state-replay',
          event: 'skipped-too-large',
          files: skippedTooLarge,
          maxBytes: CONTENT_STATE_MAX_FILE_BYTES,
        });
      }
      if (skippedByBudget > 0) {
        journal.write('plugin:tf-agent/cache', {
          cause: 'content-state-replay',
          event: 'skipped-byte-budget',
          files: skippedByBudget,
          totalBytes,
          maxTotalBytes: CONTENT_STATE_TOTAL_BYTES,
        });
      }
      const block = renderContentStateBlock(entries);
      const fingerprint = block === null ? null : contentFingerprint(block);
      if (block !== null && fingerprint !== this.#lastContentStateReplay) {
        this.#lastContentStateReplay = fingerprint;
        settings.renderer.appendHistory({ role: 'user', content: block });
        journal.write('plugin:tf-agent/cache', { cause: 'content-state-replay', paths: entries.length });
      } else if (block !== null) {
        // 跳过也必须可复核（不静默）：事实是"状态未变，已在上次块中"。
        journal.write('plugin:tf-agent/cache', {
          cause: 'content-state-replay',
          event: 'skipped-unchanged',
          paths: entries.length,
        });
      }
    }
    // H2-⑨：最近 N 条笔记以紧凑块保留进 durable 区（检索索引——「哪一轮知道什么」）。
    // S2-2（P8-r1）：条目集（轮次+内容）未变则不重复重放。
    if (settings.noteSectionOn() && memory.noteLog.length > 0) {
      const recent = memory.noteLog.slice(-settings.values.noteLog.keepRecent);
      const lines = recent.map(n => `t${n.turn}s${n.step}: ${n.text}`);
      const fingerprint = contentFingerprint(lines.join('\n'));
      if (fingerprint !== this.#lastNotesReplay) {
        this.#lastNotesReplay = fingerprint;
        const block = ['[tf-stream:notes] 压缩前最近笔记（轮次:内容；供检索，非命令）', ...lines].join('\n');
        settings.renderer.appendHistory({ role: 'user', content: block });
        journal.write('plugin:tf-agent/note', { event: 'compacted', kept: lines.length, total: memory.noteLog.length });
      } else {
        journal.write('plugin:tf-agent/note', {
          event: 'compacted-skipped-unchanged',
          kept: lines.length,
          total: memory.noteLog.length,
        });
      }
    }
  }

  /**
   * P8-r1（S2-2 补强）：压缩/段边界把上次重放的 durable 块丢出上下文时，作废指纹——
   * 否则"内容未变 → 跳过重放"会让状态块/笔记块从模型视图里彻底消失（事实不再可见）。
   */
  forgetDurableReplayIfDropped(dropped: readonly string[]): void {
    if (dropped.length === 0) return;
    if (this.#lastContentStateReplay !== null && dropped.some(t => t.startsWith('[tf-stream:content-state]'))) {
      this.#lastContentStateReplay = null;
    }
    if (this.#lastNotesReplay !== null && dropped.some(t => t.startsWith('[tf-stream:notes]'))) {
      this.#lastNotesReplay = null;
    }
  }
}
