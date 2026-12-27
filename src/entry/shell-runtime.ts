import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TfCommand } from '../kernel/parser.ts';
import type { StreamDriverConfig } from './stream-contracts.ts';
import type { ToolSurface } from './tool-surface.ts';
import { HOST_SHELL_TOOL } from './tool-mapping.ts';
import { detectShellDialect, normalizeTaskPath, SHELL_DIALECT_ERROR_RE, shellDialectNudge } from './tool-results.ts';
import { capText } from './turn-feedback.ts';

type Choice = NonNullable<StreamDriverConfig['shellTool']>;
type Fault = (fault: string, detail: string, fields: Record<string, unknown>) => void;

function posixBash(surface?: ToolSurface): boolean {
  const desc = surface?.definitions.get('bash')?.description ?? '';
  return !/powershell|pwsh|Get-ChildItem|PS >/i.test(desc) && /\bgit\s+bash\b|\bposix\b|\bbash\b/i.test(desc);
}

/** Shell dispatch, quoting and the visible hint must use the same resolved route. */
export class ShellRuntime {
  readonly #fault: Fault;
  readonly #shadowed = new Set<string>();
  #dialect: ReturnType<typeof detectShellDialect> = null;
  #dialectGuided = false;
  #pythonHinted = false;
  #quotingHinted = false;
  nudge: string | null = null;

  constructor(fault: Fault) { this.#fault = fault; }

  beginTask(): void {
    this.#shadowed.clear();
    this.nudge = null;
  }

  beginTurn(): void {
    this.#dialectGuided = this.#pythonHinted = this.#quotingHinted = false;
  }

  target(choice: Choice, surface?: ToolSurface, fallback: string = HOST_SHELL_TOOL): string {
    if (choice === 'custom') return fallback;
    const names = surface?.names ?? [];
    if (!names.length) return choice === 'auto' || choice === 'cmd' ? fallback : choice;
    let preferred: readonly string[];
    if (choice === 'streambash') preferred = ['streambash', 'pwsh', 'bash'];
    else if (choice === 'bash') preferred = ['bash', 'streambash', 'pwsh'];
    else if (choice === 'pwsh' || choice === 'cmd') preferred = ['pwsh', 'streambash', 'bash'];
    else preferred = this.#dialect === 'posix' || posixBash(surface)
      ? ['streambash', 'bash', 'pwsh'] : ['streambash', 'pwsh', 'bash'];
    return preferred.find(name => names.includes(name)) ?? fallback;
  }

  feedback(cmd: TfCommand, routedAs: string, text: string, failed: boolean): string {
    // Successful stdout may contain a build log, examples or the contents of
    // this very module. It cannot establish a parser failure.
    // Older Windows host tools report command-not-found only in a final
    // status line, even when their isError flag is false.
    const legacyMissing = process.platform === 'win32' && /(?:^|\n)\[exit code:\s*9009\]\s*$/i.test(text);
    if (!failed && !legacyMissing) return text;
    const detected = failed ? detectShellDialect(text) : null;
    if (detected !== null) this.#dialect = detected;
    if (failed && !this.#dialectGuided && detected !== 'posix' && SHELL_DIALECT_ERROR_RE.test(text)) {
      this.#dialectGuided = true;
      const dialect = detected ?? this.#dialect ?? (process.platform === 'win32' ? 'pwsh' : null);
      this.nudge = shellDialectNudge(dialect);
      this.#fault('shell-dialect-guidance', `${dialect ?? routedAs} 解析错误`,
        { dialect, routedAs, raw: capText(text, 200) });
    }
    const command = cmd.attrs['cmd'] ?? '';
    if (process.platform === 'win32' && !this.#pythonHinted
        && /(^|[\s;&|(])python3(?=\s|$)/.test(command)
        && /(exit code:\s*9009|command not found|not recognized as an internal or external command)/i.test(text)) {
      this.#pythonHinted = true;
      this.#fault('shell-python3-alias', 'Windows 上 python3 未找到', { raw: capText(command, 200) });
      return text + '\n（本机没有 python3：请改用 `python …`；.py 脚本用 `python file.py`。）';
    }
    if (failed && !this.#quotingHinted && /\bpython[0-9.]*\s+-c\s+(?:&quot;|\\?["'])/i.test(command)
        && /(unexpected ['`]?\(|syntax error|unexpected token|unexpected EOF|unterminated)/i.test(text)) {
      this.#quotingHinted = true;
      this.#fault('shell-quoting-guidance', 'python -c 引号解析失败，提示单行或脚本写法', { cmdId: cmd.id });
      return text + '\n单行用 python -c \'print("ok")\'。多行代码可放在 .tf-tmp/task_probe.py 这类非标准库名的脚本中。';
    }
    return text;
  }

  noteScript(path: string): string | null {
    const rel = normalizeTaskPath(path).replace(/^\.\//, '');
    if (!/\.py$/i.test(rel)) return null;
    if (!rel.split('/').some((seg) => seg === '.tf-tmp')) return null;
    const base = rel.slice(rel.lastIndexOf('/') + 1);
    const stem = base.slice(0, -3).toLowerCase();
    if (!PY_STDLIB_SHADOW_MODULES.has(stem)) return null;
    if (this.#shadowed.has(rel)) return null;
    this.#shadowed.add(rel);
    const line = `（命名警告：${rel} 与 Python 标准库模块 ${stem} 同名。同目录其他脚本也可能受影响。若需改名可用 task_${stem}.py，复制后保留原文件仍可能遮蔽导入。）`;
    this.#fault('script-name-stdlib-shadow', rel + ' 遮蔽标准库 ' + stem, { path: rel, module: stem });
    return line;
  }

  /** Match only a known scratch-file write and actual import diagnostics.
   * Do not assume the previous file is still present or rename it here. */
  shadowDiagnostic(output: string): string {
    if (!this.#shadowed.size) return '';
    const tail = output.slice(-16384).replaceAll('\\', '/');
    if (!/Traceback \(most recent call last\):/.test(tail)) return '';
    for (const path of this.#shadowed) {
      const stem = path.slice(path.lastIndexOf('/') + 1, -3).toLowerCase();
      const named = tail.includes(`'${stem}' is not a package`);
      const circular = /circular import|partially initialized module/.test(tail)
        && tail.includes(path + '"');
      if (named || circular) {
        return `本轮曾在 .tf-tmp 下写入 ${stem}.py。若仍在导入路径中，它可能遮蔽标准库 ${stem}，也会影响同目录其他脚本。\n`;
      }
    }
    return '';
  }
}

const PY_STDLIB_SHADOW_MODULES: ReadonlySet<string> = new Set([
  'abc', 'argparse', 'array', 'ast', 'asyncio', 'base64', 'bisect', 'calendar', 'collections',
  'concurrent', 'contextlib', 'copy', 'csv', 'ctypes', 'datetime', 'decimal', 'difflib', 'dis',
  'email', 'enum', 'fnmatch', 'fractions', 'functools', 'gc', 'glob', 'gzip', 'hashlib', 'heapq',
  'hmac', 'html', 'http', 'importlib', 'inspect', 'io', 'itertools', 'json', 'linecache', 'locale',
  'logging', 'lzma', 'math', 'multiprocessing', 'numbers', 'operator', 'os', 'pathlib', 'pickle',
  'platform', 'pprint', 'queue', 'random', 're', 'secrets', 'select', 'selectors', 'shutil',
  'signal', 'socket', 'sqlite3', 'ssl', 'stat', 'statistics', 'string', 'struct', 'subprocess',
  'sys', 'tempfile', 'test', 'textwrap', 'threading', 'time', 'timeit', 'tokenize', 'traceback',
  'types', 'typing', 'unittest', 'urllib', 'uuid', 'warnings', 'weakref', 'xml', 'xmlrpc',
  'zipfile', 'zlib',
]);

/** Only an isolated, quoted python -c invocation can be materialized.
 * A second outer quote may begin another command or argument. */
export function materializePython(command: string, root: string): { command: string; file: string; chars: number } | null {
  const match = /^\s*(?:python|py)(?:\.exe)?\s+-c\s+(['"])([\s\S]+)\1\s*$/.exec(command);
  if (!match || match[2]!.includes(match[1]!)) return null;
  let code = match[2]!;
  if (match[1] === '"' && /[$`]/.test(code)) return null;
  code = code.replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  if (!code.trim()) return null;

  const dir = join(root, '.tf-py');
  const file = join(dir, `inline-${randomUUID()}.py`);
  const rootPath = root.replaceAll('\\', '/');
  const preamble = `import sys as _tf_sys; _tf_sys.path.insert(0, ${JSON.stringify(rootPath)})`;
  const lines = code.split('\n');
  let at = 0;
  while (at < lines.length && /^\s*(?:#.*)?$/.test(lines[at]!)) at++;
  while (at < lines.length && /^\s*from\s+__future__\s+import\s+/.test(lines[at]!)) at++;
  lines.splice(at, 0, preamble);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, lines.join('\n'), { encoding: 'utf8', flag: 'wx' });
  return { command: `python "${file}"`, file, chars: code.length };
}
