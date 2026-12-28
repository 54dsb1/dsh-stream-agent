// Passive, turn-local observations. Never execute, memoize or cancel a command.
// Raw tool output, source text and fingerprints stay out of exported records.
                                                                         

const timerCommand = /(?:^|[;&|(\n])[ \t]*(?:do[ \t]+)?time[ \t]+/;
const pythonCommand = /(?:^|[;&|(\n])[ \t]*(?:(?:\w+=\S+|time|env)[ \t]+)*(?:[^\s"'|;&]*[\\/])?(?:python(?:\d+(?:\.\d+)?)?|py)(?:\.exe)?[ \t]+/i;
const failed = /^(?:streambash:|Traceback \(most recent call last\):|\[(?:exit code: [1-9]|timed out|truncated))|cannot open for redirection/m;

export function shellTimings(command        , output        )                     {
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
export function isTimingProbe(command        , output        )          {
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
  timing                     = null;
  profile = false;
           keys = new Set        ();

  add(command        , output        , key         )       {
    const next = shellTimings(command, output);
    if (next) {
      const first = this.timing;
      this.timing = !first ? next : {
        count: first.count + next.count,
        low: Math.min(first.low, next.low),
        high: Math.max(first.high, next.high),
      };
    }
    this.profile ||= isTimingProbe(command, output);
    if (key && this.keys.size < 16) this.keys.add(key);
  }
}

                  
                             
                   
                    
                   
                
                             
 

                      
               
                     
                         
                     
                 
                        
 

export class TimingWindow {
  #recent                                                                            = [];
  #reported = false;
  #afterChange = false;

  observe(group                    , profile = false, reasoning = 0, changed = false)                {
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
    ).join('、') + '。包含启动、I/O 和系统等待。' : '已有 ' + probes + ' 步局部计时，可能未覆盖冷启动和依赖导入。';
    return prefix + '不同输入或负载下的秒数不能直接比较。若最坏规模的计算量和内存有余量，可沿用简洁实现；仅针对明确瓶颈调整。';
  }
}

export class ExperimentBook {
           #window = new TimingWindow();
           #recent               = [];
           #matches = new Map                  ();
  #epoch = 0;
  #steps = 0;
  #timed = 0;
  #repeats = 0;
  #noted = false;
  #recorded = 0;

  observe(sample        ) {
    const { timing, profile, reasoning, changed, keys } = sample;
    const step = sample.step ?? this.#steps + 1;
    this.#steps = step;
    if (changed) {
      this.#epoch++;
      this.#matches.clear();
    }
    let repeatedFrom                    ;
    let triple                      ;
    // A shell call in the same batch as a write can be on either side of it.
    if (!changed && keys?.size) {
      for (const key of keys) {
        const previous = this.#matches.get(key)?.filter(n => n < step && n >= step - 8) ?? [];
        if (previous.length) repeatedFrom = Math.max(repeatedFrom ?? 0, previous.at(-1) );
        if (previous.length >= 2) triple = [...previous.slice(-2), step];
        this.#matches.delete(key);
        this.#matches.set(key, [...previous.slice(-1), step]);
        if (this.#matches.size > 64) this.#matches.delete(this.#matches.keys().next().value );
      }
    }
    if (timing || profile) this.#timed++;
    if (repeatedFrom) this.#repeats++;
    if (timing || profile || repeatedFrom) {
      this.#recorded++;
      this.#recent.push({ step, writeEpoch: this.#epoch, reasoningChars: reasoning,
        ...(timing ? { wall: { ...timing } } : {}), ...(profile ? { profile: true } : {}),
        ...(repeatedFrom ? { repeatedFrom } : {}) });
      if (this.#recent.length > 24) this.#recent.shift();
    }
    const text = this.#window.observe(timing, profile, reasoning, changed);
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
