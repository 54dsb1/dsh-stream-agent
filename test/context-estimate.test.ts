import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContextRenderer, type RenderMessage } from '../src/kernel/render.ts';
import { CompactionPlanner } from '../src/entry/context/compaction-planner.ts';
import type { CompactionWindow, CompactionTrigger } from '../src/entry/context/compaction-trigger.ts';
import { contentTokenWeight, estimatePromptTokens, messageTokenWeight } from '../src/entry/request-messages.ts';

function renderer() {
  return new ContextRenderer({ system: 'system', protocol: '', toolSchemas: '', invariants: '' });
}

test('token weights preserve code-point accounting for paired, unpaired and mixed UTF-16', () => {
  const cases = ['', '文A😀🙂語', '\ud800\ud800', '\udfff\ud800\udfff', '\u2e7f\u2e80', 'abc\udbff', '\udc00x\udc00'];
  for (let n = 0; n < 0x10000; n += 1024)
    cases.push(String.fromCharCode(...Array.from({ length: 1024 }, (_, i) => n + i)));
  for (const s of cases) {
    let units = 0;
    for (const c of s) units += c.codePointAt(0)! >= 0x2e80 ? 14 : 5;
    assert.equal(contentTokenWeight(s), units / 20);
  }
});

test('stable blocks share text measurements without sharing the mutable list or freezing turn costs', () => {
  const view = renderer();
  const exchange = { tokens: 1024 };
  const source: RenderMessage = {
    role: 'user',
    content: 'foo🚀中文'.repeat(500),
    exchange,
    media: [{ type: 'image', attachment: { id: 3 } }],
  };
  view.appendHistory(source);
  const old = view.render();
  const base = estimatePromptTokens(old);
  const block = old[1]!;
  assert.ok(Object.isFrozen(block));
  source.content = 'external edit';
  old.pop();
  assert.equal(view.stableMessages()[1], block);
  assert.equal(estimatePromptTokens(view.stableMessages()), base);
  exchange.tokens = 0;
  assert.equal(estimatePromptTokens(view.render()), base - 1024);
  exchange.tokens = 200;
  assert.equal(estimatePromptTokens(view.render()), base - 824);
  view.dropAppendHead(0, { reason: 'explicit rebase' });
  view.rewriteAppendContents(() => 'summary');
  const next = view.render()[1]!;
  assert.notEqual(next, block);
  assert.deepEqual(next, { role: 'user', content: 'summary' });
  assert.equal(messageTokenWeight(next), contentTokenWeight('summary'));
  assert.ok(block.media && block.exchange);
  assert.equal(messageTokenWeight(source), contentTokenWeight('external edit') + 200);
  source.content = 'mutable draft';
  assert.equal(messageTokenWeight(source), contentTokenWeight('mutable draft') + 200);
});

function select(messages: RenderMessage[], keepRecent: number, target: number, governed = true) {
  const view = renderer();
  for (const m of messages) view.appendHistory(m);
  const planner = new CompactionPlanner({
    settings: { renderer: view, values: { keepRecent }, source: { dependencyRecall: false } },
    timeline: { segmentKeepFrom: 0 },
  } as unknown as ConstructorParameters<typeof CompactionPlanner>[0]);
  const stable = view.stableMessages();
  const window = {
    stable,
    pendingTail: [],
    toolsChars: 0,
    governance: { enabled: governed, floorMinTokens: 8192, floorMaxTokens: 32768 },
    decision: { lowWater: 0.2 },
    maxInput: 1_000_000,
    focus: [],
    estimated: estimatePromptTokens(stable),
    compactOptions: { keepRecent: 0, aggressiveness: 'balanced', maxSummaryChars: 128 },
    targetEstimateTokens: target,
    highEstimate: target + 500,
  } as unknown as CompactionWindow;
  const trigger = {
    isPinnedTaskBlock: () => false,
    compactItemFor: (m: RenderMessage) => ({ role: 'user', content: m.content }),
  } as unknown as CompactionTrigger;
  const cut = planner.select(window, trigger);
  assert.ok(cut?.kind === 'head');
  return cut;
}

test('prefix selection includes the retained floor and charges it exactly once', () => {
  const text = 'a'.repeat(4000);
  const cut = select(
    Array.from({ length: 3 }, () => ({ role: 'user', content: text })),
    1,
    1400,
  );
  assert.equal(cut.dropCount, 2);
  assert.equal(cut.plan.projected, cut.deterministicProjection);
  assert.ok(cut.plan.projected >= 1000 && cut.plan.projected <= 1400);
});

test('dropping a whole tool exchange releases its replay cost before choosing the next block', () => {
  const cut = select(
    [
      { role: 'user', content: 'tool', exchange: { tokens: 8000 } },
      { role: 'user', content: 'x'.repeat(1000) },
    ],
    0,
    600,
  );
  assert.equal(cut.dropCount, 1);
  assert.equal(cut.plan.projected, cut.deterministicProjection);
  assert.ok(cut.plan.projected <= 600);
});

test('legacy cut target excludes its protected suffix but the reported projection still includes it', () => {
  const text = 'a'.repeat(4000);
  const cut = select(
    Array.from({ length: 3 }, () => ({ role: 'user', content: text })),
    1,
    1400,
    false,
  );
  assert.equal(cut.dropCount, 1);
  assert.equal(cut.plan.projected, cut.deterministicProjection);
  assert.ok(cut.plan.projected >= 2000 && cut.plan.projected <= 2400);
});
