import {
  COLD_MIN_GAIN_CHARS,
  coldRewriteGain,
  extractObservationFields,
  lifecycleColdRewrites,
} from '../../kernel/result-lifecycle.js';
                                                          
import { COLD_DEFERRAL_MAX, LIFECYCLE_MARKS_MAX } from '../driver/policy.js';
                                                          
                                                            
                                                       
import { contentFingerprint } from '../tool-results.js';
import { relative } from 'node:path';

// Age result handles only at a committed compaction boundary.

                        
                              
                                  
                                    
                                  
 

export class ResultRetirement {
           #deps              ;
  /** 0.5.4（P7b）：已执行的压缩边界序号（lifecycle 龄期计数的时钟；只在压缩边界内推进）。 */
  #compactionSeq = 0;
  /** 0.5.4（P7b）：handle → 首次存活压缩边界的序号（降冷龄期表；P7b 关闭时不增长）。 */
  #lifecycleMarks = new Map                ();
  /** P8-r2（S3-3）：连续"低于 minClearChars 推迟"的次数（超过 COLD_DEFERRAL_MAX 强制清理）。 */
  #lifecycleDeferrals = 0;

  constructor(deps              ) {
    this.#deps = deps;
  }

  applyResultLifecycleCold()       {
    const { env, journal, settings, bindings } = this.#deps;
    const cfg = settings.values.resultLifecycle;
    if (!cfg.enabled) return;
    this.#compactionSeq += 1;
    const before = settings.renderer.stableMessages().slice(1); // 追加区（去 system 前缀）
    // H2-⑧：占位行的 path/sha 由句柄解析（obs 文件绑定 + 内容指纹）——模型可用 tf-verify
    // 校验后再决定是否重读（H2-⑥ 联动）。
    const resolveMeta = (handle        )                                              => {
      const binding = settings.obs.fileBindingOf(handle);
      const meta                                  = {};
      if (binding !== undefined && binding.path !== '') {
        meta.path = binding.path;
        // P8-r2（S3-2）：冷行 sha 与压缩边界内容状态块**同源**（磁盘 sha16，且与 tf-read
        // 同闸：密钥/超大跳过）。此前用句柄正文指纹——内容是登记时的旧文，与磁盘现状
        // 不一致时冷行给出的 sha 是假证据（tf-verify 会误判）。
        try {
          const rel = relative(env.files.root, binding.path);
          const disk = bindings.diskSha16Detailed(rel !== '' && !rel.startsWith('..') ? rel : binding.path);
          if (disk.sha !== null) meta.sha = disk.sha;
        } catch {
          // 解析/读取失败 → 退化到句柄指纹（不编造）。
        }
      }
      if (meta.sha === undefined) {
        const content = settings.obs.contentOf(handle);
        if (content !== null) meta.sha = contentFingerprint(content);
      }
      return Object.keys(meta).length > 0 ? meta : undefined;
    };
    const rewrites = lifecycleColdRewrites(
      before.map(m => m.content),
      this.#lifecycleMarks,
      this.#compactionSeq,
      cfg.coldAfterCompactions,
      { resolveMeta },
    );
    // P8-r2（S3-8）：龄期表有界（512；超出淘汰最旧插入项）。键是句柄、长会话可无界增长。
    if (this.#lifecycleMarks.size > LIFECYCLE_MARKS_MAX) {
      let overflow = this.#lifecycleMarks.size - LIFECYCLE_MARKS_MAX;
      for (const key of this.#lifecycleMarks.keys()) {
        if (overflow <= 0) break;
        this.#lifecycleMarks.delete(key);
        overflow -= 1;
      }
    }
    // H2-⑧②：先算"本批可清字节"，低于阈值整批推迟（改写不发生——历史逐字节不变）。
    // 推迟时 marks 已推进（龄期照常增长，不会死锁），下一压缩边界重新尝试。
    // S3-3（P8-r1）：占位行可能比原块还长（短观测块）——那类块**降冷即负收益**（saved 为负、
    // 历史字节反而涨，且 renderer 的 savedChars 会变负）。只对"原块长 > 占位行 + 余量"的块降冷；
    // 短块跳过并落 skipped-too-short 台账（不静默）。余量取 COLD_MIN_GAIN_CHARS（低于它的
    // 收益不值得一次历史改写 + 缓存失效）。
    const skippedTooShort           = [];
    const effective = rewrites.map((r, i) => {
      if (r === null) return null;
      if (coldRewriteGain(before[i] .content, r) < COLD_MIN_GAIN_CHARS) {
        skippedTooShort.push(i);
        return null;
      }
      return r;
    });
    if (skippedTooShort.length > 0) {
      journal.write('plugin:tf-agent/cache', {
        cause: 'result-lifecycle-cold',
        compactionSeq: this.#compactionSeq,
        event: 'skipped-too-short',
        blocks: skippedTooShort.length,
        minGainChars: COLD_MIN_GAIN_CHARS,
      });
    }
    const plannedCount = effective.filter(r => r !== null).length;
    const plannedSaved = effective.reduce(
      (n, r, i) => (r !== null ? n + Math.max(0, before[i] .content.length - r.length) : n),
      0,
    );
    if (plannedCount > 0 && cfg.minClearChars > 0 && plannedSaved < cfg.minClearChars) {
      // P8-r2（S3-3）：minClearChars 推迟有**次数上限**——推迟不冻结龄期，但若每个边界都
      // 只清一点点，历史永远不降冷（缓存反复失效 + 上下文永不收缩）。连续推迟 3 次后
      // 强制清理（超限即执行），并落 forced-after-deferrals 台账。
      this.#lifecycleDeferrals += 1;
      if (this.#lifecycleDeferrals <= COLD_DEFERRAL_MAX) {
        journal.write('plugin:tf-agent/cache', {
          cause: 'result-lifecycle-cold',
          compactionSeq: this.#compactionSeq,
          event: 'deferred-below-threshold',
          savedChars: plannedSaved,
          minClearChars: cfg.minClearChars,
          coldAfterCompactions: cfg.coldAfterCompactions,
          deferral: this.#lifecycleDeferrals,
        });
        return;
      }
      journal.write('plugin:tf-agent/cache', {
        cause: 'result-lifecycle-cold',
        compactionSeq: this.#compactionSeq,
        event: 'forced-after-deferrals',
        savedChars: plannedSaved,
        minClearChars: cfg.minClearChars,
        deferrals: this.#lifecycleDeferrals,
      });
    }
    this.#lifecycleDeferrals = 0;
    const saved = settings.renderer.rewriteAppendContents((_block, index) => effective[index] ?? null);
    const coldedHandles = effective
      .map((r, i) => (r !== null ? (extractObservationFields(before[i] .content)?.handle ?? '') : ''))
      .filter(h => h !== '');
    journal.write('plugin:tf-agent/cache', {
      cause: 'result-lifecycle-cold',
      compactionSeq: this.#compactionSeq,
      coldBlocks: saved.rewritten,
      savedChars: Math.max(0, saved.savedChars),
      coldAfterCompactions: cfg.coldAfterCompactions,
      minClearChars: cfg.minClearChars,
      ...(coldedHandles.length > 0 ? { handles: coldedHandles } : {}),
    });
  }
}
