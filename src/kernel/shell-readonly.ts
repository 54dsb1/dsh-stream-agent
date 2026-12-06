// kernel/shell-readonly.ts —— P8-r3（S2-3）：shell 命令的"只读"判定（纯函数）
//
// ## 问题
//
// run 谓词缓存（`#runPredicateCache`）的键含 `#barrierSuccessSeq`——任一条 tf-bash 成功就
// 推进，于是 `ls` / `git status` 这类**只读**命令也会把缓存作废，收束期白跑一次全量测试
// （默认 60s 超时）。反过来，漏判（把写命令当只读）会让「通过」结论被复用 → 交付门失效。
//
// ## 纪律：误判方向只能偏保守
//
// 本模块**只**把"确定不改工作区"的命令判为只读；拿不准一律 false（= 推进序号 → 重跑谓词）。
// 代价是多跑一次测试，绝不会伪造"通过"。因此：
//  - 含任何 shell 元字符（管道/重定向/串联/命令替换/后台）→ 非只读（组合可能写盘）；
//  - 首词不在白名单 → 非只读（任意程序/解释器都可能写文件）；
//  - 白名单内也按子命令收窄（`git status` 只读，`git checkout` 不是）；
//  - `find -delete/-exec`、`sed -i`、`sort -o`、`tee` 等"看起来只读、实际写盘"的选项单独拒绝。
//
// 内核纪律：零 IO、零框架依赖、无副作用。

/** 第一词白名单（basename，小写）。都不带写盘副作用的原生查询命令。 */
const READONLY_COMMANDS: ReadonlySet<string> = new Set([
  'ls', 'dir', 'pwd', 'echo', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'tree', 'du', 'df',
  'which', 'where', 'whoami', 'hostname', 'date', 'type', 'md5sum', 'sha1sum', 'sha256sum',
  'cut', 'uniq', 'tr', 'diff', 'cmp', 'grep', 'rg', 'true', 'printenv', 'get-childitem',
  'get-content', 'test-path', 'measure-object', 'select-object', 'format-table', 'resolve-path',
]);

/** git 只读子命令（第二词）。`git branch` / `git tag` 不带参数列出是只读，但带 -d 会删分支 → 例外处理。 */
const GIT_READONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'describe', 'blame', 'shortlog',
  'ls-tree', 'cat-file', 'whatchanged', 'grep', 'rev-list',
]);

/** 会在"只读命令"名下写盘的选项（命中任一 → 非只读）。`-i` 覆盖 sed -i / 原地改写。 */
const MUTATING_OPTION_RE = /(^|\s)(?:-delete|-exec|-execdir|-ok|-okdir|--output\b)|(^|\s)-i(?:\s|$)|--in-place/;

/** `find` 的写文件动作（-fprint/-fls/-fprintf 与 -delete/-exec 同属写盘）。 */
const FIND_MUTATING_RE = /(^|\s)(?:-fprint0?|-fls|-fprintf|-delete|-exec(?:dir)?|-ok(?:dir)?)(?:\s|$)/;
/** `tree -o file` / `-oFILE`（getopt 连写）/ `tree --output file` 写文件（tree 默认只打印目录树）。 */
const TREE_MUTATING_RE = /(^|\s)(?:-o\S*|--output(?:=|\s|$))/;

/** 命令替换/串联/重定向/后台：任何一条都足够写盘，一律非只读。 */
const SHELL_METACHAR_RE = /[|&;<>`]|\$\(|\$\{|\n/;

function basenameLower(token: string): string {
  const normalized = token.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return base.toLowerCase();
}

/**
 * 判定一条 shell 命令是否**确定只读**（不改工作区）。
 * false 是安全方向：调用方据此推进缓存序号（重跑谓词）。
 */
export function isReadonlyShellCommand(command: string): boolean {
  const text = command.trim();
  if (text === '') return false;
  if (SHELL_METACHAR_RE.test(text)) return false;
  const tokens = text.split(/\s+/).filter((t) => t !== '');
  if (tokens.length === 0) return false;
  const head = basenameLower(tokens[0]!);
  // `sudo` / `env` / `time` 之类前缀会改语义 → 直接非只读（不做前缀剥离）。
  if (!READONLY_COMMANDS.has(head) && head !== 'git' && head !== 'find' && head !== 'sort') {
    return false;
  }
  if (MUTATING_OPTION_RE.test(text)) return false;
  // 0.6.1 审计 P3：这些选项会在"只读命令"名下执行外部程序/写缓存：
  // rg --pre/--pre-glob、sort --compress-program、file -C（写 .mgc）。一律非只读。
  if (/(^|\s)--pre(?:=|\s|$)/.test(text)) return false;
  if (head === 'sort' && /--compress-program/.test(text)) return false;
  if (head === 'file' && /(^|\s)-C(?:\s|$)/.test(text)) return false;
  // `-fprint` / `-fls` / `-fprintf` 与 `tree -o` 都写文件，但不在通用选项表里
  // （通用表里的 `--output` 不覆盖短选项）。
  if (head === 'find' && FIND_MUTATING_RE.test(text)) return false;
  if (head === 'tree' && TREE_MUTATING_RE.test(text)) return false;
  // `sort -o file` 写盘（`-o` 不在通用选项表里，避免误伤 `grep -o`）。
  if (head === 'sort' && /(^|\s)-o/.test(text)) return false;
  if (head === 'git') {
    const sub = (tokens[1] ?? '').toLowerCase();
    if (!GIT_READONLY_SUBCOMMANDS.has(sub)) return false;
    // `git diff --output=...` 已被 MUTATING_OPTION_RE 拦下；`git log -n 5` 无需特判。
    return true;
  }
  return true;
}
