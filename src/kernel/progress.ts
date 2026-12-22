// Repeated 32-character windows, sampled against the preceding text. Bounded,
// request-local, no text retained. This signal alone cannot stop generation.
export function repetitiveReasoning(text: string): boolean {
  if (text.length < 8192) return false;
  const sample = text.slice(-65536).replace(/\s+/g, ' ');
  if (sample.length < 8192) return false;
  const seen = new Set<string>();
  let repeats = 0, total = 0;
  for (let i = 0; i + 32 <= sample.length; i++) {
    const window = sample.slice(i, i + 32);
    if (i % 16 === 0) {
      total++;
      if (seen.has(window)) repeats++;
    }
    seen.add(window);
  }
  return repeats >= total * 0.18;
}

/** A turn-local signal based only on actual writes and reasoning length.
 * No generated text, task classification, extra requests or stop decisions. */
export class RewriteWindow {
  #recent: Array<{ long: boolean; writes: Map<string, string> }> = [];
  #reported = false;

  observe(reasoningChars: number, writes: Iterable<readonly [string, string]>): string[] | null {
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

export interface ObservedSource { path: string; handle: string; text: string }

// Edges are hints only. Resolve relative references against observed files, never disk.
export function dependencyHints(files: readonly ObservedSource[]): string {
  const sources = files.slice(-24).filter(f => /^[\p{L}\d_./@-]{1,140}$/u.test(f.path)
    && !f.path.startsWith('/') && !f.path.split('/').includes('..') && /^[\w:./@-]{1,120}$/.test(f.handle));
  const index = new Map(sources.map(f => [f.path, f]));
  const lines = new Set<string>();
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
      const to = index.get(hits[0]!)!;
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

/** Observe explicit shell timings, never task text. Each group is one actual
 * successful shell result. Keep only the numeric bounds, not command lines.
 * Different inputs, programs and redirections need not be comparable. */
export interface TimingRange { count: number; low: number; high: number }

export function shellTimings(command: string, output: string): TimingRange | null {
  if (!/(?:^|[;&|\n])[ \t]*(?:do[ \t]+)?time[ \t]+/m.test(command)) return null;
  const stderr = /^(?:\[stderr\])\r?\n/m.exec(output);
  if (!stderr) return null;
  const body = output.slice(stderr.index + stderr[0].length);
  // A pipeline may exit successfully after an earlier redirection failed.
  if (/^streambash:|cannot open for redirection/m.test(body)) return null;
  let count = 0, low = Infinity, high = 0;
  for (const match of body.matchAll(/^real[ \t]+(\d{1,6})m([0-5]?\d\.\d{1,6})s\r?$/gm)) {
    const seconds = Number(match[1]) * 60 + Number(match[2]);
    if (seconds <= 0) continue;
    count++;
    low = Math.min(low, seconds);
    high = Math.max(high, seconds);
  }
  return count >= 2 ? { count, low, high } : null;
}

export class TimingWindow {
  #recent: Array<TimingRange | null> = [];
  #reported = false;

  observe(group: TimingRange | null): string | null {
    if (this.#reported) return null;
    this.#recent.push(group);
    if (this.#recent.length > 10) this.#recent.shift();
    if (!group) return null;
    const batches = this.#recent.filter(g => g !== null);
    if (batches.length < 3) return null;
    this.#reported = true;
    const ranges = batches.map(g => `${g.count} 次 ${g.low.toFixed(3)}–${g.high.toFixed(3)}s`);
    return '最近三组本机计时（real）分别为 ' + ranges.join('、')
      + '。输入、启动和输出重定向会影响耗时。可复用测量，结合最大规模下的算法和 I/O 成本判断性能余量。';
  }
}
