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

/**
 * Cross-step repetition signal: a long reasoning phrase (10 tokens) that recurs
 * in the current step plus at least 4 of the last 7 prior steps (5 of the last
 * 8 steps including current) indicates the model is reopening the same
 * deliberation. Hint-only; callers decide how to rate-limit. Bounded to the
 * tail of each step and retains no text beyond the caller's own history.
 */
export function repetitiveReasoningAcrossSteps(current: string, previous: readonly string[]): boolean {
  if (current.length < 4000 || previous.length < 3) return false;
  const tokens = (text: string): string[] =>
    text.slice(-16384).toLowerCase().match(/[a-z0-9_]+|[\u4e00-\u9fff]/g) ?? [];
  const shingles = (list: readonly string[]): Set<string> => {
    const out = new Set<string>();
    for (let i = 0; i + 10 <= list.length; i++) out.add(list.slice(i, i + 10).join(' '));
    return out;
  };
  const currentShingles = shingles(tokens(current));
  if (currentShingles.size === 0) return false;
  const seen = new Map<string, number>();
  for (const prior of previous.slice(-7)) {
    for (const shingle of shingles(tokens(prior))) {
      if (currentShingles.has(shingle)) seen.set(shingle, (seen.get(shingle) ?? 0) + 1);
    }
  }
  for (const count of seen.values()) if (count >= 4) return true;
  return false;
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
