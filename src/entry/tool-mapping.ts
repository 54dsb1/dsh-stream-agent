// Translate parsed commands to host tool names and arguments.
import { splitEditBody, type TfCommand } from '../kernel/parser.ts';

// ---------------------------------------------------------------------------
// 驱动器配置与端口
// ---------------------------------------------------------------------------

/**
 * 宿主的 shell 工具名。DSH 宿主用 `tool-pwsh` / `tool-bash` 两个原生工具，preset 内按平台
 * 二选一（见 docs/disabled-lines-audit.md「平台二选一」行）——写死任何一个，都会在另一平台
 * 落到 "unknown tool"（v0.1.0 写死 `bash` 的真连故障即此）。
 *
 * 单一来源：映射与测试都从这里取值，避免字面量在四处各写一遍而漂移（0.5.1 曾因测试侧仍写死
 * Windows 名，导致 Ubuntu CI 红）。
 */
export const HOST_SHELL_TOOL: 'pwsh' | 'bash' = process.platform === 'win32' ? 'pwsh' : 'bash';

/** tf-* 命令 → 原生工具的映射（信息型 read/bash 走原生阻塞通道，写类走单流通道） */
export interface ToolMapping {
  /** 返回原生工具名与参数；返回 null = 该命令由驱动器内部处理（tf-peek / tf-final） */
  toToolCall(cmd: TfCommand): { name: string; arguments: Record<string, unknown> } | null;
}

export const DEFAULT_TOOL_MAPPING: ToolMapping = {
  toToolCall(cmd) {
    // 原生工具 schema：write(file_path, content)、read(file_path, ...)（dsh-tool-fs/lib/index.js:249-560）、
    // edit(file_path, old_string, new_string, replace_all?)（dsh-tool-fs/lib/index.js，0.3.0 F1 映射）、
    // apply_patch(input)（同上，*** End of File 锚实现 EOF 追加）、
    // grep(pattern, path?, include?) / glob(pattern, path?)（dsh-tool-fs-search/lib/index.js，F2 映射）、
    // bash(command)（dsh-tool-bash/lib/index.js:493）。参数名以真连实测为准（results 文档记录）。
    switch (cmd.name) {
      case 'tf-write':
        return { name: 'write', arguments: { file_path: cmd.attrs['path'] ?? '', content: cmd.body ?? '' } };
      case 'tf-read': {
        // 行范围透传（上游 read-ranges 语义）：1 基 offset 与行数 limit，宿主 read 原生支持
        const offset = cmd.attrs['offset'];
        const limit = cmd.attrs['limit'];
        const args: Record<string, unknown> = { file_path: cmd.attrs['path'] ?? '' };
        if (offset !== undefined && /^\d+$/.test(offset)) args['offset'] = Number(offset);
        if (limit !== undefined && /^\d+$/.test(limit)) args['limit'] = Number(limit);
        return { name: 'read', arguments: args };
      }
      case 'tf-edit': {
        // F1：精确替换映射宿主 edit（old → new；replace_all=false 时宿主要求恰好出现一次）。
        // body 支持两种形态：三行标记（`<<<<<<< OLD` / `=======` / `>>>>>>> NEW`）与
        // 上游 thinkflow 的 `<old>…</old><new>…</new>`（0.5.2 兼容，审计 C-8）。
        // 解析失败回结构化失败，绝不静默改成全文重写。
        const split = splitEditBody(cmd.body ?? '');
        if (split === null) return null;
        const args: Record<string, unknown> = {
          file_path: cmd.attrs['path'] ?? '',
          old_string: split.old,
          new_string: split.new,
        };
        // match="file"（上游语义）：OLD 必须与整个文件一致——宿主 edit 的 old_string
        // 就是"整个文件字面量"时该语义自然成立，这里只需不再把它当未知属性丢掉。
        if (cmd.attrs['replace_all'] === 'true') args['replace_all'] = true;
        return { name: 'edit', arguments: args };
      }
      case 'tf-append': {
        // F1：只追加，不修改既有内容。
        // - anchor 属性给定时：映射宿主 edit，在唯一锚点字面量之后插入（锚点行末补一个换行；
        //   换行规则确定：new_string = anchor + '\n' + body）。
        // - 无 anchor / anchor="eof"：驱动程序内部用 fs.appendFileSync 追加（0.6.2 修复：
        //   v0.6.1 映射宿主 apply_patch，但真实宿主不提供该工具，a1/a2 全部 unknown tool）。
        //   返回 null 表示"由驱动器内部处理"（与 tf-peek/tf-final 同一约定）。
        const body = cmd.body ?? '';
        if (body === '') return null;
        const anchor = cmd.attrs['anchor'];
        if (anchor !== undefined && anchor !== '' && !/^eof$/i.test(anchor)) {
          return {
            name: 'edit',
            arguments: { file_path: cmd.attrs['path'] ?? '', old_string: anchor, new_string: `${anchor}\n${body}` },
          };
        }
        return null;
      }
      case 'tf-grep': {
        // F2：搜索只回匹配行（宿主 grep 自带行号与按文件分组），不回全文；
        // 权限与工作区边界由宿主决定（不自建遍历）。
        const args: Record<string, unknown> = { pattern: cmd.attrs['pattern'] ?? '' };
        if (cmd.attrs['path'] !== undefined && cmd.attrs['path'] !== '') args['path'] = cmd.attrs['path'];
        if (cmd.attrs['include'] !== undefined && cmd.attrs['include'] !== '') args['include'] = cmd.attrs['include'];
        return { name: 'grep', arguments: args };
      }
      case 'tf-glob': {
        const args: Record<string, unknown> = { pattern: cmd.attrs['pattern'] ?? '' };
        if (cmd.attrs['path'] !== undefined && cmd.attrs['path'] !== '') args['path'] = cmd.attrs['path'];
        return { name: 'glob', arguments: args };
      }
      case 'tf-bash':
        // shell 工具名由宿主平台决定（Windows = tool-pwsh，POSIX = tool-bash），取单一来源
        // HOST_SHELL_TOOL；两个工具的入参同形：command + description 双必填。
        // 0.6.2：workdir/timeout/sandbox_permissions+justification 按属性透传（宿主不支持
        // 该参数时由调用方按 surface 能力省略）。
        return {
          name: HOST_SHELL_TOOL,
          arguments: {
            command: cmd.attrs['cmd'] ?? '',
            description: `tf-bash: ${(cmd.attrs['cmd'] ?? '').slice(0, 80)}`,
            ...(cmd.attrs['workdir'] === undefined ? {} : { workdir: cmd.attrs['workdir'] }),
            ...(cmd.attrs['timeout'] !== undefined && /^\d+$/.test(cmd.attrs['timeout'])
              ? { timeoutMs: Number(cmd.attrs['timeout']) }
              : {}),
            ...(cmd.attrs['sandbox_permissions'] === undefined
              ? {}
              : {
                  sandbox_permissions: cmd.attrs['sandbox_permissions'],
                  justification: cmd.attrs['justification'] ?? '用户显式要求放宽该命令的沙箱限制',
                }),
          },
        };
      case 'tf-skill': {
        // v0.4.0（§6.4 高频例外）：技能装载专用语法 → 宿主 skill（{name} 单必填）。
        return { name: 'skill', arguments: { name: cmd.attrs['name'] ?? '' } };
      }
      case 'tf-ask': {
        // v0.4.0（§6.4）：阻塞式提问专用语法 → 宿主 ask_user_question。
        // {questions:[{id,question,header?,options?:[{label}]}]}；选项逗号分隔取标签
        // （带描述的复杂选项走 tf-call body JSON）。options="A,B" → [{label:'A'},{label:'B'}]。
        const options = (cmd.attrs['options'] ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s !== '')
          .map((label) => ({ label }));
        const question: Record<string, unknown> = {
          id: cmd.id,
          question: cmd.attrs['q'] ?? '',
        };
        if (cmd.attrs['header'] !== undefined && cmd.attrs['header'] !== '') question['header'] = cmd.attrs['header'];
        if (options.length > 0) question['options'] = options;
        return { name: 'ask_user_question', arguments: { questions: [question] } };
      }
      default:
        return null; // tf-peek / tf-final / tf-code 由驱动器内部处理（tf-code 走 executeCode 端口）
    }
  },
};

/** v0.6.3（R54-A2）：原生写文件的工具名（宿主 write / create_file 等）——其参数正文同样回史。 */
export const NATIVE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'write', 'write_file', 'writefile', 'create_file', 'createfile', 'fs_write',
]);

/** 0.6.2（第十二轮）：任务原文里"文本文件以换行符结尾"约束的保守识别（只认明确写出的
 *  结尾换行要求："以换行符结尾"/"行尾换行"/trailing newline/end with a newline）。
 *  "以换行分隔""每行…"等无关表述不误伤。 */
// Some generated XML contains JSON-escaped delimiters. Only unwrap the single
// argv of a recognizable Python invocation, never an arbitrary shell string.
export function repairPythonArg(command: string): string | null {
  const match = /^([ \t]*(?:(?:ls(?: -[al]+)?|cd [\w./-]+)[ \t]*&&[ \t]*)?(?:python(?:3(?:\.\d+)?)?|py)(?:\.exe)?[ \t]+-c[ \t]+)\\"([^"\\$\x60\0]+)\\"[ \t]*$/i.exec(command);
  if (!match || !/^\s*(?:import\s+|from\s+\w|print\s*\()/.test(match[2]!) ||
      /&&|\|\||<\/?tf-|[<>]\s*[/\\]/.test(match[2]!)) return null;
  return match[1] + '"' + match[2] + '"';
}

// Require an explicit, global line ending instruction. Quoted examples, scoped
// rules, conflicting instructions and exact-output tasks keep the original bytes.

/** 0.6.2：驱动器内部操作的伪工具名（不广告、不派发；仅用于走同一条观测/记账路径）。 */
export const LOCAL_TOOL_NAME = '__stream_agent_local';

/** 0.6.2：宿主常见文件 API 名 → 本插件原语（unknown-tool 时给可执行出路）。 */
export const TOOL_NAME_ALIASES: Readonly<Record<string, string>> = {
  delete_file: 'tf-rm path="..."',
  remove_file: 'tf-rm path="..."',
  rename_file: 'tf-mv from="..." to="..."',
  move_file: 'tf-mv from="..." to="..."',
  create_directory: 'tf-mkdir path="..."',
  make_dir: 'tf-mkdir path="..."',
  mkdir: 'tf-mkdir path="..."',
  stat_file: 'tf-stat path="..."',
  file_stat: 'tf-stat path="..."',
};

/** 0.6.2：沙箱初始化（ACL/workspace grant）失败——命令根本没跑，不是命令本身的失败。 */
export const SANDBOX_BOOTSTRAP_FAILURE_RE = /sandbox runner itself failed|workspace grant failed|grantWrite|SetNamedSecurityInfoW|windows-acl/i;

/** 0.6.2：错误详情上限（诊断信息不再截到 217 字符；仍给上下文一个硬顶）。 */
export const MAX_ERROR_DETAIL_CHARS = 4000;
