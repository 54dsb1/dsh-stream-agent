// kernel/content-identity.ts —— 0.5.4-P8 批次二（H2-⑥）：内容寻址会话状态面（纯函数半边）
//
// 内核层纪律（与 tool-batch.ts / result-lifecycle.ts 同级）：零框架依赖、无 IO、无副作用。
// IO（磁盘哈希、状态块装配）由调用方（loop.ts）承担；哈希源复用既有实现
// （loop.ts contentFingerprint / obs change-store sha256 口径——sha256 前 16 位十六进制）。
//
// ## 语义（plan §6.6 H2-⑥）
//
//  - `expect_sha`（tf-read / tf-peek 属性，16-hex 截断 sha256）：执行前算内容哈希，匹配 →
//    回一行 `[tf-stream:receipt] unchanged sha=...`（零正文，反馈按 handle 类计）；失配 →
//    照常执行（正文照给，不做 delta_only——保持简单，失配 = 全文）。
//  - `tf-verify path="..." sha="..."`（blocking）：只回一行匹配/失配结果，不回正文。
//  - 压缩边界重放「内容状态块」（path → 当前 sha → 句柄，每路径一行，上限 64 行最近优先）
//    —— durable 前缀的一部分（appendHistory），跨换基存活。
//
// ## 回退与默认值（0.6.0 成本审计后调整）
//
// `contentIdentity: { enabled: false }` **默认关**（0.6.0 起）。成本审计见
// `docs/cost-benefit-hash-prediction.md`：内容状态块会在**每个压缩边界**重放（每路径一行，
// 上限 64 行），而 expect_sha / tf-verify 的收益取决于模型是否主动使用哈希核对；
// 在模型不主动使用的会话里，状态块是纯经常性支出。因此默认关闭，按需显式开启。
// 关闭 = expect_sha 属性忽略（逐字节现状）、无状态块、tf-verify 命令级结构化错误。

/** H2-⑥ 生效常量（normalize 后的形态）。 */
                                         
                                                              
                   
 

export const CONTENT_IDENTITY_DEFAULTS                                   = Object.freeze({ enabled: false });

                                            
                                  
                     
 

/** H2-⑥ 配置归一（与 normalizeProjectionOptions 同纪律：非法值回默认 + 告警，不抛错不静默）。 */
export function normalizeContentIdentityOptions(raw         )                            {
  const warnings           = [];
  const out                         = { ...CONTENT_IDENTITY_DEFAULTS };
  if (raw === undefined) return { options: out, warnings };
  if (raw === false) {
    out.enabled = false;
    return { options: out, warnings };
  }
  if (raw === true) {
    // 0.6.0：默认已改为 false，true 必须显式落到 enabled（旧实现靠"默认 true"碰巧正确）。
    out.enabled = true;
    return { options: out, warnings };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push(`contentIdentity 必须是对象、true 或 false，实际 ${Array.isArray(raw) ? 'array' : String(raw)}；已按默认值处理`);
    return { options: out, warnings };
  }
  const enabled = (raw                           )['enabled'];
  if (enabled === undefined) return { options: out, warnings };
  if (typeof enabled === 'boolean') out.enabled = enabled;
  else warnings.push(`contentIdentity.enabled 必须是布尔值，实际 ${fmt(enabled)}；已按默认 ${CONTENT_IDENTITY_DEFAULTS.enabled} 处理`);
  return { options: out, warnings };
}

/** expect_sha / tf-verify 的 sha 合法形态：16 位十六进制（sha256 截断；大小写不敏感，归一为小写）。 */
export function normalizeSha16(value        )                {
  const v = value.trim().toLowerCase();
  return /^[0-9a-f]{16}$/.test(v) ? v : null;
}

/**
 * expect_sha 匹配回执（一行，零正文；反馈按 handle 类计——[tf-stream:receipt 层 0）。
 *
 * S3-10（P8-r1）：此前回执恒定写"需要行段用 tf-peek"，但回执路径**没有句柄**——模型拿到
 * 一条指向不存在的取回地址的指引（假陈述）。现在由调用方传入该路径的观测句柄（回执路径
 * 会登记一次 obs 观测，见 loop.ts #receiptObservationHandle）；确实拿不到句柄时如实说明，
 * 不再给出不可执行的指引。
 */
export function renderReceiptUnchangedLine(sha        , handle         , source                    = 'disk')         {
  const tail = handle !== undefined && handle !== ''
    ? `需要行段用 tf-peek handle="${handle}" from_line=.. to_line=..`
    : '本条为零正文回执（未登记观测句柄：文件过大/不可读；需要正文请重新 tf-read）';
  // 0.6.0 审查 P3：tf-peek 的 expect_sha 比的是句柄原文而非磁盘——文案不能再说"磁盘内容未变"。
  const what = source === 'handle' ? '句柄原文未变' : '磁盘内容未变';
  return `[tf-stream:receipt] unchanged sha=${sha}（内容与 expect_sha 一致：${what}，正文不重灌；${tail}）`;
}

/** tf-verify 结果行（只回一行匹配/失配结果，不回正文）。 */
export function renderVerifyLine(path        , sha        , match         )         {
  if (match) {
    return `[tf-stream:verify path=${path}] match sha=${sha}（磁盘内容与声明哈希一致，无需重读）`;
  }
  return `[tf-stream:verify path=${path}] mismatch sha=${sha}（磁盘内容与声明哈希不一致：文件已变化，如需新内容请 tf-read）`;
}

/** 内容状态块上限（行数；按最近优先截断）。 */
export const CONTENT_STATE_MAX_LINES = 64;

                                    
               
                              
              
                                                
                  
 

/**
 * 压缩边界重放的「内容状态块」（durable 前缀的一部分）：每路径一行
 * `path=... sha=... handle=...`。无条目返回 null（不产生块——前缀逐字节不变）。
 */
export function renderContentStateBlock(entries                              )                {
  const lines           = [];
  for (const e of entries.slice(0, CONTENT_STATE_MAX_LINES)) {
    if (e.path === '' || e.sha === null || e.sha === '') continue;
    lines.push(`path=${e.path} sha=${e.sha}${e.handle !== undefined && e.handle !== '' ? ` handle=${e.handle}` : ''}`);
  }
  if (lines.length === 0) return null;
  return [
    `[tf-stream:content-state] 会话内已见文件的内容状态（压缩边界重放；哈希 = sha256 前 16 位）`,
    ...lines,
    `（重读确认类操作可先用 tf-verify path="..." sha="..." 校验，一致即免重读）`,
  ].join('\n');
}

function fmt(value         )         {
  if (value === null) return 'null';
  if (typeof value === 'string') return `"${value}"`;
  return String(value);
}
