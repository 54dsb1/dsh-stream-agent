// Passive, turn-local observations. Never execute, memoize or cancel a command.
// Raw tool output, source text and fingerprints stay out of exported records.
export interface TimingRange { count: number; low: number; high: number }

const timerCommand = /(?:^|[;&|(\n])[ \t]*(?:do[ \t]+)?time[ \t]+/;
const pythonCommand = /(?:^|[;&|(\n])[ \t]*(?:(?:\w+=\S+|time|env)[ \t]+)*(?:[^\s"'|;&]*[\\/])?(?:python(?:\d+(?:\.\d+)?)?|py)(?:\.exe)?[ \t]+/i;
const failed = /^(?:streambash:|Traceback \(most recent call last\)|\[(?:exit code: [1-9]|timed out|truncated))|cannot open for redirection/m;

export function shellTimings(command: string, output: string): TimingRange | null {
  if (!timerCommand.test(command.slice(0, 32768))) return null;
  const stderr = /^\[stderr\]\r?\n/m.exec(output);
  if (!stderr) return null;
  const body = output.slice(stderr.index + stderr[0].length);
  // A pipeline may exit successfully after an earlier redirection failed.
  if (failed.test(body)) return null;
  let count = 0, low = Infinity, high = 0;
  // StreamBash/Bash "time" and POSIX "time -p". stdout is never a real clock.
  for (const match of body.matchAll(/^real[ \t]+(?:(\d{1,6})m([0-5]?\d\.\d{1,9})s|(\d{1,7}\.\d{1,9}))\r?$/gm)) {
    const seconds = match[3] === undefined ? Number(match[1]) * 60 + Number(match[2]) : Number(match[3]);
    if (seconds <= 0) continue;
    count++;
    low = Math.min(low, seconds);
    high = Math.max(high, seconds);
  }
  return count ? { count, low, high } : null;
}

// A profiler's output may contain unrelated numbers. Recognize an experiment
// without interpreting those values as seconds or comparing unlike runs.
export function isTimingProbe(command: string, output: string): boolean {
  const cmd = command.slice(0, 32768);
  if (!pythonCommand.test(cmd)) return false;
  const sample = output.slice(0, 8192);
  if (!/\d+\.\d+/.test(sample) || failed.test(output)) return false;
  if (/(?:^|\s)-m\s+(?:cProfile|timeit)\b/.test(cmd)) return true;
  if (!/\b(?:import\s+time|from\s+time\s+import|,\s*time\b)/.test(cmd)) return false;
  const timer = /\b(?:perf_counter|process_time|monotonic|time\.time)(?:_ns)?\s*\(/g;
  return timer.test(cmd) && timer.test(cmd);
}

export class StepEvidence {
  programResultChars = 0;
  tableSource?: string;
  tableSave = false;
  pwshQuoting = false;
  shellTextMismatch = false;
  processLoopId?: string;
  readonly measuredCommands = new Set<string>();
  timing: TimingRange | null = null;
  profile = false;
  readonly keys = new Set<string>();
  readonly programWrites = new Map<string, string>();
  programChanged = false;

  result(key: string, output: string): void {
    if (this.keys.size < 16 && !output.includes('[truncated')) this.keys.add(key);
  }

  // PTC descriptions vary across otherwise identical programs. Compare
  // actual code and results. Never interpret source text as a measured time.
  program(code: string, output: string, key: string): void {
    this.result(key, output);
    if (/\btools\.(?:pwsh|bash|streambash)\s*\(/.test(code)) this.programTiming(code, output);
  }

  programTiming(code: string, output: string): boolean {
    if (!/\d+\.\d+/.test(output.slice(0, 8192)) || failed.test(output)) return false;
    const timer = /\b(?:perf_counter|process_time|monotonic|time\.time|performance\.now)\s*\(/g;
    const detected = (/\bStopwatch\b/i.test(code) && /\.Elapsed(?:Milliseconds|Ticks)?\b/i.test(code)) ||
      /\bMeasure-Command\b|\bpython\d*\s+-m\s+(?:cProfile|timeit)\b/i.test(code) ||
      (timer.test(code) && timer.test(code));
    this.profile ||= detected;
    return detected;
  }

  add(command: string, output: string, key?: string): boolean {
    const next = shellTimings(command, output);
    if (next) {
      const first = this.timing;
      this.timing = !first ? next : {
        count: first.count + next.count,
        low: Math.min(first.low, next.low),
        high: Math.max(first.high, next.high),
      };
    }
    const profile = isTimingProbe(command, output);
    this.profile ||= profile;
    if (key && this.keys.size < 16) this.keys.add(key);
    return !!next || profile;
  }
}

interface Sample {
  timing: TimingRange | null;
  profile: boolean;
  reasoning: number;
  changed: boolean;
  step?: number;
  keys?: ReadonlySet<string>;
  native?: boolean;
  measuredCommands?: ReadonlySet<string>;
}

interface Experiment {
  step: number;
  writeEpoch: number;
  reasoningChars: number;
  sameCommandAt?: number;
  wall?: TimingRange;
  profile?: true;
  repeatedFrom?: number;
}

export class TimingWindow {
  #recent: Array<{ group: TimingRange | null; profile: boolean; reasoning: number }> = [];
  #reported = false;
  #afterChange = false;

  observe(group: TimingRange | null, profile = false, reasoning = 0, changed = false, native = false): string | null {
    // Never combine the old and revised program in one native reminder.
    if (native && changed) this.#recent.length = 0;
    if (this.#reported && changed && !this.#afterChange) {
      this.#afterChange = true;
      this.#reported = false;
      this.#recent.length = 0;
    }
    if (this.#reported || (native && changed)) return null;
    this.#recent.push({ group, profile, reasoning });
    if (this.#recent.length > 10) this.#recent.shift();
    if (!group && !profile) return null;
    const batches = this.#recent.flatMap(step => step.group ?? []);
    const probes = this.#recent.filter(step => step.profile || step.group).length;
    const effort = this.#recent.reduce((n, step) => n + step.reasoning, 0);
    // Early feedback only on sustained reasoning. A single slow wall time is
    // especially misleading under concurrency. Re-arm only on new evidence.
    const early = !this.#afterChange && effort >= 8192 && (probes >= 2 || (group && group.high >= 2));
    // Short in-process profiles are common in intentional benchmarking. Keep
    // them silent unless there is sustained reasoning or three real-time groups.
    if (!early && batches.length < 3 && (probes < 3 || effort < 8192)) return null;
    this.#reported = true;
    const prefix = batches.length ? '本机计时 real ' + batches.slice(-3).map(g =>
      g.count === 1 ? g.low.toFixed(3) + 's' : g.count + ' 次 ' + g.low.toFixed(3) + '–' + g.high.toFixed(3) + 's'
    ).join('、') + '。包含启动、I/O 和系统等待。' : '已有 ' + probes + ' 步局部计时。';
    return prefix + '本机负载会影响秒数。若无明确测时需求，可依据最坏规模的运算量和内存判断，保留已验证的实现。';
  }
}

export class ExperimentBook {
  readonly #window = new TimingWindow();
  readonly #tested = new Map<string, number>();
  readonly #recent: Experiment[] = [];
  readonly #matches = new Map<string, number[]>();
  #epoch = 0;
  #steps = 0;
  #timed = 0;
  #repeats = 0;
  #noted = false;
  #recorded = 0;

  // Retain only the workspace names of recently written timer scripts.
  // A write or an arbitrary numeric value alone is not a measurement.
  readonly #timerScripts = new Set<string>();
  noteScript(path: string, content?: string): void {
    // The host may report an edited file as an absolute path. Forget any
    // matching short name conservatively, but never learn a new alias from it.
    const leaf = path.split(/[\\/]/).at(-1)?.toLowerCase();
    for (const known of this.#timerScripts) if (known.toLowerCase() === leaf) this.#timerScripts.delete(known);
    if (!/^[\w.-]{1,160}\.py$/.test(path) || !content) return;
    const timer = /\b(?:perf_counter|process_time|monotonic|time\.time)(?:_ns)?\s*\(/g;
    if (!timer.test(content) || !timer.test(content)) return;
    this.#timerScripts.add(path);
    if (this.#timerScripts.size > 16) this.#timerScripts.delete(this.#timerScripts.values().next().value!);
  }

  invalidateScripts(): void { this.#timerScripts.clear(); }

  executedScript(command: string, output: string): boolean {
    if (!this.#timerScripts.size || failed.test(output) || !/\d+\.\d+/.test(output.slice(0,8192))) return false;
    // Accept only a direct invocation or the Windows stdin-redirection
    // wrapper. Never run or expand command text. Exclude chained commands.
    const text = command.trim();
    const wrapped = /^cmd(?:\.exe)?(?:\s+\/(?:d|s))*\s+\/c\s+(?:"([^"]+)"|'([^']+)'|([^"']+))$/i.exec(text);
    const cmd = wrapped?.[1] ?? wrapped?.[2] ?? wrapped?.[3] ?? text;
    if (/[&|;\r\n`]/.test(cmd)) return false;
    const match = /^(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?\s+(?:\.[\\/])?([\w.-]+\.py)(?=[\s<>]|$)/i.exec(cmd);
    return !!match && this.#timerScripts.has(match[1]!);
  }

  scriptMeasurement(code: string, output: string): boolean {
    if (!this.#timerScripts.size || failed.test(output) || !/\d+\.\d+/.test(output.slice(0,8192)) ||
        !/\btools\.(?:streambash|bash|pwsh)\s*\(/.test(code) || /\b(?:workdir|cwd)["']?\s*:/.test(code)) return false;
    const match = /\bcommand["']?\s*:\s*["'](?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?\s+(?:\.\/)?([\w.-]+\.py)(?=["'\s])/.exec(code);
    return !!match && this.#timerScripts.has(match[1]!);
  }

  observe(sample: Sample) {
    const { timing, profile, reasoning, changed, keys } = sample;
    const step = sample.step ?? this.#steps + 1;
    this.#steps = step;
    if (changed) {
      this.#epoch++;
      this.#matches.clear();
      this.#tested.clear();
    }
    let repeatedFrom: number | undefined;
    let triple: number[] | undefined;
    // A shell call in the same batch as a write can be on either side of it.
    if (!changed && keys?.size) {
      for (const key of keys) {
        const previous = this.#matches.get(key)?.filter(n => n < step && n >= step - 8) ?? [];
        if (previous.length) repeatedFrom = Math.max(repeatedFrom ?? 0, previous.at(-1)!);
        if (previous.length >= 2) triple = [...previous.slice(-2), step];
        this.#matches.delete(key);
        this.#matches.set(key, [...previous.slice(-1), step]);
        if (this.#matches.size > 64) this.#matches.delete(this.#matches.keys().next().value!);
      }
    }
    // Match invocations independently of noisy numeric output. Identical
    // command text never implies equal inputs or interchangeable timings.
    let sameCommandAt: number | undefined;
    if (!changed && sample.measuredCommands && (timing || profile)) {
      for (const key of sample.measuredCommands) {
        const prior = this.#tested.get(key);
        if (prior && prior < step && step - prior < 10) sameCommandAt = Math.max(sameCommandAt ?? 0, prior);
        this.#tested.delete(key);
        this.#tested.set(key, step);
        if (this.#tested.size > 32) this.#tested.delete(this.#tested.keys().next().value!);
      }
    }
    if (timing || profile) this.#timed++;
    if (repeatedFrom) this.#repeats++;
    if (timing || profile || repeatedFrom) {
      this.#recorded++;
      this.#recent.push({ step, writeEpoch: this.#epoch, reasoningChars: reasoning,
        ...(timing ? { wall: { ...timing } } : {}), ...(profile ? { profile: true } : {}),
        ...(sameCommandAt ? { sameCommandAt } : {}), ...(repeatedFrom ? { repeatedFrom } : {}) });
      if (this.#recent.length > 24) this.#recent.shift();
    }
    const text = this.#window.observe(timing, profile, reasoning, changed, sample.native);
    if (text && sample.native) {
      const recent = this.#recent.filter(row => row.writeEpoch === this.#epoch && row.step > step-10 && (row.profile || row.wall));
      const at = recent.slice(-3).map(r => r.step).join(', ');
      const evidence = sameCommandAt ? 'The timing command was also run in step ' + sameCommandAt + '.'
        : 'Local timing steps: ' + at + '.';
      const tip = this.#epoch ? 'Host wall times vary with scheduling, I/O and startup. Focus changes on demonstrated complexity or correctness issues. Compare equivalent inputs if benchmarks are requested.'
        : 'A local microbenchmark cannot predict target runtime. Prefer a scalable implementation and small in-process checks unless asked to benchmark.';
      return { note:'repeated-timing-context', text:evidence + ' ' + tip };
    }
    if (text) return { note: 'repeated-timing-context', text };
    if (triple && !this.#noted) {
      this.#noted = true;
      return { note: 'repeated-observation-context', text: '第 ' + triple.join('、') +
        ' 步有相同的命令和输出。若相关输入未变，可复用该观测。' };
    }
  }

  snapshot() {
    return { measuredSteps: this.#timed, repeatedSteps: this.#repeats, omitted: this.#recorded - this.#recent.length,
      recent: this.#recent.map(row => ({ ...row, ...(row.wall ? { wall: { ...row.wall } } : {}) })) };
  }
}
