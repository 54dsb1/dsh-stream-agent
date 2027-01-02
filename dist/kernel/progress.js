import { ExperimentBook } from './experiments.js';
                                                    
export { TimingWindow, shellTimings, isTimingProbe,                  } from './experiments.js';

// Repeated 32-character windows, sampled against the preceding text. Bounded,
// request-local, no text retained. This signal alone cannot stop generation.
export function repetitiveReasoning(text        )          {
  if (text.length < 8192) return false;
  const sample = text.slice(-65536).replace(/\s+/g, ' ');
  if (sample.length < 8192) return false;
  // Walk backwards. Only sampled windows awaiting an earlier match need storage.
  // Removing a match before adding the current sample counts overlaps exactly once.
  const pending = new Set        ();
  const last = Math.floor((sample.length - 32) / 16) * 16;
  const threshold = Math.ceil((last / 16 + 1) * 0.18);
  let repeats = 0;
  for (let i = last; i >= 0; i--) {
    const window = sample.slice(i, i + 32);
    if (pending.delete(window) && ++repeats >= threshold) return true;
    if (i % 16 === 0) pending.add(window);
  }
  return false;
}

/** A turn-local signal based only on actual writes and reasoning length.
 * No generated text, task classification, extra requests or stop decisions. */
export class RewriteWindow {
  #recent                                                        = [];
  #reported = false;

  observe(reasoningChars        , writes                                     )                  {
    if (this.#reported) return null;
    const current = new Map(writes);
    this.#recent.push({ long: reasoningChars >= 8192, writes: current });
    if (this.#recent.length > 10) this.#recent.shift();
    if (this.#recent.filter(step => step.long).length < 2) return null;
    // At most one observation per turn. Multiple writes in one step count once.
    for (const path of current.keys()) {
      if (!path) continue;
      const ids = this.#recent.flatMap(step => step.writes.get(path) ?? []);
      if (new Set(ids).size < 3) continue;
      this.#reported = true;
      this.#recent = [];
      return ids.slice(-3);
    }
    return null;
  }
}

                                                                              

// Edges are hints only. Resolve relative references against observed files, never disk.
export function dependencyHints(files                           )         {
  const sources = files.slice(-24).filter(f => /^[\p{L}\d_./@-]{1,140}$/u.test(f.path)
    && !f.path.startsWith('/') && !f.path.split('/').includes('..') && /^[\w:./@-]{1,120}$/.test(f.handle));
  const index = new Map(sources.map(f => [f.path, f]));
  const lines = new Set        ();
  let size = 0;
  for (const f of [...sources].reverse()) {
    const dir = f.path.split('/').slice(0,-1);
    const python = f.path.endsWith('.py');
    for (const raw of f.text.slice(0,32768).split('\n')) {
      const line = raw.trim().slice(0,400);
      const spec = python ? /^(?:from|import)\s+([.\w]+)(?:\s|$)/.exec(line)?.[1]
        : /^(?:(?:import|export)\s+(?:[^'"]{0,220}\s+from\s+)?|(?:const|let|var)\s+[^=]{1,90}=\s*require\(\s*)['"](\.{1,2}\/[^'"]+)['"]/.exec(line)?.[1];
      if (!spec) continue;
      const dots = python ? spec.match(/^\.+/)?.[0].length ?? 0 : 0;
      // Only a relative Python import starts in the importing module's directory.
      const path = python && !dots ? [] : [...dir];
      const rel = python ? '../'.repeat(Math.max(0,dots-1)) + spec.slice(dots).replaceAll('.','/') : spec;
      let valid = true;
      for (const part of rel.split('/')) {
        if (part === '..') { if (!path.length) { valid = false; break; } path.pop(); }
        else if (part && part !== '.') path.push(part);
      }
      if (!valid) continue;
      const base = path.join('/');
      const possible = python ? [base+'.py',base+'/__init__.py']
        : [base, ...['.ts','.tsx','.js','.jsx','.mjs','.cjs','.mts','.cts','/index.ts','/index.js'].map(ext=>base+ext)];
      if (!python && /\.[mc]?js$/.test(base)) possible.push(base.slice(0,-2)+'ts');
      const hits = possible.filter(p => index.has(p));
      if (hits.length !== 1 || hits[0] === f.path) continue;
      const to = index.get(hits[0] ) ;
      const edge = f.path + ' → ' + to.path + ' (' + to.handle + ')';
      if (lines.has(edge) || size + edge.length > 560) continue;
      lines.add(edge);
      size += edge.length;
      if (lines.size === 5) break;
    }
    if (lines.size === 5) break;
  }
  return lines.size ? '[tf-stream:dependencies] 已观察的引用候选，按需 tf-peek\n' + [...lines].join('\n') : '';
}

                        
                
                         
                             
                                         
                   
                        
                              
                       
                      
                         
                             
                   
                    
                       
                   
                                                 
 

/** One contextual hint per step. No extra request and no effect on termination. */
export class ProgressAdvice {
           #measurements                 ;
           #rewrites                ;
  #repetitionNoted = false;
  #tables                                                 = [];
  #tableNoted = false;
  #lastLarge = -Infinity;
  #largeNoted = false;
  #quotingNoted = false;
  #shellTextNoted = false;
  #processLoopNoted = false;

  constructor(trackActions         , book                 ) {
    if (trackActions) {
      this.#measurements = book ?? new ExperimentBook();
      this.#rewrites = new RewriteWindow();
    }
  }

  observe(step              ) {
    const observation = this.#measurements?.observe(step);
    const revisions = this.#rewrites?.observe(step.reasoning, step.writes);
    const stepNo = step.step ?? 0;
    // Count different steps, not multiple observations in a single batch.
    // Keep only a short window of digests and sizes. A save or known edit
    // starts a new observation window, even if no advice has been emitted.
    if (step.changed || step.tableSave) this.#tables.length = 0;
    let repeatedSource = false;
    if (step.native && !this.#tableNoted && !step.changed && !step.tableSave && step.tableSource && stepNo > 0) {
      const key = step.tableSource;
      this.#tables = this.#tables.filter(t => t.step < stepNo && t.step >= stepNo - 4);
      this.#tables.push({ key, step:stepNo, chars:step.returnedChars ?? 0 });
      const recent = this.#tables.filter(t => t.key === key);
      const volume = recent.reduce((sum,t) => sum + t.chars,0);
      repeatedSource = (recent.length >= 3 && volume >= 4096) || (recent.length >= 2 && volume >= 8192);
    }
    if (step.changed) this.#lastLarge = -Infinity;
    const large = stepNo > 0 && !step.changed && (step.returnedChars ?? 0) >= 8192;
    const repeatedLarge = large && stepNo > this.#lastLarge && stepNo - this.#lastLarge <= 4;
    if (large) this.#lastLarge = stepNo;
    if (step.native && step.shellTextMismatch && !this.#shellTextNoted) {
      this.#shellTextNoted = true;
      return { note:'streambash-result-shape', text:'StreamBash already ran. Its stdout and stderr are strings. If the result variable is still available, inspect(r.stdout, r.stderr, r.exitCode) using its name. Avoid repeating side effects.' };
    }
    if (step.native && !this.#processLoopNoted && Number.isFinite(step.processLoopMs) && (step.processLoopMs ?? 0) >= 5000) {
      this.#processLoopNoted = true;
      return { note:'process-loop-context', text:'This tool call took ' + (step.processLoopMs  / 1000).toFixed(1) +
        ' s including host overhead. Starting an interpreter per case can dominate. For independent correctness checks, consider batching cases in one process when isolation is unnecessary.' };
    }
    if (observation) return observation;
    if (step.native && step.pwshQuoting && !this.#quotingNoted) {
      this.#quotingNoted = true;
      return { note:'pwsh-python-quoting', text:'pwsh parses Python -c quotes and does not support POSIX heredocs. For multiline Python use a PowerShell single-quoted here-string piped to python -.' };
    }
    if (revisions) {
      const ids = JSON.stringify(revisions.map(id => id.slice(0, 64)));
      return { note:'repeated-write-context', text:'最近多步写入同一路径，调用 ' + ids
        + '。可复用已有观测，区分需求依据与自拟用例的假设。' };
    }
    if (step.repetitive && !this.#repetitionNoted) {
      this.#repetitionNoted = true;
      return { note:'repeated-reasoning-context', text:'推理中有显著重复。可沿用已有结论，把注意力放在新信息上。' };
    }
    if (repeatedSource) {
      this.#tableNoted = true;
      this.#largeNoted = true;
      this.#tables.length = 0;
      return { note:'repeated-table-context', text:'Several scripts reference the same table. Compare candidate rules against the known rows in a single pass. Return counts and exceptions, then reuse the supported rule for the requested range.' };
    }
    if (repeatedLarge && !this.#largeNoted && !step.tableSource) {
      this.#largeNoted = true;
      return { note:'large-observation-context', text:'近期两步返回了大量数据。可在工具端筛选或聚合，只返回相关行、差异和计数。' };
    }
  }
}
