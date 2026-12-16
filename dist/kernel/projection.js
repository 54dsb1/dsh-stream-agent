// kernel/projection.ts —— 工具结果的确定性投影 + 自适应保留决策（0.6.2 第二轮归因）
//
// 目标：结果一返回就投影，而不是把原文整段塞进后续每个请求。
//   · 测试/命令：失败断言 + 关键栈 + 首尾日志；
//   · 搜索：匹配行（文件:行号）+ 首尾命中，原文按句柄取回；
//   · 写入：路径/版本/差异句柄由 task-state 块承担（本模块只处理文本结果）。
// 自适应规则（用户给定算例）：预计少发送的 Token 必须覆盖索引开销 + 预计取回开销；
// 若取回会新增一次模型请求，把该请求的完整输入/输出也算进去。
//   saved = (S - P) × reuse
//   cost  = P + S + requestCostChars      （一次取回；S 为原文，P 为投影/索引）
//   project ⇔ saved > cost
//
// 内核纪律：零 IO、零框架依赖、纯函数、确定性（同输入同字节）。

                                         
                   
                           
                         
                   
                   
                        
                        
                                             
                           
 

export const DEFAULT_RESULT_PROJECTION_POLICY                         = {
  enabled: true,
  thresholdChars: 2_000,
  maxLines: 40,
  expectedReuse: 3,
  requestCostChars: 4_000,
};

                                        
               
              
                  
               
                              
                  
                                 
 

                                         
                     
                                                       
               
                 
                     
 

/** 失败/断言类行：测试与命令输出的关键证据。 */
const FAILURE_LINE_RE = /(?:^|\s)(?:FAIL|FAILED|ERROR|AssertionError|Traceback|panic:|expected|actual|✗|×|--- FAIL|E\s{2,}|[A-Za-z_$][\w.$]*Error:)/i;
/** 栈帧行：at foo (file:line) / File "x.py", line N / #N 0x... */
const STACK_LINE_RE = /(?:^\s*at\s+|^\s*File\s+"|^\s*#\d+\s+0x|^\s+\.\.\.\s+\d+\s+more)/;
/** 搜索类输出：path:line: text / path:line:text */
const SEARCH_LINE_RE = /^[^\s:][^:]*:\d+(?::\d+)?:/;

/** Strong line signals shared with StreamBash's bounded capture. */
export function isDiagnosticLine(line        )          {
  return /(?:^|\s)(?:FAIL(?:ED)?\b|ERROR\b|fatal:|panic:|Traceback \(most recent|[\w.$]{1,80}Error:|error [A-Z]{1,8}\d+:|E\s{2,}\S|✗|×)/i.test(line);
}

function isTestLike(text        )          {
  return /(?:AssertionError|Traceback \(most recent call last\)|--- FAIL|FAILED\s*\(|panic:|expected .* actual|✗|×)/i.test(text);
}

function isSearchLike(tool        , text        )          {
  if (tool === 'tf-grep' || tool === 'tf-glob') return true;
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  if (lines.length === 0) return false;
  const hits = lines.filter((l) => SEARCH_LINE_RE.test(l)).length;
  return hits >= Math.min(5, Math.ceil(lines.length * 0.5));
}

function dedupPreserve(lines                   )           {
  const seen = new Set        ();
  const out           = [];
  for (const line of lines) {
    if (seen.has(line)) continue;
    seen.add(line);
    out.push(line);
  }
  return out;
}

function headTail(lines                   , head        , tail        )           {
  if (lines.length <= head + tail) return [...lines];
  return [...lines.slice(0, head), `…（省略 ${lines.length - head - tail} 行）…`, ...lines.slice(lines.length - tail)];
}

function buildBody(input                       )                                 {
  const lines = input.text.split(/\r?\n/);
  const max = Math.max(4, input.policy.maxLines);

  if (isTestLike(input.text) || (!input.ok && lines.some(isDiagnosticLine))) {
    const failures = lines.filter((l) => FAILURE_LINE_RE.test(l) || isDiagnosticLine(l));
    const stacks = lines.filter((l) => STACK_LINE_RE.test(l)).slice(0, Math.max(4, Math.floor(max / 3)));
    const picked = dedupPreserve([...failures, ...stacks]);
    const body = picked.length > 0
      ? headTail(picked, Math.ceil(max * 0.7), Math.floor(max * 0.3))
      : headTail(lines, Math.ceil(max * 0.5), Math.floor(max * 0.3));
    return { body: body.join('\n'), kind: 'test-failures' };
  }

  if (isSearchLike(input.tool, input.text)) {
    const hits = lines.filter((l) => SEARCH_LINE_RE.test(l));
    const picked = hits.length > 0 ? hits : lines.filter((l) => l.trim() !== '');
    return { body: headTail(picked, Math.ceil(max * 0.8), Math.floor(max * 0.2)).join('\n'), kind: 'search-hits' };
  }

  return { body: headTail(lines, Math.ceil(max * 0.6), Math.floor(max * 0.3)).join('\n'), kind: 'head-tail' };
}

/**
 * 投影决策 + 投影正文。`projected=false` 时调用方应走既有 cap 逻辑（不改变旧行为）。
 */
export function projectToolResult(input                       )                         {
  const S = input.text.length;
  if (!input.policy.enabled || S <= input.policy.thresholdChars) {
    return { projected: false, text: input.text, reason: 'below-threshold', savedChars: 0 };
  }
  const handle = input.handle ?? '';
  if (handle === '') {
    // 无句柄 = 原文取不回，投影会丢事实（模型无法恢复）→ 保持原文/既有裁剪面。
    return { projected: false, text: input.text, reason: 'no-handle', savedChars: 0 };
  }

  const { body, kind } = buildBody(input);
  const header = `[tf-stream:projection tool=${input.tool} kind=${kind} handle=${handle}]`
    + `\n原文 ${S} 字符 → 投影 ${body.length} 字符；完整输出用 tf-peek handle="${handle}"（from_line/to_line 可分段取回）。`;
  const projectedText = `${header}\n${body}`;
  const P = projectedText.length;
  const reuse = Math.max(1, input.policy.expectedReuse);
  const requestCost = Math.max(0, input.policy.requestCostChars);
  const saved = (S - P) * reuse;
  const cost = P + S + requestCost;
  if (saved <= cost) {
    return {
      projected: false, text: input.text, reason: `not-worth-it(saved=${saved} cost=${cost})`, savedChars: 0,
    };
  }
  return {
    projected: true, text: projectedText,
    reason: `${kind}(saved=${saved} cost=${cost} reuse=${reuse})`,
    savedChars: S - P,
  };
}
