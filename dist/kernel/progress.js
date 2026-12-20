// Deterministic task-level policy. Retain only counts per route and task type.
export function taskFamily(text        )         {
  if (/\.(?:xlsx|csv|docx|pptx)\b|工作簿|电子表格/i.test(text)) return 'office';
  if (/\.(?:[cm]?[jt]sx?|py|go|rs|java|cpp|c|h)\b|编程|代码|pytest|npm test/i.test(text)) return 'code';
  if (/阅读|文献|选择题|long context|multiple choice/i.test(text)) return 'reading';
  return 'general';
}

                                                                         
                                                                                                                                                              
                               
                                                                      
                
                   
                
                   
                   
                       
                          
                     
                      
 
                             
                     
                 
               
                    
                           
                
 

// Repeated 32-character windows, sampled against the preceding text. Bounded,
// request-local, no text retained. This signal alone cannot stop generation.
export function repetitiveReasoning(text        )          {
  if (text.length < 8192) return false;
  const sample = text.slice(-65536).replace(/\s+/g, ' ');
  if (sample.length < 8192) return false;
  const seen = new Set        ();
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

// A target is a short-lived instruction. Only maxTokens is a wire ceiling,
// covering reasoning AND visible output. Never synthesize provider effort values.
const targets = {
  verify: [5120, 512, '先执行一次最能覆盖要求的测试，收到结果再决定是否修改。'],
  run: [8192, 768, '先运行现有脚本或测试，按实际结果处理缺口。'],
  verified: [4096, 384, '保留已通过的证据，只补未覆盖的要求。'],
  'repeat-pass': [3072, 256, '相同检查已连续通过。除非要求重复或有新变化，直接交付并说明验证范围。'],
  loop: [8192, 1024, '前一步长推理未形成有效动作。沿用已有结果，先做一个能消除不确定性的操作。'],
  'repeat-read': [12288, 1024, '相同读取没有新信息。利用现有结果，必要时改查缺失范围。'],
}         ;

export class TaskProgress {
  #history = new Map                  ();
  #key = '';
  #finished = false;
  #streak = 0;
  #stalled = false;
  #limited = false;
  #cooldown = false;
  #phase              = 'work';
  #previous               = {};
  #silentCost = 0;
  #passRepeats = 0;
  #failedRepeats = 0;
  #focusCount = 0;
  #stepsSinceFocus = 0;
  #spentSinceFocus = 0;
  #block = '';
  #mode                             = 'normal';

  start(route        , text        )       {
    this.#key = JSON.stringify([route, taskFamily(text)]);
    this.#finished = this.#stalled = this.#limited = false;
    this.#focusCount = this.#stepsSinceFocus = this.#spentSinceFocus = 0;
    this.resetStep();
    const history = this.#history.get(this.#key) ?? [];
    this.#mode = history.length < 3 ? 'normal'
      : history.filter(x => x.limited || !x.completed).length >= 2 ? 'protect'
      : history.filter(x => x.stalled && x.completed).length >= 2 ? 'early' : 'normal';
  }

  get strategy() { return this.#mode; }

  resetStep()       {
    this.#previous = {};
    this.#passRepeats = this.#failedRepeats = 0;
    this.#cooldown = false;
    this.#streak = this.#silentCost = 0;
    this.#phase = 'work';
    this.#block = '';
  }

  observe(finish        , output                    , progress         , e               = {})       {
    const prev = this.#previous, cooling = this.#cooldown;
    this.#previous = e;
    this.#phase = 'work';
    this.#block = '';
    this.#cooldown = false;
    if (finish === 'max-tokens') this.#limited = true;
    if (finish !== 'stop' || e.truncated) {
      this.resetStep();
      this.#block = 'recovery';
      return;
    }
    const tokens = typeof output === 'number' && Number.isFinite(output) && output > 0 ? output : 0;
    this.#stepsSinceFocus++;
    this.#spentSinceFocus += tokens;
    if (!e.pass) this.#passRepeats = 0;
    if (!e.failure) this.#failedRepeats = 0;
    if (e.failed || e.failure) {
      this.#streak = this.#silentCost = 0;
      this.#phase = e.failure && prev.failure === e.failure ? 'repeat-failure' : 'repair';
      this.#failedRepeats = this.#phase === 'repeat-failure' ? this.#failedRepeats + 1 : 0;
      if (this.#failedRepeats > 1) this.#block = 'already-reminded';
      return;
    }
    if (e.pass) {
      this.#streak = this.#silentCost = 0;
      this.#phase = prev.pass === e.pass ? 'repeat-pass' : 'verified';
      this.#passRepeats = this.#phase === 'repeat-pass' ? this.#passRepeats + 1 : 0;
      if (this.#passRepeats > 1) this.#block = 'already-reminded';
      // A repeated pass may immediately follow the first short verification.
      if (cooling && this.#phase !== 'repeat-pass') this.#block = 'cooldown';
      return;
    }
    if (cooling) {
      this.#streak = this.#silentCost = 0;
      this.#block = 'cooldown';
      return;
    }
    if (e.read && prev.read === e.read) {
      this.#phase = 'repeat-read';
      this.#streak = this.#silentCost = 0;
      return;
    }
    this.#streak = !progress && tokens >= 4096 ? this.#streak + 1 : 0;
    // A series of smaller planning-only responses is also expensive. Count
    // only consecutive non-productive stops, never an intervening answer.
    this.#silentCost = !progress && e.silent ? this.#silentCost + tokens : 0;
    // New tool evidence can steer the next analysis without clipping work.
    // Re-arm once in a long, expensive task, never on every tool receipt.
    const allowFocus = this.#focusCount === 0 || (this.#focusCount === 1
      && this.#stepsSinceFocus >= 5 && this.#spentSinceFocus >= 4096);
    const costly = (e.reasoningChars ?? 0) >= 4096 && (tokens >= 2048 || e.repetitive);
    if (progress && allowFocus && (e.observed || costly)) {
      this.#phase = 'focus';
    } else if (!progress && e.silent && (tokens >= 8192
        || (tokens >= 1024 && (e.reasoningChars ?? 0) >= 2048)
        || (e.repetitive && (tokens >= 2048 || !tokens))
        || (this.#silentCost >= 6144 && this.#streak < 2))) {
      this.#phase = 'loop';
      this.#stalled = true;
    } else if (this.#streak >= (this.#mode === 'early' ? 1 : 2)) {
      this.#phase = 'stalled';
      this.#stalled = true;
    }
  }

  focus(phase                  )       {
    if (this.#phase === 'work' || this.#phase === 'focus') this.#phase = phase;
  }

  preview(base        , guard = '')             {
    const phase = this.#phase;
    const reason = guard || (this.#limited ? 'truncated' : this.#mode === 'protect' ? 'history'
      : base < 16384 ? 'small-base' : this.#block);
    const plan             = { base, maxTokens: base, phase, reason: reason || phase };
    if (reason || phase === 'work') return plan;
    if (phase === 'repair') {
      if (!this.#previous.repetitive) return plan;
      return { ...plan, hint: '[tf-stream:retry] 上一步出现重复推演。按错误回执先查一个可证伪的原因，再做最小修复。' };
    }
    if (phase === 'focus') return { ...plan, reasoningTarget: 1536,
      hint: '[tf-stream:budget] 只分析回执带来的变化，优先执行能验证结论的下一步。本步推理建议约 1536 token，复杂推导可按需展开。' };
    if (phase === 'repeat-failure') return { ...plan, hint: '[tf-stream:retry] 同一操作连续得到相同错误。先定位首个错误并更改输入或方法，再验证。' };
    if (phase === 'stalled') return { ...plan, maxTokens: Math.max(12288, Math.floor(base * 2 / 3)) };
    const [maxTokens, reasoningTarget, instruction] = targets[phase];
    return { ...plan, maxTokens, reasoningTarget,
      hint: '[tf-stream:budget] ' + instruction + ' 本步推理建议约 ' + reasoningTarget + ' token，优先保留完整命令与答案。' };
  }

  decide(base        , guard = '')             {
    const plan = this.preview(base, guard);
    if (plan.phase === 'focus' && plan.hint) {
      this.#focusCount++;
      this.#stepsSinceFocus = this.#spentSinceFocus = 0;
    }
    this.#cooldown = plan.maxTokens < base;
    if (this.#cooldown) this.#streak = this.#silentCost = 0;
    this.#phase = 'work';
    this.#block = '';
    return plan;
  }

  next(base        )         { return this.decide(base).maxTokens; }

  finish(completed         )       {
    if (!this.#key || this.#finished) return;
    this.#finished = true;
    const history = this.#history.get(this.#key) ?? [];
    history.push({ completed, stalled: this.#stalled, limited: this.#limited });
    this.#history.delete(this.#key);
    this.#history.set(this.#key, history.slice(-6));
    if (this.#history.size > 16) this.#history.delete(this.#history.keys().next().value );
  }
}

// A passing summary is evidence for a concise wrap-up, never an acceptance verdict.
function shellFreeCommand(command        )         {
  return command.trim().replace(/\s+2>&1\s*$/, '');
}

// Models often write a self-check script under `.tf-tmp/check_*.py` or `test_*.py`
// instead of invoking pytest. Recognize those scripts as suites, but only for a
// bare interpreter invocation with a test-like script basename (no shell control ops).
function scriptSuiteCommand(command        )          {
  const trimmed = shellFreeCommand(command);
  if (/[;&|<>$\x60\r\n]/.test(trimmed)) return false;
  const m = /^(?:python(?:3)?\s+(?:(?!-c(?=\s|$))-[A-Za-z]+\s+|--[\w-]+\s+)*|node\s+)(?:\.\/)?([^\s]+\.(?:py|[cm]?js))(?:\s|$)/i.exec(trimmed);
  if (m === null) return false;
  const base = (m[1] .split('/').pop() ?? '').toLowerCase();
  return /^(?:test|tests|check|verify|validate|spec|_test|_check)[\w.-]*$/.test(base)
    || /(?:^|[_.-])(?:test|tests|check|verify|validate|spec|selftest)(?:[_.-]|$)/.test(base);
}

function suiteCommand(command        )          {
  const trimmed = shellFreeCommand(command);
  if (/[;&|<>$\x60\r\n]/.test(trimmed)) return false;
  if (/(?:^|\s)--(?:collect-only|co|dry-run|listTests|watch(?:All)?)(?:\s|=|$)/i.test(trimmed)) return false;
  if (/^(?:python(?:3)?\s+-m\s+pytest|pytest|node\s+--test|node\s+(?:node_modules\/(?:jest\/bin\/jest\.js|\.bin\/jest)|(?:\.\/)?node_modules\/\.bin\/jest)|npm\s+(?:run\s+)?test|(?:npx\s+)?(?:jest|vitest)|cargo\s+test)(?:\s|$)/i.test(trimmed)) return true;
  return scriptSuiteCommand(trimmed);
}

// Some wrappers report a successful shell status even when assertions fail.
export function failedSuite(command        , output        )          {
  if (!suiteCommand(command)) return false;
  const clean = output.replace(/\x1b\[[\d;]*m/g, '');
  if (/^\s*(?:not ok\b|wrong answer\b|assertionerror\b|traceback \(most recent call last\)|(?:[1-9]\d*\s+)?mismatch(?:es)?\b|[\w.]+(?:Error|Exception):)/im.test(clean)) return true;
  if (scriptSuiteCommand(command)
    && /Traceback \(most recent call last\)|AssertionError|\[exit code:\s*[1-9]|(?:^|\n)\s*(?:FAIL|FAILED|ERROR)\b/m.test(clean)) return true;
  return /\b[1-9]\d*\s+(?:failed|errors?)\b|^[#ℹ]\s+fail\s+[1-9]\d*\b|^test result:\s+FAILED|\[exit code:\s*[1-9]/im
    .test(clean);
}

export function passedSuite(command        , output        )          {
  if (!suiteCommand(command) || failedSuite(command, output)) return false;
  if (!output || output.length > 65536) return false;
  const plain = output.replace(/\x1b\[[\d;]*m/g, '');
  if (/^\s*\[…\]\s*$/m.test(plain)) return false;
  if (/\b(?:truncated|omitted|incomplete|timeout|timed out|interrupted|aborted)\b|已截断|已省略|\[exit code:\s*[1-9]/i.test(plain)) return false;
  const counts = plain.replace(/\b0\s+(?:failed|errors?|skipped|todo|cancelled|ignored|filtered out|deselected)\b/gi, '');
  if (/\b(?:FAIL(?:ED|URE|URES)?|ERRORS?|panic|cancelled|skipped|todo|xfailed|xpassed|deselected|ignored|filtered out)\b(?!\s*[:=]?\s*0\b)/i.test(counts)) return false;
  const tail = plain.slice(-3000);
  if (scriptSuiteCommand(command)
    && /(?:^|\n)\s*(?:ALL\s+OK|ALL\s+TESTS?\s+PASSED|SAME|OK)\s*[.!]?\s*(?:\[exit code:\s*0\]\s*)?$/i.test(tail)
    && !/(?:^|\n)\s*(?:Traceback|AssertionError|[A-Za-z]*(?:Error|Exception):|FAIL(?:ED)?\b|ERROR\b)/m.test(plain)) return true;
  return /^\s*(?:=+\s*|Tests?:?\s+|Test Suites:\s+|test result:\s+ok\.\s+)?[1-9]\d* passed\b/im.test(tail)
    || (/(?:^|\n)[#ℹ]\s+pass\s+[1-9]\d*\b/m.test(tail) && /[#ℹ]\s+fail\s+0\b/.test(tail));
}

// Ignore only duration fields in a known passing suite. Different counts,
// warnings, assertions and diagnostics remain distinct observations.
export function suiteReceipt(output        )         {
  return output.replace(/\x1b\[[\d;]*m/g, '').replace(/\r\n/g, '\n')
    .replace(/^([#ℹ]\s+duration_ms)\s+[\d.]+\s*$/gm, '$1')
    .replace(/(\b\d+ passed in |finished in )\d+(?:\.\d+)?s(?=\s|$)/g, '$1<duration>');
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
