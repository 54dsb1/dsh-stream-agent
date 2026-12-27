import { classifyTool } from '../../kernel/obs.js';
                                                                       
import { isSecretPath, secretReadRefusalDetail } from '../../kernel/security.js';
import { BATCHABLE_TOOLS, nonBatchableReason, parseBatchBody,                  } from '../../kernel/tool-batch.js';
import { BATCH_TOTAL_ITEMS_MAX } from '../driver/policy.js';
                                                            
import { MUTATING_CALL_FAMILIES, expandGlobFiles } from '../tool-results.js';
import { resolve } from 'node:path';
import { secretPathInObject } from '../../kernel/security.js';

// Plan a complete read batch before entering the host. A rejected operation
// becomes one visible item. A glob is accepted in full or not dispatched.
                
                  
               
                 
                 
                          
 

                                                                    

                              
                                                                                             

                                                                                        
                                                            

export function planBatch(settings                , baseDir                    , cmd           )                       {
  const { enabled, maxOps, defaultHead } = settings.values.toolBatch;
  if (!enabled)
    return {
      ok: false,
      kind: 'tf-batch-disabled',
      detail:
        'tf-batch-disabled: 批量执行未启用（toolBatch.enabled=false）——把操作逐条声明（现状语义），或在装配里开启 toolBatch',
    };
  const parsed = parseBatchBody(cmd.body ?? '', defaultHead);
  if (!parsed.ok) return { ok: false, kind: 'bad-batch-body', detail: `bad-batch-body: ${parsed.error}` };
  if (parsed.ops.length > maxOps)
    return {
      ok: false,
      kind: 'too-many-ops',
      detail: `too-many-ops: ${parsed.ops.length} 个操作超过 tf-batch 上限 maxOps=${maxOps}——拆成多条 tf-batch（每条 ≤${maxOps}）`,
    };
  const items              = [];
  for (const [opIndex, op] of parsed.ops.entries()) {
    const id = `${cmd.id}#op${opIndex}`;
    const item       = {
      opIndex,
      tool: op.tool || '(missing)',
      target: op.attrs.path ?? op.attrs.pattern ?? op.callName ?? '',
      callId: `${id}#${items.length}`,
      projection: op,
    };
    if (!BATCHABLE_TOOLS.includes(op.tool)) {
      items.push(reject(item, nonBatchableReason(op.tool || '(missing tool)')));
    } else if (op.forEach) {
      expandReads(settings, baseDir, item, op.forEach, id, items);
    } else if (op.tool === 'tf-call') {
      items.push(planCall(settings, item));
    } else {
      items.push(mapCommand(settings, item, id, op.attrs));
    }
  }
  return { ok: true, items, head: parsed.head, opCount: parsed.ops.length };
}

function reject(item      , error        )            {
  return { ...item, kind: 'error', error };
}

function mapCommand(settings                , item      , id        , attrs                        )            {
  if (settings.source.allowSensitivePaths !== true && attrs.path && isSecretPath(attrs.path)) {
    return reject(item, secretReadRefusalDetail(attrs.path));
  }
  const mapped = settings.values.toolMapping.toToolCall({
    name: item.tool                 ,
    id,
    attrs,
    depends_on: [],
    seq: 0,
  });
  return mapped ? { ...item, kind: 'call', mapped } : reject(item, `no-tool-mapping:${item.tool}`);
}

function planCall(settings                , item      )            {
  const name = item.projection.callName ?? '';
  const error = settings.surface.validateCallName(name);
  if (error !== null) return reject(item, error.slice(0, 500));
  // A registered tool is not necessarily read-only. In particular a generic
  // shell or code call must not bypass the normal command barrier via tf-call.
  const family = classifyTool(name);
  if (MUTATING_CALL_FAMILIES.has(family)) {
    return reject(
      item,
      `batch-mutating-call: tf-batch 只执行只读操作；${name} 属写族，请改用独立的 tf-call/tf-write/tf-edit 命令`,
    );
  }
  if (!['read', 'grep', 'glob', 'web'].includes(family)) return reject(item, nonBatchableReason(name));
  const args = item.projection.callArgs ?? {};
  const secret = settings.source.allowSensitivePaths === true ? null : secretPathInObject(args);
  if (secret !== null) return reject(item, secretReadRefusalDetail(secret));
  return { ...item, kind: 'call', target: name, mapped: { name, arguments: args } };
}

function expandReads(
  settings                ,
  baseDir                    ,
  item      ,
  spec                                     ,
  id        ,
  items             ,
)       {
  if (item.tool !== 'tf-read') {
    items.push(
      reject(item, 'foreach-unsupported: forEach 目前只支持 tf-read（tf-grep / tf-glob 本身就是目录级声明，无需展开）'),
    );
    return;
  }
  if (!baseDir) {
    items.push(reject(item, 'no-base-dir: 无法展开 forEach（会话无工作目录 / projectDir）'));
    return;
  }
  const directory = spec.path ?? '';
  const root = directory ? resolve(baseDir, directory) : baseDir;
  const absolute = /^(?:[a-zA-Z]:[\\/]|[\\/])/.test(directory);
  const prefix = directory.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const { maxItems } = settings.values.toolBatch;
  const { files, truncated } = expandGlobFiles(root, spec.glob, Math.min(maxItems, BATCH_TOTAL_ITEMS_MAX));
  if (truncated || items.length + files.length > BATCH_TOTAL_ITEMS_MAX) {
    const reason =
      truncated && maxItems <= BATCH_TOTAL_ITEMS_MAX
        ? `forEach glob "${spec.glob}" 命中超过上限 ${maxItems} 个文件`
        : `forEach 展开累计超过上限 ${BATCH_TOTAL_ITEMS_MAX} 个文件`;
    items.push(reject(item, `too-many-items: ${reason}——收窄 glob 或减少 forEach 操作`));
    return;
  }
  if (!files.length) {
    items.push({ ...item, kind: 'empty', target: spec.glob });
    return;
  }
  for (const rel of files) {
    const target = absolute ? resolve(root, rel) : prefix ? `${prefix}/${rel}` : rel;
    const callId = `${id}#${items.length}`;
    const attrs = { ...item.projection.attrs, path: target };
    items.push(mapCommand(settings, { ...item, target, callId }, callId, attrs));
  }
}
