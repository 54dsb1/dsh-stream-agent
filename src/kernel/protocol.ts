// kernel/protocol.ts —— 协议文本组件化（v0.4.1-beta.1）
//
// 把 DEFAULT_PROTOCOL_TEXT 拆成 7 个具名段，由 composeProtocolText 组装。三条红线：
//   1. 缺省组装 composeProtocolText() 与 test/golden/v040-protocol.txt **逐字节一致**
//      （金样是当前协议基线；有意变更必须同步更新金样并跑 test/v041-protocol.test.ts，
//      稳定前缀字节不漂移 = 缓存零回归）；
//   2. 构造期冻结（O4）：组装在驱动器构造期完成，稳定前缀内无任何动态字段；
//   3. 内核零依赖、无 IO（与 modes.ts 同层纪律）。
//
// 组装规则：
//   - 档位（level）决定"默认含哪些段 + 各段用哪份文本"：full = 全 7 段原文（缺省）；
//     lean = 全 7 段压缩说明文字；minimal = 只含 syntax/plan/results/finalSummary/rules。
//   - sections 显式增删段：false = 落选；true = 本档未含的段也加回（canonical 段序不变）。
//   - enablePlan: false 硬联动去 plan 段（协议不声明一个会被拒的命令；sections.plan: true
//     不能复活——命令级失败兜底仍在驱动器里，构成防御纵深）。
//   - 某段在某档没有专属文本时回退用 full 文本（如 lean/minimal 的 plan、lean 的 finalSummary）。
//
// flow 只提供可选的批量操作、投影和分支语法。

export const PROTOCOL_SECTION_IDS = ['syntax', 'plan', 'results', 'selfread', 'timing', 'finalSummary', 'rules', 'peek', 'v11', 'v12', 'v14', 'v15', 'flow', 'notes'] as const;
export type ProtocolSectionId = (typeof PROTOCOL_SECTION_IDS)[number];

export const PROTOCOL_LEVELS = ['full', 'lean', 'minimal'] as const;
export type ProtocolLevel = (typeof PROTOCOL_LEVELS)[number];

/** 装配/请求面档位归一：未知值回 full（fail-open，档位写错不阻断装载；与 asSurfaceProfile 同风格）。 */
export function asProtocolLevel(value: string | undefined): ProtocolLevel {
  return value === 'lean' || value === 'minimal' ? value : 'full';
}

/** 各档默认含哪些段（canonical 段序以 PROTOCOL_SECTION_IDS 为准，与这里排列无关）。 */
export const LEVEL_SECTIONS: Record<ProtocolLevel, readonly ProtocolSectionId[]> = {
  full: ['syntax', 'plan', 'results', 'selfread', 'timing', 'finalSummary', 'rules', 'peek', 'flow'],
  lean: ['syntax', 'plan', 'results', 'selfread', 'timing', 'finalSummary', 'rules', 'peek', 'flow'],
  minimal: ['syntax', 'plan', 'results', 'finalSummary', 'rules', 'peek'],
};

// ---------------------------------------------------------------------------
// full 段文本（0.4.0-beta.1 DEFAULT_PROTOCOL_TEXT 的程序化切分，逐字节勿手改；
// 改前先跑 test/v041-protocol.test.ts 金样测试，确认是有意变更并更新金样）
// ---------------------------------------------------------------------------

/** full.syntax：语法表与改写、搜索、读取范围说明（协议成本大头）。 */
const FULL_SYNTAX = `## tf-* 单流协议（本回合唯一工具语法）

<tf-write path="相对/绝对路径" id="w1">
文件正文原文（原样输出，直到闭合标签）
</tf-write>
<tf-read path="相对/绝对路径" id="r1" offset="100" limit="50"/>
<tf-edit path="src/app.ts" id="e1" depends_on="r1">
<<<<<<< OLD
被替换的原文（精确字面量，全文唯一；不做模糊匹配）
=======
替换后的新文
>>>>>>> NEW
</tf-edit>
<tf-append path="notes.md" id="a1" anchor="锚点原文（可选；缺省=追加到文件末尾）">
追加正文（原样输出，直到闭合标签；不改既有内容）
</tf-append>
<tf-grep pattern="正则" path="src" include="*.ts" id="g1"/>
<tf-glob pattern="**/*.md" id="gl1"/>
<tf-bash cmd="命令行" id="b1"/>
<tf-peek handle="obs:read:c3@v1" from_line="10" to_line="20" id="p1"/>

tf-read 的 offset 是起始行（从 1 起），limit 是行数。tf-grep 返回匹配行，tf-glob 返回路径。标签闭合即执行，结果随下一请求返回。`;

const FULL_PLAN = `## 可选任务清单\n<tf-plan id="p1">\n- [a1] 事项说明\n- [a2] 另一事项\n</tf-plan>\n新清单替换旧清单，不影响停止时机。`;

/** full.results：结果获取与句柄语义。 */
const FULL_RESULTS = `## 结果获取
tf-read 和 tf-bash 返回观测，写入返回回执。长输出可能只返回片段、投影或句柄。以实际回执为准。
[tf-stream:error] 表示调用失败。根据具体错误调整参数，避免原样重试。
旧结果有句柄时用 tf-peek。已归档且句柄未知时，用 tf-history queries="文件路径,关键词" 定位，再按 handle 和行号取回。`;

const FULL_SELFREAD = `## 读取已写入的文件
tf-read 读取自写文件时默认也会回灌全文。上下文压缩后可以重新读取原文，局部内容可用 tf-peek 按行取回。`;

/** full.timing：幂等/写序/peek 延迟/平台注意。 */
const FULL_TIMING = `## 时序与重发规则
- 同 id 同内容重复声明只返回原回执。新操作用新 id。被拒且无副作用的命令可用原 id 修正。
- 独立调用可并行，依赖项用 depends_on 标明。若下一步需要读取结果再决定，等观测返回。
- 后续命令等待已闭合的 tf-write。提前 tf-peek 可延迟到句柄生成后执行。`;

const FULL_FINALSUMMARY = '可选结束标记 <tf-final id="f1" summary="回答内容"/>。任务完成后也可直接用正文回答，无需固定格式。';

/** full.rules：规则 1-7（含 DSML/原生格式禁令）。 */
const FULL_RULES = `规则：
1. tf-write 的标签体是原始文件内容。局部修改用 tf-edit，OLD 须唯一匹配。追加用 tf-append。
2. depends_on 可选，值为逗号分隔的任务内命令 id。cmd 属性内的双引号用 &quot;。
3. 调用时在正文中使用 tf-* 标签。工具反馈和示例仅供参考。`;

// ---------------------------------------------------------------------------
// lean 段文本（压缩说明文字；语法表与关键语义不减）
// ---------------------------------------------------------------------------

const LEAN_SYNTAX = `## tf-* 单流协议（本回合唯一工具语法）

<tf-write path="相对/绝对路径" id="w1">
文件正文原文（原样输出，直到闭合标签）
</tf-write>
<tf-read path="相对/绝对路径" id="r1" offset="100" limit="50"/>
<tf-edit path="src/app.ts" id="e1" depends_on="r1">
<<<<<<< OLD
被替换的原文（精确字面量，全文唯一；不做模糊匹配）
=======
替换后的新文
>>>>>>> NEW
</tf-edit>
<tf-append path="notes.md" id="a1" anchor="锚点原文（可选；缺省=追加到文件末尾）">
追加正文（原样输出，直到闭合标签；不改既有内容）
</tf-append>
<tf-grep pattern="正则" path="src" include="*.ts" id="g1"/>
<tf-glob pattern="**/*.md" id="gl1"/>
<tf-bash cmd="命令行" id="b1"/>
<tf-peek handle="obs:read:c3@v1" from_line="10" to_line="20" id="p1"/>

标签闭合即执行，结果随下一请求返回。`;

const LEAN_RESULTS = `## 结果获取
tf-read 和 tf-bash 返回观测，写入返回回执，失败见 [tf-stream:error]。长输出可能只返回片段或句柄。用 tf-peek 按实际句柄取回。`;

const LEAN_SELFREAD = `## 读取已写入的文件
tf-read 读取自写文件时默认也会回灌全文，局部内容可用 tf-peek 按行取回。`;

const LEAN_TIMING = `## 时序与重发规则
- 同 id 同内容重复声明 = 幂等（返回原回执不重复执行）；同 id 不同内容被拒（换新 id）；被拒的命令可用原 id 修正后重发。
- 后续命令自动等待先闭合的 tf-write（先写后读不会读到旧内容）；提前 tf-peek 会自动延迟到句柄产出，或加 depends_on 挂到产出命令上。`;

const LEAN_RULES = `规则：
正文中用 tf-* 标签调用。tf-write 原样写入，tf-edit 精确替换唯一的 OLD。cmd 内的双引号用 &quot;。
独立调用可并行。depends_on 可选，值为逗号分隔的命令 id。依赖实际结果时先等观测返回。`;

// ---------------------------------------------------------------------------
// minimal 段文本（语法铁律面；解释性散文落选，harness 才是权威）
// ---------------------------------------------------------------------------

const MINIMAL_SYNTAX = `## tf-* 单流协议
工具使用下列尖括号标签，标签闭合即执行。一次可发多条，结果随下一请求返回。

<tf-read path="main.py" id="r1"/>
<tf-grep pattern="def main" path="src" include="*.py" id="g1"/>
<tf-glob pattern="**/*.py" id="g2"/>
<tf-write path="demo.py" id="w1">
print(42)
</tf-write>
<tf-bash cmd="python demo.py" id="b1" depends_on="w1"/>
<tf-edit path="main.py" id="e1" depends_on="r1">
<<<<<<< OLD
print(42)
=======
print(43)
>>>>>>> NEW
</tf-edit>
<tf-append path="notes.md" id="a1">一行文本</tf-append>
tf-write 的文件内容直接放在开始和结束标签之间。tf-edit 精确替换唯一匹配，tf-append 默认追加至末尾。`;

const MINIMAL_RESULTS = `## 结果获取
tf-read 和 tf-bash 返回观测，写入返回回执，失败见 [tf-stream:error]。长输出或重复内容可能仅返回片段或句柄。`;

const MINIMAL_FINALSUMMARY = FULL_FINALSUMMARY;

const MINIMAL_RULES = `新调用用新 id，同 id 同参数重发只返回原回执。depends_on 可选，逗号分隔已声明的 id。cmd 内的双引号可写成 &quot;。`;

const MINIMAL_PEEK = `## 取回纪律
tf-read 的 offset/limit 是起始行（从 1 起）和行数。取回旧输出用实际句柄，例如 <tf-peek handle="obs:read:r1@v1" from_line="10" to_line="20"/>。`;

/** full.peek：取回纪律（0.5.0 §7.3(4) 协议引导——目标 k→1，分页取回每次都是一次新请求）。
 *  文本为自有 PROTOCOL-v1 语义（语义见 PROTOCOL-v1.md §peek；thinkflow 列为参考实现）。 */
const FULL_PEEK = `## 取回纪律
- 先定位相关行。tf-peek 的 from_line 和 to_line 是从 1 起的闭区间。需要多个独立片段时可同时请求。
- [unchanged] 表示内容已返回且未变化。部分重叠时可能只返回新增行。
- 大文件可按行锚选取片段。遇到 [budget] 时可用 tf-grep 缩小范围。`;

/**
 * v11 段（v1.1.0 新语法）：默认不进任何档位（LEVEL_SECTIONS 不含它），故金样逐字节不变、
 * 旧会话前缀缓存零回归。需显式 `sections: { v11: true }` 或装配 `protocolSections` 开启。
 * 内容为本轮四项新能力的模型可见语法（字符级取回 / 活动项 / 文件版本守卫）。
 */
const FULL_V11 = `## v1.1 增强语法（显式开启；未开启时这些能力不对模型可见）

- 字符级取回：<tf-peek handle="..." offset="N" query="字面串" id="p1"/>。
  offset 为字符起点；query 从 offset 起找首次出现并从该处返回（带 next offset=N 续搜提示）。
  未命中是正常结果（正文一行"query 未命中"，先 tf-grep 定位或改 offset）；优先级高于 symbol/行段。
- 活动项：tf-plan 正文里单独一行 "> [id]" 声明当前唯一活动项（重复声明只认第一条）。
- 文件版本守卫：改文件前须先 tf-read；文件被外部改动会收到 revision_conflict（重新读）；
  范围读后编辑请用 tf-edit offset="起始行" 声明目标行，未覆盖会收到 read_required。`;

/**
 * v12 段（v1.2.0，b 通道 PTC 对齐）：默认不进装配（金样不变）；需显式开启。
 * 仅 code 通道 + enableCode 时可见，描述 tf-code 的 state/format/sandbox/release 属性。
 */
const FULL_V12 = `## v1.2 代码通道增强（b 通道，显式开启；须 enableCode 且宿主 PTC runtime 在位）

- <tf-code format="function-body|repl|script" state="命名状态域" sandbox="read-only|workspace-write|danger-full-access" id="c1">程序</tf-code>：
  format 选择执行形态（对齐宿主 executionMode 三档）；state 让变量跨调用存活（宿主按对象身份保留）；
  sandbox 解析为宿主策略（未配置解析端口时不传，宿主保持自身默认）；不在白名单内的值会被结构化拒绝。
  沙箱策略改变时保留态按宿主契约作废——同一 state 名在新策略下从空白内存开始，不跨策略复用。
- <tf-code state="dom" release="true" id="c2"/>：释放命名状态域（清空宿主保留态）。
- 未给出的属性一律不传宿主，宿主缺失这些字段时行为与旧版一致。`;

/**
 * v14 段（v1.4.0，0.5.3）：tf-code 单次提权（宿主 run_code 的 sandbox_permissions 同构）。
 * 默认不进装配（金样逐字节不变）；显式开启或 code+bridge 精确追加时才可见。
 * 编号避让：v1.3.0 已用于 0.5.2 的契约收敛（沙箱白名单/release 语义/receipt:N 等），
 * 那些是既有命令语义的修正，不需要新段；提权是**新增属性**，故单列一段。
 */
const FULL_V14 = `## v1.4 单次提权（显式开启；宿主提供沙箱策略与审批服务时可用）

- <tf-code sandbox_permissions="workspace-write|danger-full-access" justification="一句理由" id="c1">程序</tf-code>：
  两个属性必须成对出现；审批只覆盖**本次**程序执行，不改变会话常驻策略，也不落盘。
- 提权执行不携带 stateOwner：同一次调用里 state= 会被忽略（旧内存态不得在更宽策略下复活）。
- 被拒绝时命令结构化失败（escalation-denied）：不要绕过沙箱重试；先检查是否真的需要更宽权限。
- 宿主未提供策略/审批服务时命令直接失败（escalation-unavailable）——不要假设提权一定可用。`;

/**
 * v15 段（v1.5.0，0.6.0 正式版）：私有变更回执与守卫式回滚（对齐 [TF]/changes.py）。
 * 默认不进装配（金样逐字节不变）；需显式 `sections: { v15: true }` 或装配 protocolSections 开启。
 * 覆盖核验缺口修复：快照回执（begin/complete 语义）+ tf-changes/tf-diff/tf-revert。
 */
const FULL_V15 = `## v1.5 变更回执与守卫回滚（显式开启；对齐 thinkflow changes.py）

- 每次 tf-write/tf-edit/tf-append 成功后登记一条私有回执（before/after 快照 + sha256）。
  回执目录在模型输入之外，不可经 tf-write 覆盖。
- <tf-changes id="ch1"/>：列出本会话回执（id/操作/路径/状态/可否回滚/expected 哈希）。
  可加 path="..." 只看某路径。
- <tf-diff change="回执id" id="d1"/>：该次变更的 unified diff（快照对快照，不是对当前文件）。
- <tf-revert change="回执id" expected="after哈希" id="r1"/>：守卫式回滚到该次变更前的内容。
  expected 必须等于回执的 after_hash 且等于文件当前哈希（双重校验）；文件已被后续编辑改动
  会收到 revision_conflict——不要绕过，先 tf-changes 找到覆盖当前状态的那条回执。
- 新建文件（before 不存在）不可回滚删除（new_file_requires_manual_recovery）；
  超大/二进制/含密钥内容的变更只存元数据（快照不可用原因如实给出）。`;

const FULL_FLOW = `## 工具结果与可选投影
独立只读操作可合并为一次 tf-batch。例：
<tf-batch id="b1">{"ops":[{"tool":"tf-read","path":"a.ts","select":"ERROR"},{"tool":"tf-grep","pattern":"TODO","path":"src"}],"head":40}</tf-batch>
多文件用 {"tool":"tf-read","forEach":{"glob":"src/**/*.ts"},"head":5}。
tf-read 和 tf-peek 也可直接筛选，如 <tf-read path="a.log" select="re:ERROR|WARN" head="20"/>。
处理顺序为 lines → where → select → head → aggregate。select 默认为子串，re: 表示正则。where 支持 line.contains("...")、line.startsWith("...")、line.matches(re:...) 及 && / || 组合。
aggregate 可选 count、csv、json、join:分隔符。原文可按句柄取回。可选预写分支体 ≤500 字符。
  expect_sha（tf-read / tf-peek 的属性）仅对 ≥2KB 内容有效。`;
const LEAN_FLOW = `tf-batch 可合并独立只读操作。tf-read / tf-peek 也支持 select、head、count、where 和 aggregate。可选分支体 ≤500 字符。expect_sha（tf-read / tf-peek）仅对 ≥2KB 内容有效，小文件直接读更省。`;

/**
 * notes 段（0.5.4-P8 批次二 / H2-⑨ Folio L1 顺带笔记）：默认**不进任何档位**
 * （LEVEL_SECTIONS 不含它）——金样逐字节不变；由 noteLog.enabled 在装配面注入
 * （false = 协议段不追加、parser 不捕获，逐字节现状）。
 * 语义：模型每次回复末尾可附一行 [note: ...]，这行免费（不构成命令、不算取回），
 * harness 捕获入会话级清单，压缩折叠时把最近 N 条保留进 durable 区作检索索引。
 */
const FULL_NOTES = `## 顺带笔记（免费，可选）
- 每次回复的最后一行可附一行 [note: 当前状态/关键事实/下一步]（≤120 字符）。
- 这一行**免费**：不需要额外调用、不构成命令、不影响任何命令语义，仅供 harness 记账——
  上下文压缩后，最近的笔记会以紧凑清单保留，作为「哪一轮知道什么」的检索索引。`;

const LEAN_NOTES = `## 顺带笔记（免费，可选）
- 回复最后一行可附 [note: 状态/关键事实/下一步]（≤120 字符）：免费、不构成命令、仅供 harness 记账；压缩后最近笔记以紧凑清单保留作检索索引。`;

/** 各档各段文本；缺项回退 full（composeProtocolText 负责回退）。 */
export const SECTION_TEXTS: Record<ProtocolLevel, Partial<Record<ProtocolSectionId, string>>> = {
  full: {
    syntax: FULL_SYNTAX,
    plan: FULL_PLAN,
    results: FULL_RESULTS,
    selfread: FULL_SELFREAD,
    timing: FULL_TIMING,
    finalSummary: FULL_FINALSUMMARY,
    rules: FULL_RULES,
    peek: FULL_PEEK,
    v11: FULL_V11,
    v12: FULL_V12,
    v14: FULL_V14,
    v15: FULL_V15,
    flow: FULL_FLOW,
    notes: FULL_NOTES,
  },
  lean: {
    syntax: LEAN_SYNTAX,
    plan: FULL_PLAN,
    results: LEAN_RESULTS,
    selfread: LEAN_SELFREAD,
    timing: LEAN_TIMING,
    finalSummary: FULL_FINALSUMMARY,
    rules: LEAN_RULES,
    peek: FULL_PEEK,
    flow: LEAN_FLOW,
    notes: LEAN_NOTES,
  },
  minimal: {
    syntax: MINIMAL_SYNTAX,
    plan: FULL_PLAN,
    results: MINIMAL_RESULTS,
    finalSummary: MINIMAL_FINALSUMMARY,
    rules: MINIMAL_RULES,
    peek: MINIMAL_PEEK,
  },
};

export interface ComposeProtocolOptions {
  /** 协议档位（缺省 full = 0.4.0-beta.1 原文逐字节）。 */
  level?: ProtocolLevel;
  /** 显式增删段：false = 落选；true = 本档未含的段也加回。未知 id 抛错（fail-fast，不静默）。 */
  sections?: Partial<Record<ProtocolSectionId, boolean>>;
  /** Optional checklist syntax. */
  enablePlan?: boolean;
  /** expect_sha 提示开关（默认 true 保持全文逐字节不变；contentIdentity 关闭时传 false 省 token）。 */
  expectSha?: boolean;
}

export function composeProtocolText(opts: ComposeProtocolOptions = {}): string {
  const level = opts.level ?? 'full';
  if (!(PROTOCOL_LEVELS as readonly string[]).includes(level)) {
    throw new Error(`[protocol] 未知协议档位: ${String(level)}（可用: ${PROTOCOL_LEVELS.join(', ')}）`);
  }
  const overrides = opts.sections ?? {};
  for (const key of Object.keys(overrides)) {
    if (!(PROTOCOL_SECTION_IDS as readonly string[]).includes(key)) {
      throw new Error(`[protocol] 未知协议段 id: ${String(key)}（可用: ${PROTOCOL_SECTION_IDS.join(', ')}）`);
    }
  }
  const included = new Set<ProtocolSectionId>(LEVEL_SECTIONS[level]);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === true) included.add(key as ProtocolSectionId);
    else if (value === false) included.delete(key as ProtocolSectionId);
  }
  if (opts.enablePlan === false) included.delete('plan');
  const text = PROTOCOL_SECTION_IDS
    .filter((id) => included.has(id))
    .map((id) => {
      const section = SECTION_TEXTS[level][id] ?? SECTION_TEXTS.full[id]!;
      return section;
    })
    .join('\n\n');
  // 0.6.0：contentIdentity 默认关闭时，协议里不再宣传 expect_sha（默认装配省 token）；
  // 缺省（undefined）= true，保持 full 档原文逐字节不变（金样兼容）。
  if (opts.expectSha === false) {
    return text
      .replace(/\n[ \t]*expect_sha（tf-read \/ tf-peek 的属性）[^\n]*/g, '')
      .replace(/[ \t]*expect_sha（tf-read \/ tf-peek）仅对 ≥2KB 内容有效，小文件直接读更省。/g, '');
  }
  return text;
}

export interface ProtocolPreviewSection {
  id: ProtocolSectionId;
  /** 是否包含在本次组装里。 */
  included: boolean;
  /** 段文本字符数（included=false 时为 null）。 */
  chars: number | null;
  /** 段文本来源档位（回退 full 时如实标注）。 */
  source: ProtocolLevel;
}

export interface ProtocolPreview {
  level: ProtocolLevel;
  text: string;
  /** 组装后总字符数。 */
  chars: number;
  /** full 档缺省组装的字符数（对比基准）。 */
  fullChars: number;
  /** 相对 full 档节省的字符数（可为负——加回段落时）。 */
  savedChars: number;
  sections: ProtocolPreviewSection[];
}

/** 组装 + 逐段统计（CLI protocol 子命令与测试共用同一投影；纯函数，无 IO）。 */
export function protocolPreview(opts: ComposeProtocolOptions = {}): ProtocolPreview {
  const level = opts.level ?? 'full';
  const text = composeProtocolText(opts);
  const overrides = opts.sections ?? {};
  const baseSet = new Set<ProtocolSectionId>(LEVEL_SECTIONS[level]);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === true) baseSet.add(key as ProtocolSectionId);
    else if (value === false) baseSet.delete(key as ProtocolSectionId);
  }
  if (opts.enablePlan === false) baseSet.delete('plan');
  const sections = PROTOCOL_SECTION_IDS.map((id): ProtocolPreviewSection => {
    if (!baseSet.has(id)) return { id, included: false, chars: null, source: level };
    const levelText = SECTION_TEXTS[level][id];
    // 来源如实标注：档位文本缺省回退、或与 full 同文（如 lean/minimal 的 plan）时标 full
    // 0.6.0 审查 P3：levelText 缺失时实际用的是 full 文本，source 不能标成当前档位。
    const sourceText = levelText ?? SECTION_TEXTS.full[id]!;
    const text = sourceText;
    return {
      id,
      included: true,
      chars: text.length,
      source: levelText === undefined || level === 'full' || levelText === SECTION_TEXTS.full[id] ? 'full' : level,
    };
  });
  // Keep the preview baseline aligned with the selected content identity setting.
  const fullChars = composeProtocolText({ expectSha: opts.expectSha }).length;
  return {
    level,
    text,
    chars: text.length,
    fullChars,
    savedChars: fullChars - text.length,
    sections,
  };
}

/**
 * 只取指定增强段的文本（不携带默认 8 段）。
 * 用于 code+bridge 通道在窄桥协议段后**精确追加** v11/v12/v14/v15，而不把 0.4 默认协议整段注入
 * （后者会破坏"bridge 约 200 字符"与 preset 让位的设计）。
 */
export function enhancedSectionTexts(ids: readonly ProtocolSectionId[]): string {
  return ids
    .filter((id) => id === 'v11' || id === 'v12' || id === 'v14' || id === 'v15' || id === 'notes')
    .map((id) => SECTION_TEXTS.full[id] ?? '')
    .filter((s) => s !== '')
    .join('\n\n');
}
