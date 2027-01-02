import { renderEffectLine, shouldElideEffect } from '../../kernel/compaction.js';
                                                             
                                                        
import { projectionSpecFromAttrs,                     } from '../../kernel/tool-batch.js';
import { shouldInjectResult, toolFlowOf,               } from '../../kernel/tool-flow.js';
                                                          
                                                          
                                                            
                                                                                             
                                                                                       
import {
  CHURN_FAIL_THRESHOLD,
  CHURN_WRITE_THRESHOLD,
  REPEAT_OBSERVATION_MIN_CHARS,
  contentFingerprint,
  normalizeTaskPath,
} from '../tool-results.js';
import { WorkspaceResults } from '../workspace-results.js';

// Account for delivered observations, projections, effect summaries and deduplication.

                        
                              
                                  
                                    
                             
                            
                                    
                                  
 

export class ObservationDelivery {
           #storedResults = new WorkspaceResults({
    log: (type, fields) => this.#deps.journal.write(type, fields),
    warn: (message, error) => this.#deps.journal.warn(message, error),
  });
  /** 本请求的反馈字节分类累计（注入位点累计；request 记录写入时快照并清零）。 */
  feedbackBytes = { full: 0, dedup: 0, handle: 0 };

           #deps              ;

  constructor(deps              ) {
    this.#deps = deps;
  }

  /**
   * 0.5.0（§5.6(1)）：效果落账。动作生效即记账（目标、版本、验证状态、句柄）；
   * #commitStepDigest 折叠历史行为一行（[applied pN] …），原文按句柄保留。
   */
  recordEffect(cmd           , rec               , contentText        )       {
    const { journal, settings, memory } = this.#deps;
    if (settings.values.effectElision === false) return;
    let verify                                 = 'pass';
    // 0.7.0：跑了自检脚本、输出里明确出现失败字样 → 不能记 pass（真机 code-poly-python-scale-generator
    // 的 check 脚本只 print FAIL 不 exit 1，账本一直显示"已验证"，模型据此认为 15/17 是绿的）。
    // 只对"命令文本指向 check/test/verify/spec 脚本"生效，普通命令仍折叠，避免上下文变胖。
    if (
      (cmd.name === 'tf-bash' || cmd.name === 'tf-code') &&
      /(?:check|test|verify|spec|assert)/i.test(String(cmd.attrs['cmd'] ?? cmd.body ?? '')) &&
      /\b(?:FAIL(?:ED|URES?)?|AssertionError|Traceback \(most recent call last\)|npm ERR!)\b/i.test(contentText)
    ) {
      verify = 'unverified';
    }
    const versionMatch = /@v(\d+)$/.exec(rec.handle ?? '');
    const effectId = memory.recordEffect({
      cmdId: cmd.id,
      action: cmd.name.replace(/^tf-/, ''),
      target: cmd.attrs['path'] ?? cmd.attrs['cmd'] ?? cmd.attrs['pattern'] ?? cmd.attrs['description'] ?? cmd.id,
      ...(versionMatch !== null ? { version: Number(versionMatch[1]) } : {}),
      verify,
      ...(rec.handle !== undefined ? { handle: rec.handle } : {}),
    });
    journal.write('plugin:tf-agent/plan', {
      kind: 'effect',
      effectId,
      cmdId: cmd.id,
      action: cmd.name,
      verify,
      handle: rec.handle ?? null,
      chars: contentText.length,
    });
  }

  invalidateDeliveries(reason        )         {
    const { settings, memory } = this.#deps;
    memory.deliveredContentSeen.clear();
    memory.nativePages.clear();
    settings.peek.invalidate();
    return settings.obs.invalidateDelivered(reason);
  }

  /** 0.5.1（2.2）：反馈字节分类累计（注入位点调用；request 记录写入时快照清零）。
   *  三桶与 info_gain 三档逐字一致、可外部复算：
   *  'full' = 全量回灌；'dedup' = 去重形态（[unchanged] / 部分重叠只补新增 / 效果折叠行）；
   *  'handle' = 句柄/骨架/回执（超限、自写回验、native/code 降级）。 */
  noteFeedback(kind                             , content        )       {
    this.feedbackBytes[kind] += content.length;
  }

  /**
   * 0.5.4（P1）：这条命令的结果是否属于"delayed 成功"——模型可见面应当对它保持沉默。
   *
   * 语义（kernel/tool-flow.ts）：写/改/追加/回滚（tf-write/tf-edit/tf-append/tf-revert）
   * 成功即完成动作，正文/回执对模型是零信息增量——回执反而诱发"写→读回验→再写"循环。
   * 因此**不构造观测块、不 #noteFeedback、不记 #reportedObservations**（三者同进同退，
   * 否则账本与 wire 脱节）。
   *
   * 三条硬约束：
   *  1. **只作用于 ok**：失败一律走结构化错误块（不变量 3），绝不静默；
   *  2. **只在 auto 下生效**：`toolFlow: 'barrier-all'` = 0.5.3 语义，逐字节等价；
   *  3. **只影响"回执面"**：意图回执（onIntentReceipt）、effect 账本、`#writtenPaths`、
   *     `#settleChange`、命令记录与 ledger 全部照旧——静默的是模型可见块，不是事实记录。
   *
   * 注意与"等待"无关：下一个请求构造之前 `#drain()` 仍等**全部**在途命令（含 delayed 写）
   * 落定——静默的是成功回执，不是落定本身。否则会把未落定的写当成功（竞态）。
   */
  silentDelayedSuccess(rec               )          {
    const { settings } = this.#deps;
    if (rec.status !== 'ok') return false;
    const flow           = toolFlowOf(rec.cmd.name, settings.values.toolFlow);
    return !shouldInjectResult(flow, true);
  }

  /**
   * 0.5.4（P1）：饥饿防线升格出来的这条观测，是不是"delayed 成功"命令的观测。
   * 用 seq 反查命令（noteStep 返回的就是该 low 观测的 seq），拿到命令名再走同一条 flow 判定。
   * 未知来源（找不到命令）→ false（保守：照旧注入）。
   */
  promotedDelayedSuccess(promoted                   )          {
    const { settings, dispatch } = this.#deps;
    if (settings.values.toolFlow === 'barrier-all') return false;
    for (const rec of dispatch.commands.values()) {
      if (rec.observation?.seq === promoted.seq) return this.silentDelayedSuccess(rec);
    }
    return false;
  }

  /**
   * 0.5.4（P7c）：tf-read / tf-peek 的投影属性面。
   *  - tf-read：四个投影属性全量进入规格。`lines="a-b"` 在 tf-read 上没有其它消费者
   *    （DEFAULT_TOOL_MAPPING 只透传 offset/limit；parser 归一出的 from_line/to_line 无人读），
   *    由投影算子接管 = 行段投影生效，无双重切片。
   *  - tf-peek：剔除 `lines`——它的行段语义由 parser 归一为 from_line/to_line 消费
   *    （0.4.2 修复，现状语义）；若再进投影规格，同一窗口会被取回与投影各切一次（读错行）。
   *    select/head/count 不与任何既有属性冲突，原样进入规格。
   */
  projectionAttrsOf(cmd           )                         {
    const attrs = { ...(cmd.attrs                          ) };
    if (cmd.name === 'tf-peek') delete attrs['lines'];
    return attrs;
  }

  /** 0.5.4（P7c）：本命令的投影规格（开关关或无投影属性 → null = 行为与现状逐字节一致）。 */
  projectionSpecFor(cmd           )                        {
    const { settings } = this.#deps;
    if (settings.values.projection.enabled !== true) return null;
    return projectionSpecFromAttrs(this.projectionAttrsOf(cmd), true).spec;
  }

  /**
   * v0.6.3（R45 成本轮）：内容级重复观测判定——同一段正文本任务内第二次出现时返回一行
   * 指针（含首发请求号 / 首发句柄 / 规模），首次出现返回 null（调用方照常注入）。
   *
   * 判据只有一条：**这段文字已经在上下文里**（sha256 指纹命中）。重复回灌不改变任何事实，
   * 只增加上下文长度与模型注意力开销；模型需要局部再看时按给出的 handle + from_line/to_line
   * 走 tf-peek（原文仍在句柄目录里，逐字节可取）。
   *
   * 判定与登记分离（#markObservationDelivered）：只有**真的把整段正文注入上下文**的形态才
   * 登记。被预算降级成预览、被索引上限换成行号表的形态不登记——模型并没有拿到那段正文，
   * 下一次读取必须照常回灌，不能只收到一个"已投递"的指针。
   */
  repeatObservationNotice(
    text        ,
    handle               ,
    pending                                    ,
  )                {
    const { journal, settings, memory } = this.#deps;
    if (!settings.values.spanLedger || text.length < REPEAT_OBSERVATION_MIN_CHARS) return null;
    const fingerprint = contentFingerprint(text);
    const seen = pending?.get(fingerprint) ?? memory.deliveredContentSeen.get(fingerprint);
    if (seen === undefined) return null;
    const notice = `（同一段正文已在 req#${seen.request} 投递过，本次不重复回灌；handle=${handle ?? seen.handle}）`;
    if (notice.length >= text.length || !(handle || seen.handle)) return null;
    journal.write('plugin:tf-agent/cache', {
      cause: 'repeat-observation',
      handle: handle ?? '',
      firstHandle: seen.handle,
      firstRequest: seen.request,
      chars: text.length,
      savedChars: text.length - notice.length,
    });
    return notice;
  }

  /** 登记"这段正文已进上下文"（只对整段注入形态调用，见 #repeatObservationNotice）。 */
  markObservationDelivered(text        , handle               , pending                                    )       {
    const { settings, memory, counters } = this.#deps;
    if (!settings.values.spanLedger || text.length < REPEAT_OBSERVATION_MIN_CHARS) return;
    (pending ?? memory.deliveredContentSeen).set(contentFingerprint(text), {
      handle: handle ?? '',
      request: counters.requestCount,
      chars: text.length,
      lines: text.split('\n').length,
    });
  }

  /**
   * v0.6.3（R46 成本轮）：整文件重写 churn 提示（任务级、每路径一次）。
   *
   * 判据（全部是事实，来自本任务已落定的命令记录）：
   *   - 同一路径成功整写（tf-write/tf-append）≥ CHURN_WRITE_THRESHOLD 次；
   *   - 点名该文件（命令文本含 basename）的 tf-bash / tf-code 运行失败 ≥ CHURN_FAIL_THRESHOLD 次。
   * 符合条件的路径返回一段提示：把"整写 N 次 / 失败 M 次"与"只改几行用 tf-edit（只发 OLD/NEW）"
   * 一起给出，并允许两条出路（继续、或先收尾/把剩余验证压成一次）。不做任何强制中止——
   * 生产性调试（每次改动修掉一个新异常）不应被打断，插件只负责让 churn 可见。
   */
  churnNotices()                                        {
    const { journal, settings, memory, dispatch } = this.#deps;
    if (!settings.values.review) return [];
    const writes = new Map                ();
    for (const id of memory.taskCommandIds) {
      const rec = dispatch.commands.get(id);
      if (rec === undefined || rec.status !== 'ok') continue;
      if (rec.cmd.name !== 'tf-write' && rec.cmd.name !== 'tf-append') continue;
      const raw = rec.cmd.attrs['path'];
      if (typeof raw !== 'string' || raw === '') continue;
      const key = normalizeTaskPath(raw);
      writes.set(key, (writes.get(key) ?? 0) + 1);
    }
    const out                                        = [];
    for (const [path, writeCount] of writes) {
      if (writeCount < CHURN_WRITE_THRESHOLD) continue;
      if (memory.churnNotified.has(path)) continue;
      const base = (path.split(/[\\/]/).pop() ?? path).toLowerCase();
      let fails = 0;
      for (const id of memory.taskCommandIds) {
        const rec = dispatch.commands.get(id);
        if (rec === undefined || rec.status !== 'failed') continue;
        if (rec.cmd.name !== 'tf-bash' && rec.cmd.name !== 'tf-code') continue;
        // tf-bash 的命令文本在 attr `cmd`；tf-code 的程序体在 body/attr `cmd`——两处都看。
        const text =
          `${rec.cmd.attrs['cmd'] ?? ''}\n${rec.cmd.attrs['command'] ?? ''}\n${rec.cmd.body ?? ''}`.toLowerCase();
        if (base !== '' && text.includes(base)) fails += 1;
      }
      if (fails < CHURN_FAIL_THRESHOLD) continue;
      journal.write('plugin:tf-agent/fault', { fault: 'rewrite-churn', path, writes: writeCount, fails });
      out.push({
        path,
        text:
          `[tf-stream:churn path="${path}" writes=${writeCount} fails=${fails}]\n` +
          `（事实：本任务你已把该路径整文件重写 ${writeCount} 次，点名它的运行失败 ${fails} 次。` +
          '局部修改可用 tf-edit，只发 OLD/NEW 两段。）',
      });
    }
    return out;
  }

  storeResultIfLarge(rec               , obs                   , stage                               )                {
    const { env, settings, frame, memory, journal } = this.#deps;
    if (settings.values.contextRaw || !obs.handle) return null;
    const native = frame.functionStep?.owns(rec.cmd.id) ?? false;
    const tools = settings.program?.projection?.tools;
    const paged = native && settings.source.streamProbes === 'native' && tools?.some(t => t.name === 'read') &&
      tools.some(t => t.name === 'grep') && rec.cmd.name === 'tf-call' && rec.cmd.attrs.name === 'run_code';
    const text = this.#storedResults.store(
      rec.cmd,
      obs.handle,
      settings.obs,
      settings.values.resultStore,
      env.workspaceRoot,
      native,
      paged && stage ? opts => {
        const call = frame.functionStep?.step.calls.find(item => item.id === rec.cmd.id);
        const read = call?.name === 'read';
        // Projected reads have already passed argument validation. An explicit
        // range always starts at the exact requested location.
        const args = read ? JSON.parse(call.arguments) : undefined;
        return memory.nativePages.render(opts, settings.values.resultStore.thresholdChars, {
          read, ranged: !!args && (args.offset !== undefined || args.limit !== undefined), stage,
          note: range => journal.write('plugin:tf-agent/cache', { cause:'native-page', cmdId:rec.cmd.id, ...range }),
        });
      } : undefined,
    );
    if (native && text) frame.functionStep?.stored(obs.handle);
    return text;
  }

  /**
   * 0.5.4（P2）：把观测中间形态发成块。
   *
   * - `mergeBatchFeedback=false`（默认）：逐条 push + 逐条 `#noteFeedback`——与 P1 **逐字节一致**
   *   （块的顺序、块头、尾指引全部原样）。
   * - `true`：同批（batchId 相同）+ 同 family + 都成功 + 都要注入的**标准观测块**（≥2 条）
   *   合成一块，块内含逐条 `handle=`/`key=` 与正文，末尾一条统一 tf-peek 指引；
   *   合并块整体字符按**一次** `#noteFeedback` 计入（块的分类：成员同类取该类，混合记 handle）。
   *   非标准形态（回执 / [unchanged] / 部分重叠 / peek / changes）保持逐条，位置不变。
   *
   * 为什么按 batchId 而不按"本条流"：批次 = 实测同批（同一在途窗口），跨流步骤的同族命令
   * 本来就不该被拼成一块（那是两个请求两次反馈，模型已经看过了）。
   *
   * 读注入预算（readFeedbackBudgetPerRequest）**不受合并影响**：成员正文在收集阶段就按原预算
   * 逐个累减（合并只省掉块头/尾的包装字符），所以预算口径 = "合并块正文一次计入"，既不少扣
   * （不会超发）也不虚增（合并块实发字符 ≤ 已扣字符）。
   */
  emitObservationEntries(
    blocks                                          ,
    entries                             ,
    noteFeedback                                                              ,
  )       {
    const { settings } = this.#deps;
    if (!settings.values.mergeBatchFeedback) {
      for (const entry of entries) {
        blocks.push({ role: 'user', content: entry.content });
        noteFeedback(entry.kind, entry.content);
      }
      return;
    }
    const consumed = new Set        ();
    for (let i = 0; i < entries.length; i += 1) {
      if (consumed.has(i)) continue;
      const entry = entries[i] ;
      const group           = [i];
      const merge = entry.merge;
      if (merge !== undefined) {
        for (let j = i + 1; j < entries.length; j += 1) {
          if (consumed.has(j)) continue;
          const other = entries[j] .merge;
          if (other === undefined) continue;
          if (other.batchId !== merge.batchId || other.family !== merge.family) continue;
          group.push(j);
        }
      }
      if (group.length <= 1) {
        blocks.push({ role: 'user', content: entry.content });
        noteFeedback(entry.kind, entry.content);
        continue;
      }
      for (const idx of group) consumed.add(idx);
      const members = group.map(idx => entries[idx] .merge );
      const first = members[0] ;
      const parts = members.map(m => `--- handle=${m.handle} key=${m.key} ---\n${m.body}`);
      const merged =
        `[tf-stream:observation batch=${first.batchId} family=${first.family} count=${members.length}]\n` +
        `${parts.join('\n')}\n` +
        '（细节用 tf-peek handle="<上列任一句柄>" from_line=.. to_line=.. 取回）';
      blocks.push({ role: 'user', content: merged });
      // 分类口径：成员同类取该类；混合（部分是全文、部分被截断/预算降级）记 handle
      // ——合并块里只要有一条是"指针形态"，整块就不能吹成全量回灌（字节口径可复算）。
      const kinds = new Set(group.map(idx => entries[idx] .kind));
      noteFeedback(kinds.size === 1 ? entry.kind : 'handle', merged);
    }
  }

  /**
   * 0.5.0（§5.6(1)）：给定命令 id，若其效果已落账、验证通过、且不在最近
   * effectElisionKeepRecent 个效果内 → 返回 [applied pN] 一行（效果压缩的折叠形态）；
   * 否则 null（原始输出照常回灌）。
   */
  elidableEffectLineFor(cmdId        )                {
    const { settings, memory } = this.#deps;
    if (settings.values.effectElision === false) return null;
    const index = memory.effectIndex(cmdId);
    if (index === undefined) return null;
    return this.#effectLineIfElidable(memory.effects[index] , index);
  }

  /**
   * 0.5.0（§5.6(1)）：块内容级的效果折叠判定（压缩路径）——块内容含某已折叠效果的
   * 句柄（观测块 / 回灌块 / digest 行）→ 该块折叠为 [applied pN] 一行。
   */
  elidableEffectLineForBlock(content        )                {
    const { settings, memory } = this.#deps;
    if (settings.values.effectElision === false) return null;
    for (const [index, effect] of memory.effects.entries()) {
      if (effect.handle === undefined) continue;
      if (!content.includes(effect.handle)) continue;
      const line = this.#effectLineIfElidable(effect, index);
      if (line !== null) return line;
    }
    return null;
  }

  #effectLineIfElidable(effect             , index        )                {
    const { settings, memory } = this.#deps;
    // 0.5.2：折叠门槛由用户定义——未设（0）= 不折叠（保留全部效果行）。
    if (settings.values.effectElisionKeepRecent <= 0) return null;
    const recencyFromNewest = memory.effects.length - 1 - index;
    if (!shouldElideEffect(effect.verify, recencyFromNewest, settings.values.effectElisionKeepRecent)) return null;
    return renderEffectLine({
      effectId: effect.effectId,
      action: effect.action,
      target: effect.target,
      ...(effect.version !== undefined ? { version: effect.version } : {}),
      verify: effect.verify,
      ...(effect.handle !== undefined ? { handle: effect.handle } : {}),
    });
  }
}
