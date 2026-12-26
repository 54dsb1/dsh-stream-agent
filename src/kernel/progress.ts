// Repeated 32-character windows, sampled against the preceding text. Bounded,
// request-local, no text retained. This signal alone cannot stop generation.
export function repetitiveReasoning(text: string): boolean {
  if (text.length < 8192) return false;
  const sample = text.slice(-65536).replace(/\s+/g, ' ');
  if (sample.length < 8192) return false;
  // Walk backwards. Only sampled windows awaiting an earlier match need storage.
  // Removing a match before adding the current sample counts overlaps exactly once.
  const pending = new Set<string>();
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

// A successful inline timer or profiler must actually produce numeric output.
// Do not interpret task text, save commands, or infer elapsed seconds from it.
export function isTimingProbe(command: string, output: string): boolean {
  const cmd = command.slice(0, 32_768);
  if (!/\d+\.\d+/.test(output.slice(0, 8192))) return false;
  if (!/(?:^|[;&|(\n])[ \t]*(?:(?:\w+=\S+|time|env)[ \t]+)*(?:[^\s"'|;&]*[\\/])?(?:python(?:\d+(?:\.\d+)?)?|py)(?:\.exe)?[ \t]+/i.test(cmd)) return false;
  if (/(?:^|\s)-m\s+(?:cProfile|timeit)\b/.test(cmd)) return true;
  if (!/\b(?:import\s+time|from\s+time\s+import|,\s*time\b)/.test(cmd)) return false;
  // A single call often just prints a timestamp. Paired calls measure elapsed time.
  const timer = /\b(?:perf_counter|process_time|monotonic|time\.time)(?:_ns)?\s*\(/g;
  return timer.test(cmd) && timer.test(cmd);
}

export class TimingWindow {
  #recent: Array<{ group: TimingRange | null; profile: boolean; reasoning: number }> = [];
  #reported = false;

  #afterChange = false;

  observe(group: TimingRange | null, profile = false, reasoning = 0, changed = false): string | null {
    // Separate exploration from measurements of a newly written implementation.
    // Re-arm at most once, after a real mutation. Never count the same samples twice.
    if (this.#reported && changed && !this.#afterChange) {
      this.#afterChange = true;
      this.#reported = false;
      this.#recent.length = 0;
    }
    if (this.#reported) return null;
    this.#recent.push({ group, profile, reasoning });
    if (this.#recent.length > 10) this.#recent.shift();
    if (!group && !profile) return null;
    const batches = this.#recent.flatMap(step => step.group ?? []);
    if (group && batches.length >= 3) {
      this.#reported = true;
      const ranges = batches.slice(-3).map(g => `${g.count} 次 ${g.low.toFixed(3)}–${g.high.toFixed(3)}s`);
      return '最近三组本机计时（real）分别为 ' + ranges.join('、')
        + '。输入、启动和输出重定向会影响耗时。可复用测量，结合最大规模下的算法和 I/O 成本判断性能余量。';
    }
    const probes = this.#recent.filter(step => step.profile || step.group).length;
    if (probes < 4 || this.#recent.reduce((n, step) => n + step.reasoning, 0) < 16_384) return null;
    this.#reported = true;
    const scope = this.#afterChange ? ' after a file change' : '';
    return "Performance was measured " + probes + ' times in recent steps' + scope
      + '. Local timing includes startup, I/O and system load. Compare the observed bottleneck with the actual requirements before trying another variant.';
  }
}
interface ProgressStep {
  timing: TimingRange | null;
  profile: boolean;
  reasoning: number;
  repetitive?: boolean;
  changed: boolean;
  writes: readonly (readonly [string, string])[];
}

/** One contextual hint per step. No extra request and no effect on termination. */
export class ProgressAdvice {
  readonly #measurements?: TimingWindow;
  readonly #rewrites?: RewriteWindow;
  #repetitionNoted = false;

  constructor(trackActions: boolean) {
    if (trackActions) {
      this.#measurements = new TimingWindow();
      this.#rewrites = new RewriteWindow();
    }
  }

  observe(step: ProgressStep) {
    const timing = this.#measurements?.observe(step.timing, step.profile, step.reasoning, step.changed);
    const revisions = this.#rewrites?.observe(step.reasoning, step.writes);
    if (timing) return { note:'repeated-timing-context', text:timing };
    if (revisions) {
      const ids = JSON.stringify(revisions.map(id => id.slice(0, 64)));
      return { note:'repeated-write-context', text:'最近多步写入同一路径，调用 ' + ids
        + '。可复用已有观测，区分需求依据与自拟用例的假设。' };
    }
    if (step.repetitive && !this.#repetitionNoted) {
      this.#repetitionNoted = true;
      return { note:'repeated-reasoning-context', text:'推理中有显著重复。可沿用已有结论，把注意力放在新信息上。' };
    }
  }
}
