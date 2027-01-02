// kernel/history-index.ts —— P1-3：已压缩区间的 BM25F 回查（零模型、确定性）
//
// 目标（roadmap P1-3）：不知道句柄也能找回旧报错；支持 queries[]、chronological、
// 按 [L#] 行号读。索引对象由调用方在压缩边界构建/增量追加，本模块只做纯计算。
//
// 字段加权（BM25F）：target（路径/命令）3.0、tool 2.0、正文 1.0。
// 分词：ASCII 词（小写、[a-z0-9_]+）+ CJK 单字与相邻双字（中文检索不依赖外部分词器）。
// 排序：score 降序；chronological=true 时按 turn/登记序升序（同分按登记序）。

                             
                                          
                 
                                      
                
                               
                  
                       
               
                                       
                
 

                                    
                               
               
                 
 

                               
                              
                                       
                                         
                   
                                
                      
                 
                          
                                  
                            
                                                   
                                                                           
                                          
                                       
 

                                       
                       
                 
                                 
                          
                                    
              
             
                         
                         
                                                                                             
                  
 

                             
                 
                
                  
                
                
                       
                  
                        
               
 

export const HISTORY_FIELDS                               = Object.freeze([
  { name: 'target', weight: 3 },
  { name: 'tool', weight: 2 },
  { name: 'text', weight: 1 },
]);

const ASCII_WORD_RE = /[a-z0-9_]+/g;
const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;

/** 分词：ASCII 词小写；CJK 单字 + 相邻双字（跳过空白与标点）。 */
export function tokenizeHistory(text        )           {
  const out           = [];
  const lower = text.toLowerCase();
  for (const match of lower.matchAll(ASCII_WORD_RE)) {
    const word = match[0];
    if (word.length >= 1) out.push(word);
  }
  let prevCjk                = null;
  for (const ch of text) {
    if (CJK_RE.test(ch)) {
      out.push(ch);
      if (prevCjk !== null) out.push(prevCjk + ch);
      prevCjk = ch;
    } else {
      prevCjk = null;
    }
  }
  return out;
}

function fieldText(doc            , name        )         {
  if (name === 'tool') return doc.tool ?? '';
  if (name === 'target') return doc.target ?? '';
  return doc.text;
}

function vectorize(doc            , fields                              ) {
  const map = new Map                ();
  let len = 0;
  for (const field of fields) {
    for (const token of tokenizeHistory(fieldText(doc, field.name))) {
      map.set(token, (map.get(token) ?? 0) + field.weight);
      len += field.weight;
    }
  }
  return { map, len };
}

/** Build a standalone snapshot. */
export function buildHistoryIndex(docs                       , fields                               = HISTORY_FIELDS)               {
  const tf                        = [];
  const docLen           = [];
  const df = new Map                ();
  const postings = new Map                  ();
  for (const [index, doc] of docs.entries()) {
    const { map, len } = vectorize(doc, fields);
    for (const term of map.keys()) {
      df.set(term, (df.get(term) ?? 0) + 1);
      const current = postings.get(term);
      if (current === undefined) postings.set(term, [index]);
      else current.push(index);
    }
    tf.push(map);
    docLen.push(len);
  }
  const total = docLen.reduce((acc, n) => acc + n, 0);
  return {
    docs: [...docs],
    tf,
    docLen,
    avgLen: docLen.length === 0 ? 0 : total / docLen.length,
    df,
    postings,
    fields,
  };
}

                                                                                 

/** A bounded live index. Stable posting IDs allow arbitrary eviction, replacement
 * and reordering without revisiting the terms of unchanged documents. */
export class HistoryWindow {
           #rows = new Map                    ();
           #postings = new Map                  ();
           #df = new Map                ();
  #next = 0;
  #view               ;
  #indexed = 0;

  get indexedDocuments()         { return this.#indexed; }

  // The returned view is for immediate use, valid until the next sync.
  sync(docs                       )               {
    const handles = new Set(docs.map(doc => doc.handle));
    if (handles.size !== docs.length) throw new Error('duplicate history handle');
    let changed = false;
    for (const [handle, row] of this.#rows) {
      if (!handles.has(handle)) {
        this.#remove(row);
        changed = true;
      }
    }
    const rows = docs.map((doc, position) => {
      const old = this.#rows.get(doc.handle);
      if (this.#view?.docs[position] !== doc) changed = true;
      if (old && old.doc.text === doc.text && old.doc.target === doc.target && old.doc.tool === doc.tool) return old;
      if (old) this.#remove(old);
      // Callers can reuse a mutable object. Keep the fields used for indexing
      // independent from it, including the handle used to evict the row.
      const row = { ...vectorize(doc, HISTORY_FIELDS), doc: { ...doc }, id: ++this.#next };
      for (const term of row.map.keys()) {
        const list = this.#postings.get(term) ?? [];
        list.push(row.id);
        this.#postings.set(term, list);
        this.#df.set(term, list.length);
      }
      this.#rows.set(doc.handle, row);
      this.#indexed++;
      changed = true;
      return row;
    });
    if (!changed && this.#view) return this.#view;
    const total = rows.reduce((sum, row) => sum + row.len, 0);
    this.#view = {
      docs: [...docs], fields: HISTORY_FIELDS, df: this.#df, postings: this.#postings,
      positions: new Map(rows.map((row, i) => [row.id, i])),
      tf: rows.map(row => row.map), docLen: rows.map(row => row.len),
      avgLen: rows.length ? total / rows.length : 0,
    };
    return this.#view;
  }

  #remove(row            ) {
    this.#rows.delete(row.doc.handle);
    for (const term of row.map.keys()) {
      const list = this.#postings.get(term) ;
      list.splice(list.indexOf(row.id), 1);
      if (list.length) this.#df.set(term, list.length);
      else {
        this.#postings.delete(term);
        this.#df.delete(term);
      }
    }
  }
}

function idf(df        , total        )         {
  // BM25 idf 的平滑变体（恒正，避免高频词负分）。
  return Math.log(1 + (total - df + 0.5) / (df + 0.5));
}

function scoreDoc(
  index              ,
  docIndex        ,
  queryTerms                   ,
  k1        ,
  b        ,
)         {
  const map = index.tf[docIndex] ;
  const len = index.docLen[docIndex] ;
  const denomBase = index.avgLen > 0 ? 1 - b + b * (len / index.avgLen) : 1;
  let score = 0;
  for (const term of queryTerms) {
    const freq = map.get(term) ?? 0;
    if (freq <= 0) continue;
    const docs = index.df.get(term) ?? 0;
    const weight = idf(docs, index.docs.length);
    score += weight * ((freq * (k1 + 1)) / (freq + k1 * denomBase));
  }
  return score;
}

function makeSnippet(text        , terms                   , radius        , exact         )                                    {
  let center = exact ?? 0;
  for (const term of terms) {
    if (exact !== undefined) break;
    const pattern = /^[a-z0-9_]+$/.test(term) ? '\\b' + term + '\\b' : term;
    const matched = new RegExp(pattern, 'iu').exec(text);
    if (matched === null) continue;
    center = matched.index;
    break;
  }
  let start = Math.max(0, center - radius);
  let end = Math.min(text.length, center + radius);
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start] )) start += 1;
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end] )) end -= 1;
  let snippet = text.slice(start, end).replace(/\s+/g, ' ').trim();
  if (start > 0) snippet = `…${snippet}`;
  if (end < text.length) snippet = `${snippet}…`;
  const line = text.slice(0, center).split('\n').length;
  return { snippet, line };
}

/** 多查询检索：任一 query 命中即入选（分数取各 query 的最大值）。 */
export function searchHistory(
  index              ,
  queries                   ,
  options                       = {},
)               {
  const termsPerQuery = queries.map((query) => ({
    literal: query.toLowerCase(), terms: [...new Set(tokenizeHistory(query))],
  })).filter(({ terms }) => terms.length > 0);
  if (termsPerQuery.length === 0 || index.docs.length === 0) return [];
  const k1 = options.k1 ?? 1.2;
  const b = options.b ?? 0.75;
  const limit = Math.max(1, Math.floor(options.limit ?? 10));
  const radius = Math.max(20, Math.floor(options.snippetRadius ?? 120));
  const matches = new Map                                                                                       ();
  for (const { literal, terms } of termsPerQuery) {
    const candidates = new Set        ();
    for (const term of terms) {
      for (const id of index.postings.get(term) ?? []) {
        const position = index.positions ? index.positions.get(id) : id;
        if (position !== undefined) candidates.add(position);
      }
    }
    const snippetTerms = [...terms].sort((a, b) => (index.df.get(a) ?? 0) - (index.df.get(b) ?? 0) || b.length - a.length);
    for (const docIndex of candidates) {
      let exact                    ;
      if (options.exact === true) {
        const doc = index.docs[docIndex] ;
        const found = doc.text.toLowerCase().indexOf(literal);
        if (found < 0 && !doc.target?.toLowerCase().includes(literal)) continue;
        if (found >= 0) exact = found;
      }
      const score = scoreDoc(index, docIndex, terms, k1, b);
      if (score > (matches.get(docIndex)?.score ?? 0)) matches.set(docIndex, { docIndex, score, terms: snippetTerms, exact });
    }
  }
  const scored = [...matches.values()]
    .sort((a, b2) => b2.score - a.score || a.docIndex - b2.docIndex)
    .slice(0, limit);
  if (options.chronological === true) {
    scored.sort((a, b2) => {
      const ta = index.docs[a.docIndex] .turn ?? a.docIndex;
      const tb = index.docs[b2.docIndex] .turn ?? b2.docIndex;
      return ta - tb || a.docIndex - b2.docIndex;
    });
  }
  return scored.map(({ docIndex, score, terms, exact }) => {
    const doc = index.docs[docIndex] ;
    const snippet = makeSnippet(doc.text, terms, radius, exact);
    return {
      handle: doc.handle,
      ...(doc.tool === undefined ? {} : { tool: doc.tool }),
      ...(doc.target === undefined ? {} : { target: doc.target }),
      ...(doc.turn === undefined ? {} : { turn: doc.turn }),
      score: Number(score.toFixed(4)),
      snippet: snippet.snippet,
      line: snippet.line,
    };
  });
}

/** Limit automatic recall to explicit references to earlier work with a concrete lookup key. */
export function historyRecallQueries(request               )           {
  if (request === null) return [];
  const text = request.slice(0, 8_000);
  if (!/上次|此前|之前|先前|刚才|历史|归档|早先|前一轮|继续|\b(?:previous|earlier|last time|historical|archived|resume|again)\b/i.test(text)) return [];
  const lookup = /`([^`\r\n]{4,80})`|([\w@.-]+(?:[\\/][\w@.-]+)+|\b[A-Z][A-Z_]{2,}[A-Z_0-9]*\b|(?:^|\s)[\w-]+\.(?:[cm]?[jt]sx?|py|ya?ml|toml|json|md|log|txt|csv|sql)\b)/g;
  const queries = new Set        ();
  for (const match of text.matchAll(lookup)) {
    const term = (match[1] ?? match[2] ?? '').trim();
    if (term.length < 4 || term.length > 80 || /^(?:JSON|HTTP|UTF|API|URL|TODO)$/i.test(term)) continue;
    queries.add(term);
    if (queries.size === 4) break;
  }
  return [...queries];
}

                                  
                 
               
             
                            
               
                     
                    
                      
 

/** 按 [L#] 行号读取（1 基，闭区间）；from>to 自动交换；越界收敛不报错。 */
export function readHistoryLines(
  doc            , from        , to        , budget                                                              ,
)                  {
  const lines = doc.text.split('\n');
  const total = lines.length;
  let a = Math.floor(Math.min(from, to));
  let b2 = Math.floor(Math.max(from, to));
  if (!Number.isFinite(a) || !Number.isFinite(b2)) { a = 1; b2 = total; }
  a = Math.min(Math.max(1, a), Math.max(1, total));
  b2 = Math.min(Math.max(1, b2), Math.max(1, total));
  if (budget === undefined) {
    return { handle: doc.handle, from: a, to: b2, text: lines.slice(a - 1, b2).join('\n'), totalLines: total };
  }
  const page           = [];
  const maxLines = Math.max(1, budget.maxLines);
  const maxChars = Math.max(2, budget.maxChars);
  let used = 0;
  let nextColumn                    ;
  for (let i = a - 1; i < b2 && page.length < maxLines; i += 1) {
    const raw = lines[i] ;
    let start = i === a - 1 ? Math.min(raw.length, Math.max(0, (budget.fromColumn ?? 1) - 1)) : 0;
    if (/[\uDC00-\uDFFF]/.test(raw[start] ?? '')) start -= 1;
    const line = raw.slice(start);
    if (used + line.length + Number(page.length > 0) > maxChars) {
      if (page.length > 0) break;
      let end = maxChars;
      if (/[\uDC00-\uDFFF]/.test(line[end] ?? '')) end -= 1;
      page.push(line.slice(0, end));
      nextColumn = start + end + 1;
      break;
    }
    used += line.length + Number(page.length > 0);
    page.push(line);
  }
  const last = a + page.length - 1;
  return {
    handle: doc.handle, from: a, to: last, text: page.join('\n'), totalLines: total,
    ...(nextColumn !== undefined ? { nextLine: last, nextColumn } : last < b2 ? { nextLine: last + 1 } : {}),
  };
}

/** 规范的行号引用（模型可据此再发 tf-history lines=…）。 */
export function historyLineRef(handle        , from        , to        )         {
  return `[L${from}-${to}] handle=${handle}`;
}

/** 命中率（评测口径）：给定检索结果与期望句柄集合。 */
export function historyHitRate(hits                       , expectedHandles                   )         {
  if (expectedHandles.length === 0) return 1;
  const found = new Set(hits.map((h) => h.handle));
  const hit = expectedHandles.filter((h) => found.has(h)).length;
  return Number((hit / expectedHandles.length).toFixed(4));
}
