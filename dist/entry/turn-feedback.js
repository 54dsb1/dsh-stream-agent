// Recognize and correct malformed actions, copied records and interrupted output.

/** 0.6.2（第七轮）：模型复述系统回执（assistant prose 以 `[tf-stream:` 开头）时的
 *  纠正预算（每回合）。 */
export const MAX_INVOKE_CORRECTIONS = 3;

export const MAX_PROTOCOL_ECHO_NUDGES = 4;

/**
 * v0.6.3：系统注入块/回执块的**回显前缀**（单点定义）。
 * 旧实现只认 `[tf-` 与 `【系统自动记录` 两处字面量（第十三轮）。v0.6.3 起 digest 块头
 * 改为「（内部动作记录：第 N 步）」——这是系统文本，模型复述它既不是命令也不是交付。
 * protocolEcho 判定与 #commitStepDigest 的 committedProse 排除共用本集合，避免改块头
 * 后回显识别出现盲区（office-ssb-55085 第 7 步把回执块当模板续写 57k 字符伪造回执）。
 * 旧版中性 ACK 只在整段匹配时才过滤，避免吞掉同一条消息中的真实回答。
 */
const PROTOCOL_ECHO_PREFIXES                    = [
  '[tf-',
  '【系统自动记录',
  '（内部动作记录',
  '<result',
  '<name>',
  '<output>',
  '[已执行上一步',
  '[句柄目录增量',
  'user[句柄目录增量',
];

/** v0.7.5：实时正文帧过滤前缀（在原协议回显前缀之外补插件 ACK / 写正文回史模板）。
 *  桌面端实时帧会逐 delta 显示文本；模型复述这些模板时若先显示再在落盘时被
 *  visibleAssistantProse 过滤，用户会看到一段"文件内容"闪现后消失。 */
export const LIVE_ECHO_PREFIXES                    = [
  ...PROTOCOL_ECHO_PREFIXES,
  '（已执行上一步', '（已提交上一步', '（已提交命令', '（已执行命令',
  '(已执行上一步', '(已提交上一步', '(已提交命令', '(已执行命令',
  '（本步的写入/代码内容',
  '（本步的代码/写入内容',
];

/** 旧版空工具步回执及完整的同义变体。要求整行、括号和回执指向，普通状态说明仍是正文。 */
const DIGEST_ACK = /^[（(]已(?:执行|提交)(?:上一步|本步)?命令[，,]结果见(?:随后的?)?工具回执[。.．]?[）)]$/;

export function isPluginDigestProse(text        )          {
  const trimmed = text.trim();
  if (trimmed === '') return false;
  // 0.6.5：带载荷的两种模板形态同样不是模型正文——
  //   ① `（已执行上一步命令；probe4.py 872 字节 · 末字节 0x0A（LF）。…）`
  //   ② 写正文回史块头 `（本步的写入/代码内容（原样回史…` / `（本步的代码/写入内容…`
  // 真机 office-ssb-55085 第 7 步把 ①+② 抄成正文，误以为 probe4.py 已落盘（第 8 步
  // 文件不存在）；office-ssb-50486 的 final 正文就是 ②。
  if (/（本步的(?:写入|代码)\/(?:代码|写入)内容/.test(trimmed)) return true;
  // 带载荷的 ACK：只有"ACK 之后为空或仍接着写正文回史块"才算插件模板——
  // 模型在 ACK 后补一段真实答案（"…\n答案 342"）时不能被吞掉。
  const firstLine = trimmed.split('\n')[0] .trim();
  if (/^（已执行上一步命令[；;]/.test(firstLine)) {
    const rest = trimmed.slice(firstLine.length).trim();
    return rest === '' || /^（本步的(?:写入|代码)\//.test(rest);
  }
  return trimmed.split(/\r?\n/).every((line) => {
    const compact = line.replace(/\s+/g, '');
    return compact === '' || compact === '（已执行上一步命令）' || DIGEST_ACK.test(compact);
  });
}

/** v0.7.5：模型复述的插件回执/内部模板只用于协议判定，不得作为可见 assistant 正文
 *  落盘（桌面端会把它显示成答案的一部分）。只隐藏整段都属于内部回显的文本；真实正文
 *  即使紧跟在 ACK 后也由 isPluginDigestProse 的保守口径保留，避免吞掉交付。 */
/** 窄判据：整段正文只是单个全角/半角括号里的下一步动作说明（如「（运行分析脚本…）」），
 *  不是最终结果。只用于一次通用续行提示，不检查任务关键词或产物路径。 */
export function isActionIntentProse(text        )          {
  const trimmed = text.trim();
  if (trimmed === '' || trimmed.includes('\n')) return false;
  if (!/^[（(][^（）()]{1,160}[）)]$/.test(trimmed)) return false;
  return /^[（(]\s*(?:运行|执行|核对|检查|验证|测试|分析|读取|查看|修改|写入|创建|生成|继续|处理|确认|排查|调试|编译|安装|构建|搜索|查找|整理|计算|保存|尝试|先|接下来|下面)/.test(trimmed);
}

export function visibleAssistantProse(text        )         {
  const normalized = normalizeProse(text);
  if (normalized === '') return '';
  if (isPluginDigestProse(normalized) || startsWithProtocolEcho(normalized)) return '';
  return text;
}

/** v0.3.2：正文归一化（连续空行压成一个；去首尾空白）——避免 "\n\n\n\n" 的空消息污染正文。 */
export function normalizeProse(text        )         {
  return text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** v0.6.3：正文是否以系统注入块/回执块的前缀开头（回显判定单点；见 PROTOCOL_ECHO_PREFIXES）。 */
export function startsWithProtocolEcho(text        )          {
  return PROTOCOL_ECHO_PREFIXES.some((prefix) => text.startsWith(prefix));
}

/**
 * v0.4.0（自 0.3.3 回流）：畸形/通配闭合标签的定向纠错注入。
 *
 * 真机形态：模型把协议通配当闭合标签输出 `</tf-*>`，或给闭合标签加属性
 * `</tf-write path="x">`。parser 已把它们判 malformed(stray-close-tag) 丢弃（不进 prose），
 * 但 fail-soft 只记台账时模型全程不知道错在哪，同一会话重复犯错、无产出收场。
 * 一次注入讲清合法语法的两种形态 + 收尾方式，把"猜语法"变成"照抄正确形态"。
 */
export function malformedCloserNudge(raw        )         {
  const shown = raw.length <= 40 ? raw : `${raw.slice(0, 40)}…`;
  return `[tf-stream:error cmd=protocol] 无效闭合 ${shown}：不存在 \`</tf-*>\` 这样的流级闭合，已丢弃不执行、不进入正文。`
    + '未解析的写命令没有落盘，也未占用 id；只重发缺少回执的完整命令，勿重放已执行项。'
    + '正文用同名闭合（如 </tf-write>），无正文用 />。';
}

/**
 * 0.5.1（2.1）：思考通道命中 `<tf-` 的一次性纠正。
 * 思考通道（reasoning-delta）不参与协议解析——命令只认正文通道；这里把"错误沉默"
 * 变成一次可见的纠正，避免模型在思考区写完命令后以为已执行。
 */
export const REASONING_CHANNEL_NUDGE = '[tf-stream:error kind=protocol-error:reasoning-channel] 思考中的标签不会执行。需要调用时，把闭合的 tf-* 标签放在正文中。';

/** 截断到上限（保留尾部标记，便于台账核对）。 */
export function capText(text        , limit        )         {  return text.length <= limit ? text : `${text.slice(0, limit)}…（截断 ${text.length - limit} 字符）`;
}

/** 0.6.2：select_key 的点路径投影（a.b.0.c）；未命中返回 undefined（不抛错）。 */
export function selectJsonPath(root         , path        )          {
  let cur          = root;
  for (const seg of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(seg)) {
      cur = cur[Number(seg)];
      continue;
    }
    if (!(seg in (cur                           ))) return undefined;
    cur = (cur                           )[seg];
  }
  return cur;
}

/**
 * v0.3.2：输出截断的续写注入。带已生成内容尾部（≤800 字符）——正文命令被 max-tokens
 * 截断时，模型可以从断点继续，而不是从头重写整个文件。
 */
export function truncationNudge(truncation                                 )         {
  const tail = truncation.raw.length <= 800
    ? truncation.raw
    : `…${truncation.raw.slice(truncation.raw.length - 800)}`;
  const head = truncation.reason === 'max-tokens'
    ? '上一条请求的输出触及 max tokens 上限，在句子/命令中途被截断。'
    : `上一条请求的输出在命令中途被截断（${truncation.reason}）。`;
  return [
    `[tf-stream:truncated reason=${truncation.reason}] ${head}`,
    '已完整闭合的命令都已执行，不要重复执行；未闭合的命令没有被执行。',
    '可使用新 id 重发被截断的命令，避免重复执行已生效的操作。',
    '若上一条写文件命令被截断或没有落地：先确认文件现状，只补写缺失部分；不要凭记忆重写整份文件或重推整题。',
    tail !== '' ? `已生成部分的尾部（供续写定位）：\n${tail}` : '',
  ].filter((line) => line !== '').join('\n');
}

/** 0.7.0：无正文的流级命令——它们的孤立闭合不可能吞掉写命令正文，不必注入语法纠错。
 *  真机 code-poly-python-scale-generator：一个孤立的 `</tf-stream>` 换来 9 行协议教科书，
 *  下一步 19k token 里前 1/3 在自省协议。
 *  0.7.0 回填：豁免只限真正的流级闭合；`</tf-read>` / `</tf-bash>` 等命令名的孤立闭合
 *  仍按 v0.6.6 定向纠错（ISSUE-2：回执与纠错要并存）。 */
export const NON_BODY_COMMANDS                      = new Set([
  'tf-stream',
]);

/** 0.6.2（ISSUE-4）：DSML/特殊 token 的纯包装标签名（无内容丢失，只记 debug note）。
 *  真机样本：`<｜｜DSML｜｜ calls>` / `</｜｜DSML｜｜ invoke>` / `</｜｜DSML｜｜ parameter>` /
 *  DeepSeek 原生 `<｜tool▁calls▁begin｜>`。 */
export const BENIGN_DSML_WRAPPERS                      = new Set([  'calls', 'invoke', 'parameter', 'function_calls', 'functioncalls',
  'tool_calls', 'toolcalls', 'tool_calls_begin', 'tool_calls_end',
  'tool▁calls▁begin', 'tool▁calls▁end', 'tool▁call▁begin', 'tool▁call▁end',
  'tool▁sep', 'tool_sep', 'begin▁of▁sentence', 'end▁of▁sentence',
]);

/** 纯包装标签（无属性、无内容）才可视为无信息丢失的 benign wrapper。 */
export function isPureDsmlWrapper(raw        )          {
  const trimmed = raw.trim();
  return /^<\/?\s*(?:[｜|]+\s*DSML\s*[｜|]*|dsml[_-]?)\s*[A-Za-z0-9_▁-]+\s*\/?>$/i.test(trimmed)
    || /^<\/?[｜|]+\s*[A-Za-z0-9_▁-]+\s*[｜|]*\s*\/?>$/i.test(trimmed);
}

/** 从 DSML/特殊 token 包装原文取标签名（`<｜｜DSML｜｜ calls>` → `calls`）。非噪声返回 null。 */
export function dsmlWrapperTagName(raw        )                {
  const named = /^<\/?\s*(?:[｜|]+\s*DSML\s*[｜|]*|dsml[_-]?)\s*([A-Za-z0-9_▁-]+)/i.exec(raw);
  if (named !== null) return named[1] .toLowerCase();
  const generic = /^<\/?[｜|]+\s*([A-Za-z0-9_▁-]+)/.exec(raw);
  return generic !== null ? generic[1] .toLowerCase() : null;
}
