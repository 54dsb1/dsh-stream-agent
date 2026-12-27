import { hasUnparsedInvoke } from '../../kernel/parser.js';
import { redactSecrets } from '../../kernel/security.js';
import { STEP_PROSE_COMMIT_LIMIT } from '../driver/policy.js';
                                                                                                
import { NATIVE_WRITE_TOOLS } from '../tool-mapping.js';
import {
  STEP_BODY_COMMIT_FILE_LIMIT,
  STEP_BODY_COMMIT_TOTAL_LIMIT,
  WRITE_BODY_COMMANDS,
  historyCall,
} from '../tool-results.js';
import { capText, isPluginDigestProse, normalizeProse, startsWithProtocolEcho } from '../turn-feedback.js';
                                                        

// Text-transport history. Keep one rendering budget for the whole step.
// Body priority is explicit writes, native writes, then long shell/code calls.
                                                               
                                            

function renderResult(rec               , disk         , effectId         )         {
  const { id, name, attrs } = rec.cmd;
  const target = attrs.path ?? attrs.cmd ?? attrs.pattern ?? attrs.handle ?? attrs.summary ?? '';
  const detail = rec.detail ? ` · ${capText(rec.detail, 120)}` : '';
  return (
    `- ${id} ${name}${target ? ` ${capText(redactSecrets(target), 120)}` : ''} → ${rec.status}` +
    `${rec.handle !== undefined ? ` handle=${rec.handle}` : ''}${detail}${disk !== undefined ? ` · ${disk}` : ''}` +
    (effectId === undefined ? '' : ` · effect=${effectId}`)
  );
}

function nativeBody(native                           )                   {
  if (!NATIVE_WRITE_TOOLS.has(native.name.toLowerCase())) return;
  try {
    const args = JSON.parse(native.arguments ?? '')                                  ;
    if (args && typeof args === 'object')
      return {
        label: String(args.file_path ?? args.path ?? native.name),
        text: String(args.content ?? args.file_text ?? args.text ?? ''),
      };
  } catch {
    /* A malformed native call has no usable write body. */
  }
}

function excerptBodies(bodies        , budget        )           {
  const chunks           = [];
  for (const { label, text } of bodies) {
    if (budget <= 0) break;
    if (!text.trim()) continue;
    const limit = Math.min(STEP_BODY_COMMIT_FILE_LIMIT, budget);
    const shown =
      text.length > limit
        ? `${text.slice(0, limit)}\n……（原文 ${text.length} 字符，此处省略 ${text.length - limit} 字符；需要全文时 tf-read）`
        : text;
    budget -= Math.min(text.length, limit);
    chunks.push(`--- ${label} ---\n${shown}`);
  }
  return chunks;
}

export function stepHistory(
  digest        ,
  frame           ,
  dispatch              ,
  memory           ,
  includeBodies         ,
) {
  const prose = normalizeProse(digest.prose);
  // 过滤旧版回执和被复述的内部记录，避免把它们重新写入助手历史。
  const committedProse =
    prose !== '' &&
    !frame.invalidInvoke &&
    !hasUnparsedInvoke(prose) &&
    !startsWithProtocolEcho(prose) &&
    !isPluginDigestProse(prose);
  const lines           = [];
  const calls           = [];
  const writes           = [];
  const shown = new Set        ();
  const bodies         = [];
  const scripts         = [];
  let historyBudget = STEP_PROSE_COMMIT_LIMIT + STEP_BODY_COMMIT_TOTAL_LIMIT;
  let bodyBudget = STEP_BODY_COMMIT_TOTAL_LIMIT;
  for (const id of digest.cmdIds) {
    const rejection = frame.stepRejected.get(id);
    if (rejection !== undefined) {
      const target = rejection.target !== '' ? ` ${capText(redactSecrets(rejection.target), 120)}` : '';
      lines.push(`- ${id} ${rejection.name}${target} → rejected · ${capText(rejection.detail, 120)}`);
      continue;
    }
    const rec = dispatch.commands.get(id);
    if (!rec || shown.has(id)) continue;
    const disk = memory.writeDiskById.get(id);
    if (!committedProse && rec.status === 'ok') {
      const call = historyCall(rec.cmd, includeBodies, bodyBudget);
      if (call !== null && call.length <= historyBudget) {
        calls.push(call);
        historyBudget -= call.length + 1;
        bodyBudget -= rec.cmd.body?.length ?? 0;
        shown.add(id);
        if (disk) writes.push(JSON.stringify(capText(id, 80)) + ' ' + disk);
        continue;
      }
    }
    lines.push(renderResult(rec, disk, memory.effectId(id)));
    if (!includeBodies || rec.status !== 'ok') continue;
    const { name, attrs, body } = rec.cmd;
    if (WRITE_BODY_COMMANDS.has(name)) bodies.push({ label: attrs.path ?? name, text: body ?? '' });
    if (name === 'tf-bash' || name === 'tf-code') {
      const text = attrs.cmd ?? attrs.command ?? body ?? '';
      if (text.length >= 300 || text.includes('\n')) scripts.push({ label: `${name} ${id}`, text });
    }
  }
  for (const native of digest.natives) {
    const args = native.arguments?.trim();
    const brief = args ? ' ' + capText(redactSecrets(args), 240) : '';
    lines.push(`- native ${native.name}${brief} (callId=${native.id})`);
    const body = includeBodies && nativeBody(native);
    if (body) bodies.push(body);
  }
  const assistant = committedProse ? capText(prose, STEP_PROSE_COMMIT_LIMIT) : calls.join('\n');
  const bodyChunks = excerptBodies(bodies.concat(scripts), bodyBudget);
  const receipts           = [];
  if (bodyChunks.length) receipts.push('（本步的写入/代码内容，节选）\n' + bodyChunks.join('\n\n'));
  if (lines.length) receipts.push(`（内部动作记录：第 ${digest.step} 步）\n${lines.join('\n')}`);
  if (writes.length) receipts.push('[tf-stream:write] ' + writes.join('\n'));
  return { assistant, receipts };
}
