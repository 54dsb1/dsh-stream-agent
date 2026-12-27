// entry/intent-log.ts —— F6 恢复意图：写前意图落盘（fsync）+ 写后回执 + resume 停机核对
//
// 红线（v0.4.0 规划 F6，随 0.3.0 实施）：
//   · 意图必须在写入发生**之前**落盘并 fsync——崩溃后"有意图无回执"即可判定"写入可能已发生"；
//   · 写后回执记录结果与时间；三态判定：未发生（意图前崩溃）/ 已发生（有意图有回执且 ok）/
//     不确定（有意图无回执——强制杀在写入中）；
//   · resume 时"有意图无回执"一律**停机核对**，不自动重放、不自动继续；
//   · 零注入：意图与回执不进模型上下文，只在账本与 resume 判定中使用。
//
// 文件布局：<stateRoot>/intents/<sessionId>.jsonl，每行一个 JSON 记录：
//   { type:'intent',  seq, at, sessionId, cmdId, op, path, fingerprint }
//   { type:'receipt', seq, at, intentSeq, ok, detail? }
//   { type:'ack',     seq, at, intentSeqs, note? }   —— 人工核对后的确认（CLI intents --ack）

import { firstLine, lastCompleteLine, readLog, updateLog } from './storage/local-log.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readdirSync } from 'node:fs';
import { logKey } from './storage/local-key.js';

/** 写前意图记录（写入发生前 fsync 落盘）。 */
                               
                 
              
             
                    
                
                                                                          
                                  
               
                                              
                      
 

/** 写后回执记录（命令落定即追加；失败也记——把意图闭合为"已发生但失败"）。 */
                                      
                  
              
             
                                             
                    
              
                  
 

/** 人工核对确认（CLI intents --ack；停机核对的出口）。 */
                                  
              
              
             
                       
                
 

                                                                                   

/** 内容指纹（sha256 前 16 位；够对账，不泄露内容）。 */
export function intentFingerprint(content        )         {
  return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
}

/** 会话的意图日志路径：<stateRoot>/intents/<sessionId>.jsonl（sessionId 安全化，防路径字符）。 */
export function intentFileOf(stateRoot        , sessionId        )         {
  // Host sessions may have no local event header. The intent itself is
  // authoritative, including when a legacy ID such as 'a/b' was stored as 'a_b'.
  const dir = join(stateRoot, 'intents');
  const key = logKey(dir, sessionId, path =>
    updateLog(path, (read, file) => {
      const first = parseRecords(firstLine(file)).records[0];
      const prior = first?.type === 'intent' ? first : parseRecords(read()).records.find(r => r.type === 'intent');
      return { value: prior?.sessionId };
    }),
  );
  return join(dir, key + '.jsonl');
}

                          
                             
                   
 

function validRecord(r                 )          {
  if (!Number.isSafeInteger(r?.seq) || r.seq < 1) return false;
  switch (r.type) {
    case 'intent':
      return (
        typeof r.cmdId === 'string' &&
        typeof r.path === 'string' &&
        typeof r.sessionId === 'string' &&
        ['write', 'edit', 'append'].includes(r.op)
      );
    case 'receipt':
      return Number.isSafeInteger(r.intentSeq) && typeof r.ok === 'boolean';
    case 'ack':
      return Array.isArray(r.intentSeqs) && r.intentSeqs.every(Number.isSafeInteger);
    default:
      return false;
  }
}

function parseRecords(text                    )                 {
  if (!text) return { records: [], badLines: 0 };
  const records                    = [];
  let badLines = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed = JSON.parse(line)                                            ;
      if (validRecord(parsed)) {
        delete parsed.seqFormat;
        records.push(parsed);
      } else badLines += 1;
    } catch {
      badLines += 1;
    }
  }
  return { records, badLines };
}

export function loadIntentRecords(file        )                 {
  return parseRecords(readLog(file));
}

// A row written with seqFormat=1 was assigned under the directory lock,
// strictly above every previous valid sequence. Old files may be unordered.
// A tail without this marker must scan the log once to establish a maximum.
function sequenceBase(path        , read                          )                             {
  const line = lastCompleteLine(path);
  if (line) {
    try {
      const row = JSON.parse(line)                                            ;
      if (row?.seqFormat === 1 && validRecord(row)) return [row];
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return parseRecords(read()).records;
}

function encodeIntent(record                 )         {
  return JSON.stringify({ ...record, seqFormat: 1 }) + '\n';
}

function nextSequence(records                            , atLeast        )         {
  const last = records.reduce((n, r) => Math.max(n, r.seq), 0);
  const next = Math.max(last + 1, atLeast);
  if (!Number.isSafeInteger(next)) throw new RangeError('intent sequence out of range');
  return next;
}

/** seq is a lower bound (0 = automatic). The returned sequence is the one
 * actually published, including when a second process won the next slot. */
export function appendIntentRecord(file        , record                 )         {
  return updateLog(file, (read, path) => {
    const seq = nextSequence(sequenceBase(path, read), record.seq);
    const assigned = { ...record, seq };
    if (!validRecord(assigned)) throw new TypeError('invalid intent record');
    return { value: seq, lines: encodeIntent(assigned) };
  });
}

                                
                       
                                                           
                              
 

/**
 * 计算"有意图无回执"集合（resume 停机核对的输入）：
 * - intent 没有任何 receipt 引用、也不在任何 ack 里 → pending（不确定）；
 * - intent 的 receipt ok=false 且无后续 ack → failed（已发生但失败——列出供参考，不阻断）。
 */
export function pendingIntents(records                            )                  {
  const receiptByIntent = new Map                             ();
  const acked = new Set        ();
  for (const r of records) {
    if (r.type === 'receipt') receiptByIntent.set(r.intentSeq, r);
    if (r.type === 'ack') for (const seq of r.intentSeqs) acked.add(seq);
  }
  const out                  = [];
  for (const r of records) {
    if (r.type !== 'intent' || acked.has(r.seq)) continue;
    const receipt = receiptByIntent.get(r.seq);
    if (receipt === undefined) out.push({ intent: r, state: 'pending' });
    else if (!receipt.ok) out.push({ intent: r, state: 'failed' });
  }
  return out;
}

/** Select and acknowledge under one writer lock. Automatic reconciliation
 * may address only the intents owned by the driver doing the reconciliation. */
export function acknowledgePendingIntents(
  file        ,
  note        ,
  owned                      ,
  seqState                  ,
)         {
  if (owned?.size === 0) return 0;
  const result = updateLog(file, read => {
    const { records } = parseRecords(read());
    const intentSeqs = pendingIntents(records)
      .filter(p => p.state === 'pending' && (!owned || owned.has(p.intent.seq)))
      .map(p => p.intent.seq);
    if (!intentSeqs.length) return { value: { count: 0, seq: 0 } };
    const seq = nextSequence(records, (seqState?.seq ?? 0) + 1);
    const ack                  = { type: 'ack', seq, at: new Date().toISOString(), intentSeqs, note };
    return { value: { count: intentSeqs.length, seq }, lines: encodeIntent(ack) };
  });
  if (seqState && result.count) seqState.seq = result.seq;
  return result.count;
}

/** The original ID wins over an older log's lossy filename. Never close
 * intents from another owner, or ones appended after selection. */
export function acknowledgeSessionIntents(dir        , target        )                     {
  let alias                                                 ;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    const file = join(dir, name);
    const intents = loadIntentRecords(file).records.filter(r => r.type === 'intent');
    const exact = intents.filter(i => i.sessionId === target);
    if (exact.length) return acknowledgePendingIntents(file, 'cli --ack', new Set(exact.map(i => i.seq)));
    if (name === target + '.jsonl' && new Set(intents.map(i => i.sessionId)).size === 1) {
      alias = { file, seqs: new Set(intents.map(i => i.seq)) };
    }
  }
  return alias && acknowledgePendingIntents(alias.file, 'cli --ack', alias.seqs);
}

export function reconcilePendingIntents(
  file        ,
  cause        ,
  seqState                  ,
  owned                      ,
)         {
  return acknowledgePendingIntents(
    file,
    `${cause}：pending 意图标记 unknown，只解除恢复锁，不重放工具，不声称回滚`,
    owned,
    seqState,
  );
}
