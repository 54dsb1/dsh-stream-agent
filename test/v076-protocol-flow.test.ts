// test/v076-protocol-flow.test.ts —— 0.5.4 / P3：同批声明纪律（协议段 `flow`）
//
// 覆盖（plan-v0.5.4-thinkflow-core.md §3 P3）：
//   A 组（装配 / 回退面）：
//     - `sections.flow: false` 的输出与 **HEAD（0.5.3）协议逐字节一致**（sha256 钉死 = 回退面）；
//     - 金样 = "关段输出 + 空行 + flow 段"（即新增段是**纯追加**，其余字节零漂移）；
//     - 默认 full/lean 含该段、minimal 默认不含（minimal 是语法铁律面，解释性散文落选）；
//       显式 `sections: { flow: true }` 能把它加回 minimal。
//   B 组（内容）：六条要点齐全（判据 / 写类不回执 / 读类同批 / barrier 单独 / 反例 / 正例）。
//   C 组（与 kernel/tool-flow.ts 的一致性，防"协议说 A、实现做 B"的漂移）：
//     - flow 段里出现的每个 tf-* 命令都在 `TOOL_FLOW_TABLE` 内，且与所在要点的分类一致；
//     - delayed / blocking / barrier 三个集合与表对齐；
//     - 表里**未**被点名的 barrier 命令必须恰为 tf-final / tf-plan（新增 barrier 命令会让本测变红，
//       逼着改协议；tf-plan 不能点名是因为 enablePlan=false 时它会被拒——协议不声明会被拒的命令）。
//   D 组（驱动器 E2E）：开/关真正落进首请求稳定前缀。
//
// 说明：flow 段文本是"实现事实的模型可见投影"，不是愿望清单——所以 C 组表驱动，而不是抄一遍字面量。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SingleStreamDriver } from '../src/entry/loop.ts';
import type { DriverPorts, ToolBatchInputLike } from '../src/entry/loop.ts';
import {
  composeProtocolText,
  protocolPreview,
  SECTION_TEXTS,
  LEVEL_SECTIONS,
  PROTOCOL_SECTION_IDS,
} from '../src/kernel/protocol.ts';
import { TOOL_FLOW_TABLE, TOOL_FLOW_COMMANDS, toolFlowOf } from '../src/kernel/tool-flow.ts';
import type { ToolsServiceLike } from '../src/entry/tool-surface.ts';

const GOLDEN = readFileSync(join(fileURLToPath(new URL('.', import.meta.url)), 'golden', 'v040-protocol.txt'), 'utf8');
const FLOW_TITLE = '## 批处理与边界（关键）';
const FLOW_FULL = SECTION_TEXTS.full.flow!;
const FLOW_LEAN = SECTION_TEXTS.lean.flow!;

/** SHA-256（协议字节相等性用；sha 比长度更狠，一次断言挡住任何"顺手微调"）。 */
const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** 基线协议文本的 sha256：flow 关掉后必须与之逐字节相同（0.6.2 第五轮改 finalSummary 文案）。 */
const HEAD_FULL_SHA = '53132d8bc7ce0a8e329dd9bde87e870ce57d8fac206398fa2098d20fa0818c76';
// 0.7.3：lean 的 tf-bash 提示改为「单行 python -c / 多行 .py + depends_on」→ 基线 lean 变为 2719 字符。
const HEAD_LEAN_SHA = '7d3cd15fe0cdd6ecdb801af33b5956760bc8fed090f5e1d01ddb993a5b530798';

/** 段文本里的要点（`\n- ` 开头的行组）；返回去掉空白的要点数组。 */
function bullets(section: string): string[] {
  return section.split('\n- ').slice(1).map((b) => b.trim());
}

/** 要点里出现的 tf-* 命令名（去重，稳定顺序）。`[tf-stream:error]` 是注入标记不是命令，排除。 */
function commandsIn(text: string): string[] {
  return [...new Set((text.match(/tf-[a-z]+/g) ?? []).filter((n) => n !== 'tf-stream'))];
}

// ---------------------------------------------------------------- A 组：装配 / 回退面

test('A1. 回退面：sections.flow=false 与 HEAD 协议逐字节一致（sha256 钉死）', () => {
  const off = composeProtocolText({ sections: { flow: false } });
  assert.equal(off.length, 3245, '基线 full 协议字符数（v0.6.6：results 段补 tf-history 一句，+95 字符）');
  assert.equal(sha(off), HEAD_FULL_SHA, '关掉 flow 必须回到基线协议字节（缓存/回退面）');
  assert.ok(!off.includes(FLOW_TITLE), '关段后不得残留段标题');
});

test('A2. 回退面（lean）：sections.flow=false 与 HEAD lean 协议逐字节一致', () => {
  const off = composeProtocolText({ level: 'lean', sections: { flow: false } });
  assert.equal(off.length, 2719);
  assert.equal(sha(off), HEAD_LEAN_SHA);
});

test('A3. 金样 = 关段输出 + 空行 + flow 段（新增段是纯追加，其余字节零漂移）', () => {
  const off = composeProtocolText({ sections: { flow: false } });
  assert.equal(GOLDEN, `${off}\n\n${FLOW_FULL}`, '金样只允许在尾部多出 flow 段');
  assert.ok(GOLDEN.startsWith(off), '关段输出必须是金样的**字节前缀**（前面的段落一个字节都没动）');
  assert.equal(composeProtocolText(), GOLDEN, '缺省组装 = 金样');
  assert.equal(GOLDEN.slice(GOLDEN.indexOf(FLOW_TITLE)).includes(FLOW_TITLE), true);
});

test('A4. 档位口径：full/lean 默认含 flow；minimal 默认不含，可显式加回', () => {
  assert.ok(LEVEL_SECTIONS.full.includes('flow'));
  assert.ok(LEVEL_SECTIONS.lean.includes('flow'));
  assert.ok(!LEVEL_SECTIONS.minimal.includes('flow'), 'minimal 是语法铁律面：解释性散文落选');
  assert.ok(composeProtocolText().includes(FLOW_TITLE));
  assert.ok(composeProtocolText({ level: 'lean' }).includes(FLOW_TITLE));
  const minimal = composeProtocolText({ level: 'minimal' });
  assert.ok(!minimal.includes(FLOW_TITLE));
  const onMinimal = composeProtocolText({ level: 'minimal', sections: { flow: true } });
  assert.ok(onMinimal.includes(FLOW_TITLE), '显式 true 能把本档未含的段加回');
  assert.equal(onMinimal, `${minimal}\n\n${FLOW_FULL}`, '段序 canonical：flow 在最后');
  // 预览面如实反映
  const preview = protocolPreview({ level: 'minimal' });
  const flow = preview.sections.find((s) => s.id === 'flow');
  assert.equal(flow!.included, false);
  assert.equal(flow!.chars, null);
});

// ---------------------------------------------------------------- B 组：六条要点

test('B1. 七条要点齐全（判据 / 写类不回执 / 读类同批 / barrier 单独 / 反例 / 正例 / tf-batch 批量形态）', () => {
  for (const [level, text] of [['full', FLOW_FULL], ['lean', FLOW_LEAN]] as const) {
    const bs = bullets(text);
    assert.equal(bs.length, 7, `${level} 档 flow 段必须正好 7 条要点（6 条 P3 + P6 tf-batch；不增不减）`);
    assert.ok(bs[0]!.includes('判据') && bs[0]!.includes('同一段里连续声明') && bs[0]!.includes('单独声明'), '要点 1：判据');
    assert.ok(bs[1]!.includes('不回执') && bs[1]!.includes('[tf-stream:error]'), '要点 2：写类成功不回执、失败可见');
    assert.ok(bs[2]!.includes('同批声明') && bs[2]!.includes('批次结束') && bs[2]!.includes('一次性给回'), '要点 3：读类同批、批次结束一次给回');
    assert.ok(bs[3]!.includes('单独声明'), '要点 4：barrier 单独声明');
    assert.ok(bs[4]!.includes('反例') && bs[4]!.includes('依赖'), '要点 5：反例（依赖不得同批）');
    assert.ok(bs[5]!.includes('正例') && bs[5]!.includes('一次声明'), '要点 6：正例');
    assert.ok(bs[6]!.includes('tf-batch') && bs[6]!.includes('1 次调用'), '要点 7（P6）：批量形态');
  }
});

test('B5. P6 要点：tf-batch 是读类可同批声明的批量形态（分类 blocking，不点名写类/barrier 命令）', () => {
  const batch = bullets(FLOW_FULL).find((b) => b.includes('tf-batch'))!;
  assert.ok(batch.includes('可同批声明'), '必须与读类同批语义挂钩（C1 分类判据）');
  assert.ok(batch.includes('select'), '逐操作投影 select');
  assert.ok(batch.includes('count'), '逐操作投影 count');
  assert.ok(batch.includes('forEach'), 'forEach 一个声明覆盖一批文件');
  assert.ok(batch.includes('不得进批'), '写类与需单独声明的命令不得进批');
  // 该要点只点名 blocking 命令（写类/barrier 类不点名，避免 C1 分类漂移）
  for (const cmd of commandsIn(batch)) {
    assert.equal(toolFlowOf(cmd), 'blocking', `${cmd} 必须是 blocking`);
  }
});

test('B2. 写类那条列全 delayed 四命令，且明示"写完直接继续"', () => {
  const write = bullets(FLOW_FULL).find((b) => b.includes('不回执'))!;
  assert.ok(write.includes('写完直接继续'));
  assert.ok(write.includes('不要为"确认写入"再读一遍'), '掐断"写→读回验"循环');
  assert.deepEqual(commandsIn(write).sort(), ['tf-append', 'tf-edit', 'tf-revert', 'tf-write']);
});

test('B3. 读类那条：同批声明 + 批次结束一次性给回', () => {
  const read = bullets(FLOW_FULL).find((b) => b.includes('可同批声明'))!;
  assert.ok(read.includes('一次性给回'));
  assert.deepEqual(commandsIn(read).sort(), ['tf-changes', 'tf-diff', 'tf-glob', 'tf-grep', 'tf-peek', 'tf-read']);
});

test('B4. barrier 那条：结果决定下一步 → 单独声明', () => {
  const barrier = bullets(FLOW_FULL).find((b) => b.includes('单独声明') && b.includes('tf-bash'))!;
  assert.ok(barrier.includes('结果决定下一步') || barrier.includes('需要结果才能决定下一步'));
  assert.deepEqual(commandsIn(barrier).sort(), ['tf-ask', 'tf-bash', 'tf-code']);
});

// ---------------------------------------------------------------- C 组：与实现表的一致性

test('C1. 表驱动：flow 段里每个 tf-* 命令都在 TOOL_FLOW_TABLE 内，且与所在要点分类一致', () => {
  for (const [level, text] of [['full', FLOW_FULL], ['lean', FLOW_LEAN]] as const) {
    const names = commandsIn(text);
    assert.ok(names.length > 0, `${level} 档 flow 段必须点名命令（否则无法与实现对齐）`);
    for (const name of names) {
      assert.ok(TOOL_FLOW_COMMANDS.includes(name), `${level}/${name}：协议点名的命令必须登记在 TOOL_FLOW_TABLE`);
    }
    const seen: string[] = [];
    for (const bullet of bullets(text)) {
      const cmds = commandsIn(bullet);
      if (cmds.length === 0) continue; // 判据条不点名命令
      const declared = bullet.includes('不回执') && bullet.includes('写完直接继续')
        ? 'delayed'
        : bullet.includes('可同批声明') || bullet.includes('同批声明，批次结束')
          ? 'blocking'
          : bullet.includes('单独声明')
            ? 'barrier'
            : undefined;
      assert.ok(declared !== undefined, `${level}：无法判定要点分类（措辞改了要同步本测）：\n${bullet}`);
      for (const cmd of cmds) {
        assert.equal(toolFlowOf(cmd), declared, `${level}/${cmd}：协议说 ${declared}，表说 ${toolFlowOf(cmd)}`);
        seen.push(cmd);
      }
    }
    assert.deepEqual([...new Set(seen)].sort(), [...new Set(names)].sort(), `${level}：每条命令都必须落在某个被分类的要点里`);
  }
});

test('C2. delayed 集合：协议基线四命令不变；0.6.2 原语由首请求提示暴露', () => {
  const tableDelayed = TOOL_FLOW_COMMANDS.filter((n) => TOOL_FLOW_TABLE[n] === 'delayed').sort();
  const write = bullets(FLOW_FULL).find((b) => b.includes('不回执') && b.includes('写完直接继续'))!;
  assert.deepEqual(write ? commandsIn(write).sort() : [], ['tf-append', 'tf-edit', 'tf-revert', 'tf-write'],
    '协议金样里的 delayed 基线保持四命令（0.6.2 不改金样）');
  // 0.6.2 新增原语在表里必须是 delayed，并通过任务首请求的 [tf-stream:tools] 提示暴露。
  for (const cmd of ['tf-mkdir', 'tf-mv', 'tf-rm']) {
    assert.ok(tableDelayed.includes(cmd), `${cmd} 必须是 delayed`);
  }
  assert.deepEqual(tableDelayed, ['tf-append', 'tf-edit', 'tf-mkdir', 'tf-mv', 'tf-revert', 'tf-rm', 'tf-write']);
});

test('C3. 漂移闸：未被点名的 barrier 命令必须恰为 tf-final / tf-plan / tf-yield', () => {
  const tableBarrier = TOOL_FLOW_COMMANDS.filter((n) => TOOL_FLOW_TABLE[n] === 'barrier').sort();
  const named = commandsIn(FLOW_FULL).filter((n) => TOOL_FLOW_TABLE[n] === 'barrier').sort();
  assert.deepEqual(named, ['tf-ask', 'tf-bash', 'tf-code'], 'barrier 里只有"结果决定下一步"的三条进协议');
  assert.deepEqual(
    tableBarrier.filter((n) => !named.includes(n)),
    ['tf-final', 'tf-plan', 'tf-yield'],
    '新增 barrier 命令必须在协议里表态（tf-plan 因 enablePlan=false 会被拒；tf-yield 由首请求提示说明）',
  );
  // tf-plan 不点名是硬约束：enablePlan=false 时协议不得出现会被拒的命令名
  assert.ok(!composeProtocolText({ sections: { plan: false } }).includes('tf-plan'));
});

test('C4. 读类点名的命令都必须是 blocking（不与 delayed/barrier 混写）', () => {
  const read = bullets(FLOW_FULL).find((b) => b.includes('可同批声明'))!;
  for (const cmd of commandsIn(read)) assert.equal(toolFlowOf(cmd), 'blocking', `${cmd} 归 ${toolFlowOf(cmd)}，不该出现在读类那条`);
});

// ---------------------------------------------------------------- D 组：驱动器 E2E

const HOST_TOOLS = [
  { name: 'web_search', description: '搜网页', parameters: { query: { type: 'string', required: true } } },
];

function fakeToolsService(): ToolsServiceLike {
  return {
    resolve() { return Promise.resolve({ dispose() {}, view() { return new Map(); } }); },
    schemas() { return HOST_TOOLS; },
  } as unknown as ToolsServiceLike;
}

/** 最小 E2E：跑一回合，抓首请求 system 文本（稳定前缀）。 */
async function firstSystem(config: import('../src/entry/loop.ts').StreamDriverConfig): Promise<string> {
  let first = '';
  const session = { id: 's-flow', header: { id: 's-flow' }, append() { return { seq: 1 }; } };
  const ports: DriverPorts = {
    stream: (options) => {
      if (first === '' && options.messages !== undefined && options.messages.length > 0) {
        const head = options.messages[0] as { content?: unknown };
        first = typeof head.content === 'string'
          ? head.content
          : ((head.content as Array<{ text?: string }>) ?? []).map((b) => b.text ?? '').join('');
      }
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' } as never;
        yield { type: 'text-delta', index: 0, text: '<tf-final id="f1" summary="done"/>' } as never;
        yield { type: 'finish', reason: { kind: 'stop' } } as never;
      })();
    },
    executeTools: async (input: ToolBatchInputLike) => ({
      results: input.calls.map((call) => ({ callId: call.id, result: { content: [{ type: 'text', text: 'ok' }], isError: false } })),
      additionalContexts: [],
      concluded: false,
    }),
    toolsService: fakeToolsService(),
  };
  const driver = new SingleStreamDriver(ports, { provider: 'mock', model: 'mock-flow', ...config });
  driver.setIdentity('s-flow', 't');
  driver.setAgent({ session, id: 'a' });
  driver.pushUserTask('测试任务');
  await driver.runTurn();
  assert.notEqual(first, '', '必须抓到首请求');
  return first;
}

test('D1. E2E：缺省首请求含 flow 段（进稳定前缀）', async () => {
  const system = await firstSystem({});
  assert.ok(system.includes(FLOW_TITLE), '缺省 full 档首请求必须含批处理纪律');
  assert.ok(system.includes('写类（tf-write / tf-edit / tf-append / tf-revert）成功'), '写类不回执那段在');
});

test('D2. E2E：protocolSections={flow:false} 落进首请求（回退面生效）', async () => {
  const off = await firstSystem({ protocolSections: { flow: false } });
  assert.ok(!off.includes(FLOW_TITLE), '关段后首请求不得出现该段');
  assert.ok(off.includes('## 取回纪律'), '其余段不受影响');
  // 首请求 = 系统提示 + 协议 + 不变量：协议本身在中间，用包含断言（协议开头逐字节来自关段输出）
  assert.ok(off.includes(composeProtocolText({ sections: { flow: false } }).slice(0, 120)), '协议开头仍是 HEAD 字节');});

// ---------------------------------------------------------------- E 组：对照组

test('E1. 对照组：新断言不是恒真——关段与开段必须不同，且段标题只出现一次', () => {
  const on = composeProtocolText();
  const off = composeProtocolText({ sections: { flow: false } });
  assert.notEqual(on, off, '若 flow 没接进 LEVEL_SECTIONS，本断言会失败（段没生效）');
  assert.equal(on.split(FLOW_TITLE).length - 1, 1, '段标题唯一（不得被重复拼进去）');
  assert.ok(PROTOCOL_SECTION_IDS.includes('flow'), 'canonical 段序里必须有 flow');
  // H2-⑨：notes 段（默认不进档位，金样不受影响）追加在 flow 之后；flow 仍是**默认装配**
  // 的最后一个段（金样 = 纯尾部追加的判据不变）。
  const defaultLast = PROTOCOL_SECTION_IDS.filter((id) => LEVEL_SECTIONS.full.includes(id)).at(-1);
  assert.equal(defaultLast, 'flow', '默认装配段序的最后一段仍是 flow（金样纯追加口径）');
});
