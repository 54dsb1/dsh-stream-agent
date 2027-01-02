// kernel/security.ts —— 默认密钥保护（0.6.0 正式版，对齐 thinkflow security.py 的插件侧子功能）
//
// 覆盖核验（2026-11-25 独立审计）确认的两个缺口之一：
//   · 默认密钥文件拒读（[TF]/security.py:15-31 DEFAULT_SECRET_PATTERNS + :193-199 读拒绝）；
//   · 模型可见输出脱敏（[TF]/security.py:33-35 SENSITIVE_ASSIGNMENT_RE + :223-225 redact_text；
//     [TF]/output_capture.py:19-41 落盘/回显前脱敏）。
// 宿主沙箱只做路径根约束（dsh-fs-sandbox），dsh-client-ui-secret-mask 自述 "Pure UI"——
// 两者都不覆盖"进模型请求的内容"，因此本子功能落在插件观测管线（entry 接线，内核纯函数）。
//
// 内核纪律：零 IO、零框架依赖。路径判定只看 basename（与 TF 一致）；
// 沙箱根约束 / 危险命令审批 / 进程持有仍属宿主职责（porting-matrix §5）。

/** 与 [TF]/security.py:15-31 逐项一致的默认密钥文件名模式（fnmatch 语义）。
 *  0.6.2（110 题归因 P1，ISSUE-5）：`config.json` 移出默认列表——它不是天然密钥文件，
 *  长链路题把它当**必需输入**（tf-read config.json 被拒后模型只能绕道 tf-bash 读，白烧步数）。
 *  真正的凭据文件仍由 `.env*` / `config.local.json` / `credentials.json` / `secrets.*` 与
 *  内容级脱敏（SENSITIVE_ASSIGNMENT_RE）覆盖；确需读取其它敏感路径可显式 allowSensitivePaths。 */
export const DEFAULT_SECRET_PATTERNS: readonly string[] = [
  '.env',
  '.env.*',
  'config.local.json',
  'config.*.local.json',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'id_rsa',
  'id_ed25519',
  '.npmrc',
  '.pypirc',
  'credentials.json',
  'secrets.*',
];

/** fnmatch 风格（* ? [...]）→ 正则；只用于 basename，不跨路径分隔符。 */
function globToRegExp(pattern: string): RegExp {
  let out = '';
  for (const ch of pattern) {
    if (ch === '*') out += '[^/\\\\]*';
    else if (ch === '?') out += '[^/\\\\]';
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 'i');
}

const SECRET_REGEXPS = DEFAULT_SECRET_PATTERNS.map(globToRegExp);

/** 路径 basename 是否命中默认密钥模式（大小写不敏感，与 fnmatch 在 Windows 的行为一致）。 */
export function isSecretPath(path: string): boolean {
  const normalized = path.replace(/\\/g, '/');
  let base = normalized.slice(normalized.lastIndexOf('/') + 1);
  if (base === '') return false;
  // 0.6.1 审计 P2（Windows）：NTFS 备用数据流（`.env::$DATA`）与尾随点/空格会绕过
  // basename 精确匹配，而 readFileSync 仍能读到默认流。匹配前先归一。
  if (process.platform === 'win32') {
    const colon = base.indexOf(':');
    if (colon >= 0) base = base.slice(0, colon);
    base = base.replace(/[. ]+$/, '');
    if (base === '') return false;
  }
  return SECRET_REGEXPS.some((re) => re.test(base));
}

/**
 * tf-call 旁路封堵（0.6.0 收口，核验 P1-1）：通用调用体的 JSON 参数里，
 * 任何"路径形态"的键值命中密钥模式即返回该值（read/grep/glob 等宿主工具都能被这样指向 .env）。
 * 只检查常见路径键（值须像路径且非空）；解析失败（非 JSON）返回 null——不猜测，交给宿主沙箱。
 */
export const PATH_ARG_KEYS = ['path', 'file', 'file_path', 'filepath', 'filename', 'target', 'target_path'] as const;

export function secretPathInArgs(bodyJson: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyJson);
  } catch {
    return null;
  }
  return secretPathInObject(parsed);
}

/** Shared by a raw tf-call body and already decoded batch arguments. */
export function secretPathInObject(parsed: unknown): string | null {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  for (const key of PATH_ARG_KEYS) {
    const value = obj[key];
    if (typeof value === 'string' && value !== '' && isSecretPath(value)) return value;
  }
  return null;
}

/** 拒读文案（结构化失败注入；fail-closed 但给出明确出路，不是"让用户去操作"的死路）。 */
export function secretReadRefusalDetail(path: string): string {
  return `[secret] 拒绝读取疑似密钥文件: ${path}（默认密钥保护，对齐 thinkflow security.py）。`
    + '如确需读取，请在装配 config 显式设置 allowSensitivePaths: true；否则请改用不含密钥的副本或脱敏后的内容。';
}

/**
 * 敏感赋值正则（基线对齐 [TF]/security.py:33-35，0.6.0 正式版两处加固）：
 * ① 键名允许尾随复合词（AWS_SECRET_ACCESS_KEY / SECRET_ACCESS_KEY 等，上游原式漏命中）；
 * ② 引号内的值允许空格/逗号（password="my secret pass"，上游原式整条漏匹配）。
 * 键名/引号形状保留，值 → [REDACTED]。
 */
const SENSITIVE_ASSIGNMENT_RE =
  /(["']?(?:api[_-]?key|token|secret|password|passwd|private[_-]?key|access[_-]?token|refresh[_-]?token|bearer[_-]?token)[A-Za-z0-9_]*["']?\s*[:=]\s*)(?:(["'])([^"']+)\2|([^"'\s,}]+))/gi;

// A tokenizer's local collection can look like a compound credential key.
// Exempt only a complete, bounded tokenization expression, never a literal,
// a URL, a singular token, an environment key or a field of another object.
// DSH read may put a line number before the declaration.
const collectionAssignment = /^(?:tokens|tokenList|token_list|tokenized)[ \t]*=[ \t]*$/;
const splitCall = /^(?:[a-zA-Z_$][\w$]{0,48}\.){1,5}(?:(?:read|readline|strip|trim|decode)\(\)\.){0,3}(?:split|rsplit|includes|indexOf|find)\((?:"[ \t,;:|]{1,4}"|'[ \t,;:|]{1,4}'|\/\\s\+?\/)?\)$/;
const whitespaceTest = /^\/\\s\+?\/\.test\([a-zA-Z_$][\w$]{0,48}\)$/;

function isCollectionExpression(input: string, offset: number, prefix: string) {
  if (!collectionAssignment.test(prefix)) return false;
  const before = input.slice(Math.max(0, offset - 100), offset);
  if (!/(?:^|\n)(?:\d+: )?[ \t]*(?:(?:let|const|var)[ \t]+)?$/.test(before)) return false;
  const start = offset + prefix.length;
  const line = input.slice(start, start + 257).split('\n',1)[0]!;
  if (line.length > 256) return false;
  // cat -A can append a visible end-of-line marker.
  const expr = line.trimEnd().replace(/(?:\^M)?\$/,'').trimEnd().replace(/;$/,'').trimEnd();
  return whitespaceTest.test(expr) || splitCall.test(expr.replace(/[ \t]*(?:[!=]==?|[<>]=?)[ \t]*-?\d{1,3}$/,''));
}

/** 模型可见文本脱敏（观测登记前调用；幂等：[REDACTED] 不再二次命中值形态）。 */
export function redactSecrets(text: string): string {
  if (text === '') return text;
  return text
    // 0.6.1 审计 P3：URL userinfo（postgres://user:pw@host）与 Authorization 头
    // 没有 "key=value" 形态，通用赋值正则覆盖不到。
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(/\b(authorization\s*[:=]\s*)(?:Bearer|Basic|Token)?\s*[^\s,;]+/gi, '$1[REDACTED]')
    .replace(SENSITIVE_ASSIGNMENT_RE, (match, prefix: string, quote: string | undefined, quoted: string | undefined,
      _plain: string | undefined, offset: number, input: string) => {
      if (!quote && isCollectionExpression(input, offset, prefix)) return match;
      if (quote !== undefined && quoted !== undefined) return `${prefix}${quote}[REDACTED]${quote}`;
      return `${prefix}[REDACTED]`;
    });
}

/** 文本是否含可脱敏内容（快照可用性判定用，对齐 [TF]/changes.py:153 sensitive_content）。 */
export function hasSensitiveContent(text: string): boolean {
  SENSITIVE_ASSIGNMENT_RE.lastIndex = 0;
  const found = SENSITIVE_ASSIGNMENT_RE.test(text);
  SENSITIVE_ASSIGNMENT_RE.lastIndex = 0;
  return found;
}