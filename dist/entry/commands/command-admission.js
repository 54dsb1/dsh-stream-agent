import { normalizeSha16, renderReceiptUnchangedLine } from '../../kernel/content-identity.js';
import { isSecretPath, secretReadRefusalDetail } from '../../kernel/security.js';
import { projectionSpecFromAttrs } from '../../kernel/tool-batch.js';
import { nextDriverSeq,                    } from '../driver/journal.js';
import { EXPECT_SHA_MIN_BYTES } from '../driver/policy.js';
                                                          
                                                            
                                                    
                                                        
                                                                
                                                                           
import { normalizeTaskPath } from '../tool-results.js';

// Synchronous checks run after host admission and before any local or remote mutation.

                        
                              
                                  
                                    
                             
                                  
                                         
 

export class CommandAdmission {
           #deps              ;

  constructor(deps              ) {
    this.#deps = deps;
  }

  admit(rec               , turn        , step        )          {
    return (
      this.#checkRevision(rec, turn, step) && this.#checkOverwrite(rec, turn, step) && this.#checkSensitivePath(rec)
    );
  }

  #isSelfWrittenPath(path        )          {
    const { memory } = this.#deps;
    const key = normalizeTaskPath(path).replace(/^\.\//, '');
    for (const written of memory.writtenPaths) {
      if (written.replace(/^\.\//, '') === key) return true;
    }
    return false;
  }

  #checkRevision(rec               , turn        , step        )          {
    const { env, journal, settings } = this.#deps;
    const { cmd } = rec;
    if (
      (cmd.name === 'tf-write' || cmd.name === 'tf-edit' || cmd.name === 'tf-append') &&
      env.ports.revisionFacts !== undefined
    ) {
      const targetPath = cmd.attrs['path'] ?? '';
      // 0.6.2 修复（Bug B）：本任务自写文件再次改写被 read_required 误拒（写后 noteWrite
      // 在无读观察时是空操作）——自写即视为已读，在守卫判定前按当前 revision 登记全文读
      // 观察。只对自写路径生效：模型没写过的已有文件仍必须先 tf-read（read_required 不变）。
      if (targetPath !== '' && this.#isSelfWrittenPath(targetPath)) {
        const rev = env.ports.revisionFacts.revision(targetPath);
        if (rev !== null) env.revisionGuard.observeRead(targetPath, rev);
      }
      const verdict = env.revisionGuard.guardEdit(targetPath, env.ports.revisionFacts, {
        exactEdit: cmd.name === 'tf-edit',
        targetRange:
          cmd.attrs['offset'] !== undefined && /^\d+$/.test(cmd.attrs['offset'])
            ? { start: Number(cmd.attrs['offset']), end: Number(cmd.attrs['offset']) + 1 }
            : undefined,
      });
      // 0.6.4（模式 A / 复核关闭）：整文件 tf-write 是显式覆盖，不再要求先读；
      // 记一次当前 revision 观察后放行（省一个"先读再写"请求；edit/append 仍受保护）。
      // 0.6.5（失败归因）：这里的旁路原先只记 note、不改 verdict，紧接着仍走 reject——
      // modeA 承诺的"整文件覆盖不要求先读"实际从未生效（code-lcb-abc390_f 第 1 步先
      // read-required-bypassed、后 w1 rejected:read_required，随后三次重试把正文写成
      // `...`）。现在旁路自成一个 allow 分支，reject 只对未旁路的 deny 生效。
      const readRequiredBypassed =
        verdict.verdict === 'deny' &&
        settings.values.review === false &&
        cmd.name === 'tf-write' &&
        verdict.reason === 'read_required';
      if (readRequiredBypassed) {
        const rev = env.ports.revisionFacts.revision(targetPath);
        if (rev !== null) env.revisionGuard.observeRead(targetPath, rev);
        journal.write('plugin:tf-agent/note', {
          note: 'read-required-bypassed',
          level: 'debug',
          path: targetPath,
          rev: rev ?? 'null',
          turn,
          step,
        });
      }
      if (verdict.verdict === 'deny' && !readRequiredBypassed) {
        rec.status = 'rejected';
        rec.detail = `${verdict.reason}: ${verdict.detail}`;
        journal.command(rec);
        journal.write('plugin:tf-agent/command', {
          cmdId: cmd.id,
          name: cmd.name,
          status: 'rejected',
          reason: verdict.reason,
          detail: verdict.detail,
        });
        return false;
      }
    }
    return true;
  }

  #checkOverwrite(rec               , turn        , step        )          {
    const { env, journal } = this.#deps;
    const { cmd } = rec;
    if (cmd.name === 'tf-write' && (cmd.body ?? '').trim() === '') {
      const rawPath = cmd.attrs['path'] ?? '';
      const existingBytes = rawPath === '' ? null : env.files.nonEmptyTargetBytes(rawPath);
      if (existingBytes !== null && existingBytes > 0) {
        const reason = '目标文件已有内容';
        rec.status = 'failed';
        rec.detail =
          `empty-overwrite-rejected: ${rawPath} ${reason}，本次正文为空，未改动。参数可能缺失或被截断。` +
          '写入时请在开始与结束标签之间提供原文，例如 <tf-write path="demo.py">\nprint(42)\n</tf-write>。修正后使用新 id。';
        journal.command(rec);
        journal.write('plugin:tf-agent/command', {
          cmdId: cmd.id,
          name: cmd.name,
          status: 'failed',
          kind: 'empty-overwrite',
          path: rawPath,
          bytes: existingBytes,
        });
        journal.record({
          seq: nextDriverSeq(),
          kind: 'fault',
          fault: 'empty-overwrite-guard',
          detail: `${rawPath}（${existingBytes} 字节）`,
        });
        journal.write('plugin:tf-agent/fault', {
          fault: 'empty-overwrite-guard',
          path: rawPath,
          bytes: existingBytes,
          turn,
          step,
        });
        return false;
      }
    }
    return true;
  }

  #checkSensitivePath(rec               )          {
    const { journal, settings } = this.#deps;
    const { cmd } = rec;
    if (
      settings.source.allowSensitivePaths !== true &&
      (cmd.name === 'tf-read' || cmd.name === 'tf-grep' || cmd.name === 'tf-glob')
    ) {
      const pathAttr = cmd.attrs['path'] ?? '';
      const includeAttr = cmd.attrs['include'] ?? '';
      const secretHit = isSecretPath(pathAttr)
        ? pathAttr
        : includeAttr !== '' && isSecretPath(includeAttr)
          ? includeAttr
          : null;
      if (secretHit !== null) {
        rec.status = 'failed';
        rec.detail = secretReadRefusalDetail(secretHit);
        journal.command(rec);
        journal.write('plugin:tf-agent/command', {
          cmdId: cmd.id,
          name: cmd.name,
          status: 'failed',
          kind: 'secret-path',
          detail: rec.detail.slice(0, 200),
        });
        return false;
      }
    }
    return true;
  }

  needsRead(rec               )          {
    const { env, journal, settings, bindings, delivery } = this.#deps;
    const { cmd } = rec;
    if (
      settings.values.contentIdentity.enabled &&
      (cmd.name === 'tf-read' || cmd.name === 'tf-peek') &&
      cmd.attrs['expect_sha'] !== undefined
    ) {
      // 0.5.4 调整批次：expect_sha 大小门控（用户 2026-12-03 裁决）——目标内容 < 2048 字节时
      // 属性被忽略（按普通读取全文返回）；小文件走"一行回执"省不下字节，反而多一次哈希/台账。
      // ≥ 2048 维持现行为（匹配 → 一行回执零正文）。不可得（缺失/超大/密钥）→ 维持现行为。
      const targetBytes = bindings.contentBytesFor(cmd);
      if (targetBytes !== null && targetBytes < EXPECT_SHA_MIN_BYTES) {
        journal.write('plugin:tf-agent/command', {
          cmdId: cmd.id,
          name: cmd.name,
          kind: 'expect-sha-skipped-too-small',
          bytes: targetBytes,
          minBytes: EXPECT_SHA_MIN_BYTES,
        });
      } else {
        const expectSha = normalizeSha16(cmd.attrs['expect_sha'] ?? '');
        if (expectSha === null) {
          rec.status = 'failed';
          rec.detail = `bad-expect-sha: "${cmd.attrs['expect_sha']}" 不是 16 位十六进制（sha256 截断口径）`;
          journal.command(rec);
          journal.write('plugin:tf-agent/command', {
            cmdId: cmd.id,
            name: cmd.name,
            status: 'failed',
            kind: 'bad-expect-sha',
            detail: rec.detail.slice(0, 200),
          });
          return false;
        }
        const actual = bindings.contentSha16For(cmd);
        if (actual !== null && actual === expectSha) {
          rec.status = 'ok';
          // S3-10（P8-r1）：回执里给出的 tf-peek 指引必须有真实句柄——回执路径登记一次 obs
          // 观测（tf-read = 磁盘正文；tf-peek = 声明的句柄本身）。此前文案恒说"用 tf-peek"，
          // 但模型手里没有任何句柄可指（指引与事实不一致）。
          const receiptHandle = bindings.receiptObservationHandle(cmd, expectSha);
          rec.output = renderReceiptUnchangedLine(expectSha, receiptHandle, cmd.name === 'tf-peek' ? 'handle' : 'disk');
          rec.detail = 'unchanged-sha: 内容与 expect_sha 一致（零正文回执）';
          // 0.6.1 审计 P2：expect_sha 命中是"确认过当前内容"的读取，必须与普通 tf-read
          // 同口径登记读观察——否则紧随的 tf-edit 被 revision guard 判 read_required。
          if (cmd.name === 'tf-read' && env.ports.revisionFacts !== undefined) {
            const readPath = cmd.attrs['path'] ?? '';
            const rev = env.ports.revisionFacts.revision(readPath);
            if (rev !== null) env.revisionGuard.observeRead(readPath, rev);
          }
          journal.command(rec);
          journal.write('plugin:tf-agent/command', {
            cmdId: cmd.id,
            name: cmd.name,
            status: 'ok',
            kind: 'unchanged-sha',
            sha: expectSha,
            handle: receiptHandle !== '' ? receiptHandle : null,
          });
          return false;
        }
        // 失配 / 哈希不可得（文件缺失、超大）→ 照常执行（正文照给）。
        journal.write('plugin:tf-agent/command', {
          cmdId: cmd.id,
          name: cmd.name,
          status: 'expect-sha-miss',
          expected: expectSha,
          actual: actual ?? null,
        });
      }
    }
    if (cmd.name === 'tf-read' || cmd.name === 'tf-peek') {
      const verdict = projectionSpecFromAttrs(delivery.projectionAttrsOf(cmd), settings.values.projection.enabled);
      if (verdict.error !== null) {
        rec.status = 'failed';
        rec.detail = `${verdict.error}（投影属性来自本 ${cmd.name} 的 select/head/count 声明；修正或去掉 select 后重发）`;
        journal.command(rec);
        journal.write('plugin:tf-agent/command', {
          cmdId: cmd.id,
          name: cmd.name,
          status: 'failed',
          kind: 'bad-select-regex',
          detail: rec.detail.slice(0, 200),
        });
        return false;
      }
    }
    return true;
  }
}
