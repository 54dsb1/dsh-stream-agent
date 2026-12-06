// entry/ptc-bridge.ts —— PTC 桥接（tf-code 执行通道；0.2.0 引入，0.5.2 PTC 全契约对齐）
//
// 把宿主 PTC runtime（@deepseek-ai/dsh-ptc-runtime，ctx.ptcRuntime 服务缝）
// 收编为单流协议的一个执行通道：模型在流里写 <tf-code> 程序（默认是可擦除 TS 的 async
// 函数体；实际形态由 runtime.programFormat 决定，见 §descriptor），驱动器闭合即派发到
// runtime 沙箱执行，返回值/日志句柄化进 obs 账本——中间结果不进上下文。
//
// 宿主依赖全部 duck-type（红线：零 @deepseek-ai 静态 import），形状以宿主 .d.ts 为锚：
//   dsh-ptc-runtime/lib/types/types.d.ts（PtcRunRequest / PtcRunResult / PtcRunFailure）
//   dsh-ptc-runtime/lib/types/index.d.ts（PtcRuntime 描述符与 release）
//   dsh-tool-executor-ptc/lib/index.js（宿主 run_code 的参考实现）
//
// 0.5.2 对齐要点（逐条对应宿主契约）：
//   ① `PtcRunSandbox.denied` 是 **boolean**（不是数组）——0.5.1 及以前按数组解析，导致沙箱
//      拒绝事实恒丢失；现在布尔/数组两种形状都收，布尔为权威。
//   ② 子调用 id 必须 `<parentCallId>:ptc:<n>`（n = 提交顺序），0.5.1 用工具名作 id，
//      同一程序内两次同名调用会撞 id（UI/回放无法配对）。
//   ③ `errorClass` 恒在（`ToolCallError` / `toolName`）——宿主 SDK 明文承诺
//      `catch (e) { e.toolName }`，0.5.1 只在带 state/sandbox 时才给。
//   ④ 收束纪律：run 落定后 `abort` 自铸 controller 并**排空在飞绑定**；排队中的绑定不再派发
//      （宿主语义："每次 start 恰好一次 settle"）。
//   ⑤ 通道（lane）语义：变更类/未知工具走 exclusive（独占、形成顺序屏障），只读白名单走
//      parallel；默认并发跟宿主 `maxParallelSubCalls`（10），用户可用 limits 覆盖。
//   ⑥ 配额不再预设：默认全部 0 = 不限制，交给宿主的 output-limit/timeout；墙钟缺省跟随
//      `runtime.timeout.maxMs`（宿主口径，不是插件口径）。
//   ⑦ 失败文案带沙箱事实（mode/denied/enforcement）——沙箱拒绝与代码错误分开，模型才知道
//      该改代码还是该改权限。
//
// 安全面：程序本身不做任何 IO——唯一的绑定命名空间 tools 走驱动器同一条 executeTools 通道，
// 宿主 guard/工作区策略/凭据全部生效。
//
// fail-open（红线 5）：runtime 形状不符 → 通道关闭并告警；命令级失败 → 结构化错误注入，
// 绝不静默。
//
// P8-r2（S1-2）：失败诊断（kind/message/沙箱事实）可能夹带程序日志里的密钥赋值——所有
// 进入 CodeOutcome.error 的文本统一过 redactSecrets（不变量 6；与 loop.ts 的失败面双保险）。

import { redactSecrets } from '../kernel/security.ts';

/**
 * PTC 宿主真实契约（经宿主源码核验）：
 *   - PtcRunRequest 字段只有 program / stateOwner / bindings / cwd / timeoutMs /
 *     sandboxPolicy / signal；**不含 programFormat / errorClass**。
 *   - programFormat 是 runtime 实例的只读 getter（由宿主执行形态决定），consumer 读取它来
 *     选择呈现形态；插件不能通过 resolve 改变执行形态。
 *   - errorClass 属于 bindings namespace（每个 namespace 一个），不是 resolve 顶层。
 *   - release(owner) 是 runtime 的 async 方法，返回 Promise<void>，需 await。
 */
export interface PtcRuntimeLike {
  resolve(request: {
    program: string;
    bindings?: ReadonlyArray<{
      global: string;
      functions: Record<string, (args: unknown) => Promise<unknown>>;
      errorClass?: { name: string; memberNameProperty: string };
    }>;
    timeoutMs?: number | null;
    signal?: AbortSignal;
    cwd?: string;
    stateOwner?: object;
    /** 已解析的宿主 SandboxExecutionPolicy（由注入端口提供；插件不自行构造）。 */
    sandboxPolicy?: unknown;
  }): unknown;
  run(spec: unknown): Promise<PtcRunResultLike>;
  /** 程序语言（宿主契约：小写标识符；已发布后端为 'typescript'）。信息性，不做门禁之外的推断。 */
  readonly language?: string;
  /** 执行基质描述符（worker-thread / process / container）——仅诊断。 */
  readonly isolation?: string;
  /** 源形态：'function-body' | 'repl' | 'script'（决定程序里能否顶层 return）。 */
  readonly programFormat?: string;
  readonly retainsState?: boolean;
  readonly sandboxMode?: string;
  /** 运行时提供的程序用法说明（宿主把它拼进 run_code 描述；桥通道同样要呈现给模型）。 */
  readonly executionInstructions?: string;
  readonly timeout?: { defaultMs: number; maxMs: number };
  /** 宿主 PTC 的 async 释放契约；无状态 provider 也有默认实现。 */
  release?(owner: object): Promise<void>;
}

/** 运行时可观察描述符（诊断 + 呈现形态；缺省字段不编造）。 */
export interface PtcRuntimeDescriptor {
  language?: string;
  isolation?: string;
  programFormat?: 'function-body' | 'repl' | 'script';
  retainsState?: boolean;
  sandboxMode?: string;
  executionInstructions?: string;
  timeout?: { defaultMs: number; maxMs: number };
}

/** 读取运行时描述符（防御式：形状漂移不抛错，缺省即缺省）。 */
export function describePtcRuntime(runtime: PtcRuntimeLike): PtcRuntimeDescriptor {
  const out: PtcRuntimeDescriptor = {};
  if (typeof runtime.language === 'string' && runtime.language !== '') out.language = runtime.language;
  if (typeof runtime.isolation === 'string' && runtime.isolation !== '') out.isolation = runtime.isolation;
  const format = runtime.programFormat;
  if (format === 'function-body' || format === 'repl' || format === 'script') out.programFormat = format;
  if (typeof runtime.retainsState === 'boolean') out.retainsState = runtime.retainsState;
  if (typeof runtime.sandboxMode === 'string' && runtime.sandboxMode !== '') out.sandboxMode = runtime.sandboxMode;
  if (typeof runtime.executionInstructions === 'string' && runtime.executionInstructions !== '') {
    out.executionInstructions = runtime.executionInstructions;
  }
  const timeout = runtime.timeout;
  if (timeout !== undefined && timeout !== null
    && typeof timeout.defaultMs === 'number' && typeof timeout.maxMs === 'number') {
    out.timeout = { defaultMs: timeout.defaultMs, maxMs: timeout.maxMs };
  }
  return out;
}

/**
 * b 通道 PTC 对齐点：只保留宿主 resolve 真实支持的字段。
 *  - stateOwner：对象身份保留态（resolve 顶层，宿主真实支持）；
 *  - sandboxPolicy：已解析的宿主策略对象（由注入端口提供，插件不构造字符串）；
 *  - errorClass：放进 bindings namespace（宿主真实位置），memberNameProperty 必填；
 *  - format（tf-code format 属性）：不作为 resolve 字段透传——宿主由 runtime.programFormat
 *    决定形态。插件只做本地校验与 ledger 记录，不伪装成已对齐。
 */
export interface PtcResolveExtensions {
  stateOwner?: object;
  sandboxPolicy?: unknown;
  errorClass?: { name: string; memberNameProperty: string };
}

/** 镜像 PtcRunResult：无损 JSON 值 / 逐通道日志 / 正交错误 kind / 沙箱事实。 */
export interface PtcRunResultLike {
  value?: unknown;
  /** 宿主契约是 `string[]`（必填）；防御式接受 string 以防形状漂移。 */
  logs?: unknown;
  error?: { kind: string; message?: string } | null;
  /** 宿主沙箱事实：mode / denied(boolean) / enforcement。 */
  sandbox?: { mode?: unknown; denied?: unknown; enforcement?: unknown } | null;
}

/** 宿主工具调用的最小成功结果形状（用于取 canonical value）。 */
interface BindingCallOutcome {
  isError: boolean;
  /** 模型可见文本（content 展平） */
  text: string;
  /** 工具 canonical value（存在时程序直接拿到结构化 JSON，对齐宿主 PtcJsonValue 契约） */
  value?: unknown;
  /** 结构化错误身份（宿主 ToolErrorInfo：name/code/reason） */
  errorInfo?: { name: string; code: string; reason?: string };
}

/** 沙箱记账事实（只记录宿主报告的事实，不做任何推导或包装）。 */
export interface SandboxFacts {
  /** 宿主文件策略模式（read-only / workspace-write / danger-full-access）。 */
  mode?: string;
  /** 宿主是否报告"有操作被拒"（PtcRunSandbox.denied 是布尔）。 */
  denied?: boolean;
  /** 执行面：full（完全强制）| partial（Windows 档：硬链接别名/读取不受限/AppContainer 边界）。 */
  enforcement?: 'full' | 'partial';
}

/** 把沙箱事实渲染成一行（失败文案与成功回执共用；对齐宿主 "File sandbox: …" 文案）。 */
export function sandboxLine(facts: SandboxFacts | undefined): string | undefined {
  if (facts === undefined) return undefined;
  const parts: string[] = [];
  if (facts.mode !== undefined) parts.push(facts.mode);
  if (facts.enforcement !== undefined) parts.push(`enforcement: ${facts.enforcement}`);
  if (facts.denied === true) parts.push('operation denied');
  if (parts.length === 0) return undefined;
  return `File sandbox: ${parts.join('; ')}.`;
}

/** 最小工具批形状（与 loop.ts 的 ToolBatchInputLike 结构兼容，避免模块环） */
interface ToolBatchInputMinimal {
  calls: readonly { type: 'tool-call'; id: string; name: string; arguments: string }[];
  signal: AbortSignal;
  maxParallelToolCalls?: number;
  agent?: unknown;
}

interface ToolBatchResultMinimal {
  results: readonly {
    callId: string;
    result: {
      content: unknown;
      isError: boolean;
      /** 宿主 ToolExecutionSuccess.value（canonical JSON；duck-type，缺省不推断） */
      value?: unknown;
      /** 宿主 ToolExecutionFailure.error.info（结构化错误身份） */
      error?: { message?: string; info?: { name?: string; code?: string; reason?: string } };
    };
  }[];
}

/** 子调用审计事件（payload 与宿主 tool/ptc-dispatch* 同词汇，便于宿主侧映射/复算）。 */
export interface PtcDispatchEvent {
  phase: 'start' | 'settle';
  /** 根工具调用 id（有则带上；宿主事件有同名字段） */
  rootCallId?: string;
  parentCallId: string;
  subCallId: string;
  name: string;
  /** start 与 settle 都带（与宿主一致：两次事件用同一份 JSON-normalized 参数） */
  arguments?: unknown;
  isError?: boolean;
  /** settle：模型可见内容块（宿主 tool/result 词汇；缺省 = 未采集） */
  content?: unknown;
  error?: { name: string; code: string; reason?: string };
}

/** tf-code 的执行器面（驱动器经 DriverPorts.executeCode 调用）。 */
export type CodeExecutor = (input: {
  callId: string;
  /** 宿主契约：根工具调用 id（缺省 = callId）；子调用审计事件带同一字段，便于宿主侧对账。 */
  rootCallId?: string;
  /** 程序源码（形态由 runtime.programFormat 决定；默认 async 函数体） */
  code: string;
  /** 毫秒；undefined = 宿主 provider 默认 */
  timeoutMs?: number;
  /** 回合取消 signal（K4：取消直通 resolve；绑定调用共用此 signal） */
  signal: AbortSignal;
  /** 会话工作区（与 tf-write/tf-read 同一解析语义；缺省 = 宿主默认目录） */
  cwd?: string;
  /** 透传给工具批（fs 工具的 session 解析依赖，见 loop.ts W1 教训） */
  agent?: unknown;
  /** b 通道 PTC 对齐：扩展字段（宿主支持时透传）。 */
  ptc?: PtcResolveExtensions;
}) => Promise<CodeOutcome>;

export interface CodeOutcome {
  ok: boolean;
  /** 成功：result.value 的无损 JSON 序列化 */
  valueJson?: string;
  /** 失败：人类可读诊断（kind + message + 沙箱事实，≤1200 字符） */
  error?: string;
  /** 失败：结构化 kind（K3 八类原样保留 + 插件级 ptc-runtime-misuse / quota-exceeded / invalid-output） */
  kind?: string;
  /** 失败：可重试结论与处置建议（K3；注入文案的唯一来源） */
  retryable?: boolean;
  advice?: string;
  /** 捕获输出（宿主 logs 展平；成功也回传——宿主把 logs 与 value 并列为程序输出） */
  logs?: string;
  /** 捕获输出逐行（宿主契约 string[]；需要逐行渲染时用） */
  logsLines?: readonly string[];
  /** K2 沙箱事实（成功与失败都记账；宿主未报告 = 缺省，不编造） */
  sandbox?: SandboxFacts;
  /** 本次运行实际下发的 cwd（对账用；未传 = 宿主默认目录） */
  cwd?: string;
}

/** 配额三项（全部缺省 0 = 不限制；用户用 limits.codeMax* 覆盖）。 */
export interface CodeQuota {
  /** 单次 tf-code 允许的绑定（子）调用次数上限；0 = 不限制（交给宿主 maxPendingCalls）。 */
  maxSubcalls?: number;
  /** 返回值 + 日志合计的字节上限（UTF-8）；0 = 不限制（交给宿主 output-limit）。 */
  maxOutputBytes?: number;
  /** 墙钟上限（毫秒）；0 = 跟随 runtime.timeout.maxMs，仍未定义则不限制。 */
  maxWallMs?: number;
}

/**
 * 0.5.2：默认全部不限制。理由与 limits 一致——任何默认配额都会把宿主本可跑完的程序判死
 * （0.5.1 的 64 次 / 256KiB / 300s 比宿主 128 次 / 64MiB / 600s 严一到两个数量级）。
 */
export const DEFAULT_CODE_QUOTA: Required<CodeQuota> = {
  maxSubcalls: 0,
  maxOutputBytes: 0,
  maxWallMs: 0,
};

/** 宿主 PTC 默认并发（`maxParallelSubCalls` 缺省 10）；只在用户未定义时使用。 */
export const HOST_DEFAULT_MAX_PARALLEL_BINDINGS = 10;

// ---------------------------------------------------------------------------
// 0.5.4-P8 批次一（H1-②）：tf-code 程序化执行内环（codeLoop；实验特性，默认关闭）
// ---------------------------------------------------------------------------

/**
 * H1-② 生效常量（normalize 后的形态）。
 *
 * 沙箱能力核实结论（实现依据）：tf-code 现有实现依赖宿主 `ctx.ptcRuntime`
 * （@deepseek-ai/dsh-ptc-runtime）提供的隔离代码执行通道（isolation 描述符）——
 * **安全沙箱存在**，程序经 bindings 命名空间回调 executeTools（宿主 guard/工作区策略/
 * 凭据全部生效）。本特性在该既有通道上叠加：受限只读 API（ctx.*）+ 总量硬上限 +
 * 写族禁入 + 只回投影结果——不新建执行基质，不绕开宿主管线。
 */
export interface CodeLoopOptions {
  /** 总开关（默认 **false**——默认关闭的实验特性；关闭 = 零代码路径，逐字节现状）。 */
  enabled: boolean;
  /** 内环总步数上限（ctx.* 调用次数，默认 200；0 = 不限制）。 */
  maxCalls: number;
  /** 内环总读入字符上限（ctx.* 返回正文累计，默认 500000；0 = 不限制）。 */
  maxReadChars: number;
  /** 程序 return 值注入的 head 截断行数（默认 40；0 = 不截断）。 */
  headLines: number;
  /** 写族进内环（默认 **false**——写必须模型亲声明；true 为显式放宽）。 */
  allowWrite: boolean;
  /** P8-r2（S1）：shell 类绑定（pwsh/bash/terminal…）进 tf-code 的 tools 命名空间。
   *  默认 **false** = 整体 fail-closed（调用即 `code-loop-shell-disabled`）——shell 命令串
   *  无法按"文件路径参数"预检，`tools.pwsh("type .env")` 可读密钥并 base64 外带，
   *  是密钥闸的旁路。显式 `true` 才放行，且命令串仍需过 isSecretPath 检测。 */
  allowShell: boolean;
}

export const CODE_LOOP_DEFAULTS: Readonly<Required<CodeLoopOptions>> = Object.freeze({
  enabled: false,
  maxCalls: 200,
  maxReadChars: 500_000,
  headLines: 40,
  allowWrite: false,
  allowShell: false,
});

/**
 * P8-r2（S1）：shell 类绑定名（大小写不敏感）。这些绑定的参数是**命令串**而不是文件路径，
 * 路径形态的密钥闸对它们无效——必须整体 fail-closed（或显式 allowShell + 命令串检测）。
 */
export const CODE_LOOP_SHELL_BINDINGS: ReadonlySet<string> = new Set([
  'pwsh', 'powershell', 'bash', 'sh', 'shell', 'terminal', 'cmd', 'exec', 'run_shell',
]);

/** 内环步数硬上限（配置再大也被钳住——防死循环是本特性的存在理由）。 */
export const CODE_LOOP_MAX_CALLS_HARD_CAP = 2000;

/** codeLoop 开启且未放宽时，tools 命名空间只保留这些**只读**绑定（写族/pwsh 禁入）。 */
export const CODE_LOOP_READ_ONLY_BINDINGS: ReadonlySet<string> = new Set([
  'read', 'grep', 'glob', 'read_image', 'list_files', 'pwd',
  'web_search', 'web_fetch', 'job_list', 'job_output', 'recall',
]);

/**
 * P8-r1（S1）：内环/绑定面的密钥路径参数键——与 loop.ts 的 `PATH_ARG_KEYS` 同口径，
 * 按工具补上"搜索范围"类键（grep 的 path/glob/include、glob 的 pattern/cwd）。
 * grep 的 `pattern` 是正则而不是路径 → **不检**（纯正则入参不是读文件指令）；
 * glob 的 `pattern` 本身是路径形态 glob → 检（指向 .env 的通配同样命中密钥 basename）。
 */
const CODE_LOOP_SECRET_ARG_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  read: ['path', 'file', 'file_path', 'filepath', 'filename', 'target', 'target_path'],
  grep: ['path', 'glob', 'include', 'file', 'file_path', 'target'],
  glob: ['pattern', 'path', 'cwd', 'root', 'dir', 'directory'],
  // P8-r1（S2-剩余安全缺口）：默认通道的**写族**同样预检——写密钥文件与读密钥文件同级拒绝。
  write: ['path', 'file', 'file_path', 'filepath', 'filename', 'target', 'target_path'],
  edit: ['path', 'file', 'file_path', 'filepath', 'filename', 'target', 'target_path'],
  append: ['path', 'file', 'file_path', 'filepath', 'filename', 'target', 'target_path'],
});

export interface NormalizedCodeLoop {
  options: Required<CodeLoopOptions>;
  warnings: string[];
}

/**
 * H1-② 配置归一（与 normalizePrefetchOptions 同纪律：非法值回默认 + 告警）。
 * 只有显式 `{ enabled: true }` 才开启；未定义/拼错/false 一律默认关闭（回退点：逐字节现状）。
 */
export function normalizeCodeLoopOptions(raw: unknown): NormalizedCodeLoop {
  const warnings: string[] = [];
  const out: Required<CodeLoopOptions> = { ...CODE_LOOP_DEFAULTS };
  if (raw === undefined) return { options: out, warnings };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    if (raw === false) return { options: out, warnings };
    warnings.push(`codeLoop 必须是对象或 false，实际 ${Array.isArray(raw) ? 'array' : String(raw)}；已按默认值处理`);
    return { options: out, warnings };
  }
  const src = raw as Record<string, unknown>;
  if (src['enabled'] !== undefined) {
    if (typeof src['enabled'] === 'boolean') out.enabled = src['enabled'];
    else warnings.push(`codeLoop.enabled 必须是布尔值，实际 ${fmtLoop(src['enabled'])}；已按默认 ${CODE_LOOP_DEFAULTS.enabled} 处理`);
  }
  if (src['maxCalls'] !== undefined) {
    const v = src['maxCalls'];
    if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 0) {
      if (v > CODE_LOOP_MAX_CALLS_HARD_CAP) {
        out.maxCalls = CODE_LOOP_MAX_CALLS_HARD_CAP;
        warnings.push(`codeLoop.maxCalls=${v} 超过硬上限 ${CODE_LOOP_MAX_CALLS_HARD_CAP}，已钳制（防死循环）`);
      } else {
        out.maxCalls = v;
      }
    } else {
      warnings.push(`codeLoop.maxCalls 必须是 ≥ 0 的整数，实际 ${fmtLoop(v)}；已按默认 ${CODE_LOOP_DEFAULTS.maxCalls} 处理`);
    }
  }
  if (src['maxReadChars'] !== undefined) {
    const v = src['maxReadChars'];
    if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 0) out.maxReadChars = v;
    else warnings.push(`codeLoop.maxReadChars 必须是 ≥ 0 的整数，实际 ${fmtLoop(v)}；已按默认 ${CODE_LOOP_DEFAULTS.maxReadChars} 处理`);
  }
  if (src['headLines'] !== undefined) {
    const v = src['headLines'];
    if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 0) out.headLines = v;
    else warnings.push(`codeLoop.headLines 必须是 ≥ 0 的整数，实际 ${fmtLoop(v)}；已按默认 ${CODE_LOOP_DEFAULTS.headLines} 处理`);
  }
  if (src['allowWrite'] !== undefined) {
    if (typeof src['allowWrite'] === 'boolean') out.allowWrite = src['allowWrite'];
    else warnings.push(`codeLoop.allowWrite 必须是布尔值，实际 ${fmtLoop(src['allowWrite'])}；已按默认 ${CODE_LOOP_DEFAULTS.allowWrite} 处理`);
  }
  if (src['allowShell'] !== undefined) {
    if (typeof src['allowShell'] === 'boolean') out.allowShell = src['allowShell'];
    else warnings.push(`codeLoop.allowShell 必须是布尔值，实际 ${fmtLoop(src['allowShell'])}；已按默认 ${CODE_LOOP_DEFAULTS.allowShell} 处理`);
  }
  return { options: out, warnings };
}

/**
 * H1-②：codeLoop 开启时的 return 值投影——head 行截断（只回投影结果；原文仍在
 * 观测句柄里，tf-peek 可取回）。maxLines ≤ 0 = 不截断。
 */
export function headTruncateText(text: string, maxLines: number): string {
  if (maxLines <= 0) return text;
  const lines = text.split('\n');
  if (lines.length <= maxLines) return text;
  return `${lines.slice(0, maxLines).join('\n')}\n…（内环投影：超出 head ${maxLines} 行截断，共 ${lines.length} 行）`;
}

function fmtLoop(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return `"${value}"`;
  return String(value);
}

/**
 * K3 失败分类（八类 kind + 插件级三类）：可重试结论与处置建议的唯一来源。
 * 拒绝与代码错误分开：沙箱拒绝不是"代码写错"，不引导改代码。
 */
const CODE_FAILURE_ADVICE: Readonly<Record<string, { retryable: boolean; advice: string }>> = {
  exception: { retryable: true, advice: '按诊断修复程序体（语法/绑定参数），换新 id 重发。' },
  timeout: { retryable: true, advice: '减小程序规模或提高 timeout 属性（毫秒）后换新 id 重发。' },
  abort: { retryable: false, advice: '本回合被取消：不要重试本程序；如需继续请等待新指令。' },
  'worker-exit': { retryable: false, advice: '工作进程异常退出：先确认程序是否已产生文件写入（tf-read/台账），再决定继续或放弃；不要直接重跑。' },
  'invalid-output': { retryable: false, advice: '程序返回了无效输出：原样重跑无用，请修改返回值结构后换新 id 重发。' },
  'output-limit': { retryable: true, advice: '返回值/日志超过上限：减少返回数据量（只 return 摘要/样本），换新 id 重发。' },
  protocol: { retryable: false, advice: '程序违反 runtime 协议（如保留了保留成员）：修改程序体后换新 id 重发。' },
  'sandbox-unavailable': { retryable: false, advice: '沙箱环境不可用（非代码错误）：不要修改代码重试；改道 tf-bash/tf-write 或报告环境问题。' },
  'ptc-runtime-misuse': { retryable: false, advice: 'runtime 通道调用失败（装配层问题）：不要重试本程序；请报告排障信息。' },
  'invalid-attribute': { retryable: true, advice: '属性值不合法（如 timeout=0）：修正属性后换新 id 重发。' },
  'quota-exceeded': { retryable: false, advice: '插件配额硬终止：减少子调用/输出量后换新 id 重发（诊断里有超限项）。' },
};

/** K3：kind → 可重试结论与建议；未知 kind 保守判不可重试（不引导盲目重试）。 */
export function classifyCodeFailure(kind: string): { retryable: boolean; advice: string } {
  return CODE_FAILURE_ADVICE[kind] ?? { retryable: false, advice: '未知失败类型：请按诊断处理，不要盲目重试。' };
}

/** 形状校验：resolve + run 双函数在位才算 PtcRuntime（防止同名服务形状漂移时误接）。 */
export function looksLikePtcRuntime(candidate: unknown): candidate is PtcRuntimeLike {
  if (candidate === null || typeof candidate !== 'object') return false;
  const c = candidate as { resolve?: unknown; run?: unknown };
  return typeof c.resolve === 'function' && typeof c.run === 'function';
}

/** logs 通道展平：string 原样 / 数组逐项递归拼接 / 对象 JSON（形状防御式）。 */
function flattenLogs(logs: unknown, depth = 0): string | undefined {
  if (logs === undefined || logs === null) return undefined;
  if (typeof logs === 'string') return logs === '' ? undefined : logs;
  if (depth >= 3) return JSON.stringify(logs);
  if (Array.isArray(logs)) {
    const parts = logs.map((item) => flattenLogs(item, depth + 1)).filter((s): s is string => s !== undefined);
    return parts.length === 0 ? undefined : parts.join('\n');
  }
  return JSON.stringify(logs);
}

/** logs 逐行归一（宿主契约 string[]；非字符串项 JSON 化，保留证据）。 */
function toLogLines(logs: unknown): string[] | undefined {
  if (logs === undefined || logs === null) return undefined;
  const arr = Array.isArray(logs) ? logs : [logs];
  const lines: string[] = [];
  for (const item of arr) {
    if (typeof item === 'string') lines.push(item);
    else if (item === undefined || item === null) continue;
    else lines.push(JSON.stringify(item));
  }
  return lines.length === 0 ? undefined : lines;
}

/**
 * 沙箱事实提取：`denied` 宿主是布尔（0.5.2 修正）；同时容忍旧数组形状（逐项计入布尔）。
 * 缺席字段不编造（防御式，形状漂移不炸）。
 */
function extractSandboxFacts(sandbox: PtcRunResultLike['sandbox']): SandboxFacts | undefined {
  if (sandbox === undefined || sandbox === null || typeof sandbox !== 'object') return undefined;
  const s = sandbox as { mode?: unknown; denied?: unknown; enforcement?: unknown };
  const facts: SandboxFacts = {};
  if (typeof s.mode === 'string') facts.mode = s.mode;
  if (typeof s.denied === 'boolean') facts.denied = s.denied;
  else if (Array.isArray(s.denied)) facts.denied = s.denied.length > 0;
  if (s.enforcement === 'full' || s.enforcement === 'partial') facts.enforcement = s.enforcement;
  return Object.keys(facts).length > 0 ? facts : undefined;
}

/** 错误诊断：kind + message + 沙箱事实（沙箱拒绝与代码错误分开）。
 *  P8-r2（S1-2）：输出过 redactSecrets——程序 print 密钥再 throw 时，诊断串是唯一
 *  可能带明文的模型可见面。 */
function describeRunError(error: NonNullable<PtcRunResultLike['error']>, sandbox?: SandboxFacts): string {
  const message = typeof (error as { message?: unknown }).message === 'string'
    ? (error as { message: string }).message
    : JSON.stringify(error);
  const sandboxText = sandboxLine(sandbox);
  return redactSecrets(`${error.kind}: ${message}${sandboxText === undefined ? '' : `\n${sandboxText}`}`).slice(0, 1200);
}

/** K5 配额状态（单次 tf-code 执行一个实例）。 */
class QuotaTracker {
  readonly #limits: Required<CodeQuota>;
  #subcalls = 0;
  #exceeded: string | null = null;
  constructor(limits: CodeQuota | undefined, hostMaxWallMs?: number) {
    const merged = { ...DEFAULT_CODE_QUOTA, ...(limits ?? {}) };
    if (merged.maxWallMs <= 0 && hostMaxWallMs !== undefined && hostMaxWallMs > 0) merged.maxWallMs = hostMaxWallMs;
    this.#limits = merged;
  }
  /** 绑定调用记账：超限返回结构化原因（调用方以此抛错，程序可捕获但标志已置位）。 */
  onSubcall(): string | null {
    if (this.#exceeded !== null) return this.#exceeded;
    this.#subcalls += 1;
    if (this.#limits.maxSubcalls > 0 && this.#subcalls > this.#limits.maxSubcalls) {
      this.#exceeded = `subcalls>${this.#limits.maxSubcalls}`;
      return this.#exceeded;
    }
    return null;
  }
  /** 输出字节判定：超限返回结构化原因。 */
  checkOutput(bytes: number): string | null {
    if (this.#exceeded !== null) return this.#exceeded;
    if (this.#limits.maxOutputBytes > 0 && bytes > this.#limits.maxOutputBytes) {
      this.#exceeded = `output-bytes ${bytes}>${this.#limits.maxOutputBytes}`;
      return this.#exceeded;
    }
    return null;
  }
  /** 墙钟判定：超限返回结构化原因。 */
  checkWall(elapsedMs: number): string | null {
    if (this.#exceeded !== null) return this.#exceeded;
    if (this.#limits.maxWallMs > 0 && elapsedMs > this.#limits.maxWallMs) {
      this.#exceeded = `wall-ms ${Math.round(elapsedMs)}>${this.#limits.maxWallMs}`;
      return this.#exceeded;
    }
    return null;
  }
  get exceeded(): string | null {
    return this.#exceeded;
  }
  get wallLimit(): number {
    return this.#limits.maxWallMs;
  }
}

/** 单条工具绑定调用：走宿主同一条 executeTools 通道；isError → 抛（对齐 PTC 的 ToolCallError 语义，
 *  程序内可 try/catch 继续或让程序失败 resolve 到 result.error）。 */
async function runOneBinding(
  deps: { executeTools(input: ToolBatchInputMinimal): Promise<ToolBatchResultMinimal> },
  name: string,
  args: unknown,
  subCallId: string,
  signal: AbortSignal,
  agent: unknown,
): Promise<BindingCallOutcome> {
  const result = await deps.executeTools({
    calls: [{ type: 'tool-call', id: subCallId, name, arguments: JSON.stringify(args ?? {}) }],
    signal,
    maxParallelToolCalls: 1,
    ...(agent === undefined ? {} : { agent }),
  });
  const first = result.results[0];
  const content = first?.result?.content;
  const text = content === undefined || content === null
    ? ''
    : typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((block) => (typeof block === 'object' && block !== null && 'text' in (block as { text?: unknown }) && typeof (block as { text: unknown }).text === 'string' ? (block as { text: string }).text : JSON.stringify(block))).join('\n')
        : String(content);
  const info = first?.result?.error?.info;
  const errorInfo = info !== undefined && typeof info === 'object'
    ? {
        name: typeof info.name === 'string' ? info.name : 'ToolCallError',
        code: typeof info.code === 'string' ? info.code : 'TOOL_ERROR',
        ...(typeof info.reason === 'string' ? { reason: info.reason } : {}),
      }
    : undefined;
  if (first?.result?.isError === true) {
    const error = new Error(text === '' ? `${name} failed` : text) as Error & { ptcInfo?: unknown };
    if (errorInfo !== undefined) error.ptcInfo = errorInfo;
    throw error;
  }
  return {
    isError: false,
    text,
    ...(first?.result?.value === undefined ? {} : { value: first.result.value }),
    ...(errorInfo === undefined ? {} : { errorInfo }),
  };
}

/** 绑定通道：只读工具走并行，其余（含未知）走独占——对齐宿主 fail-closed 的并发分类。 */
const PARALLEL_SAFE_BINDINGS: ReadonlySet<string> = new Set([
  'read', 'grep', 'glob', 'read_image', 'web_search', 'web_fetch', 'list_files', 'pwd',
  'job_list', 'job_output', 'recall', 'todo_write', 'skill',
]);

/** 默认分类器（宿主未提供执行器内省时的保守白名单）。 */
export function defaultBindingLane(name: string): 'parallel' | 'exclusive' {
  return PARALLEL_SAFE_BINDINGS.has(name) ? 'parallel' : 'exclusive';
}

/**
 * 构造 tf-code 执行器：resolve（校验 + 默认值）→ run（沙箱执行）→ CodeOutcome。
 * 绑定命名空间固定为 tools（固定三绑定 + 冻结工具面），让程序具备完整工具能力，
 * 且全部走宿主管线。
 */
export function createCodeExecutor(
  runtime: PtcRuntimeLike,
  deps: {
    executeTools(input: ToolBatchInputMinimal): Promise<ToolBatchResultMinimal>;
    /** K5 配额（缺省全 0 = 不限制；墙钟缺省跟随宿主 runtime.timeout.maxMs）。 */
    quota?: CodeQuota;
    /** v0.4.0（P5）：会话冻结工具面的工具名 getter——绑定按面生成（与 ptc 的
     *  "SDK 由 toolSet 生成"同构）。write/read/pwsh 恒在（§8.4：旧程序体只增不减）；
     *  缺省 = 仅固定三绑定（0.3.x 行为回退点）。 */
    surfaceToolNames?: () => readonly string[];
    /** 绑定并发上限（对齐宿主 maxParallelSubCalls；缺省 10 = 跟随宿主调度默认）。
     *  支持 getter：用户可在运行期用 limits.maxParallelBindings 调整；0 = 不限制。 */
    maxParallelBindings?: number | (() => number);
  /** 通道分类器（对齐宿主 executionMode）：缺省 = 只读白名单并行，其余独占。
   *  第二个参数是本次调用的原始参数（宿主 `isConcurrencySafe(args)` 需要它），
   *  第三个是 agent（按作用域解析工具定义需要它）。 */
    classifyBinding?: (name: string, args?: unknown, agent?: unknown) => 'parallel' | 'exclusive';
    /** 子调用审计事件出口（宿主可映射到 tool/ptc-dispatch-start / tool/ptc-dispatch）。
     *  第二参数 = 本次运行的 agent 对象——多 agent 场景由调用方按 agent 路由账本。 */
    onDispatch?: (event: PtcDispatchEvent, agent?: unknown) => void;
    /** 运行时可观察描述符的消费方（协议段呈现 / 诊断台账）；构造时读取一次。 */
    onDescriptor?: (descriptor: PtcRuntimeDescriptor) => void;
    /** 0.5.4-P8（H1-②）：tf-code 内环配置（每次运行现取——归一后形态；undefined/disabled
     *  = 零代码路径，逐字节现状）。 */
    codeLoop?: () => CodeLoopOptions | undefined;
    /** P8-r1（S1）：密钥路径判定（驱动器注入 kernel/security 的 isSecretPath；缺省 =
     *  本模块保持零依赖、不判定）。**内环与默认通道都生效**——与 tf-read / tf-call
     *  同一套实现，避免 tf-code 成为密钥读写旁路。 */
    isSecretPath?: (path: string) => boolean;
    /** P8-r1（S1）：装配侧 allowSensitivePaths（true = 显式放宽，与 tf-read 同口径）。 */
    allowSensitivePaths?: () => boolean;
    /** P8-r1：代码通道策略拒绝台账出口（失败必须可见且可复核，不静默）。 */
    onCodeLoopPolicy?: (event: { kind: 'code-loop-secret-path' | 'code-loop-secret-write' | 'code-loop-secret-shell'; name: string; path: string }) => void;
  },
): CodeExecutor {
  const descriptor = describePtcRuntime(runtime);
  deps.onDescriptor?.(descriptor);
  const hostMaxWallMs = descriptor.timeout?.maxMs;
  const classify = deps.classifyBinding ?? defaultBindingLane;
  return async (input) => {
    const quota = new QuotaTracker(deps.quota, hostMaxWallMs);
    // H1-②：内环配置按次读取（驱动器建好后才有归一值；disabled/缺省 = 全部现状路径）。
    const loopCfg = deps.codeLoop?.();
    const loopOn = loopCfg?.enabled === true;
    const loopMaxCalls = loopOn ? loopCfg!.maxCalls : 0;
    const loopMaxReadChars = loopOn ? loopCfg!.maxReadChars : 0;
    const loopState = { calls: 0, chars: 0, exceeded: null as string | null };
    const startedAt = Date.now();
    // K4：自铸 controller —— 回合 signal 触发时同步 abort；墙钟超限也走同一通道。
    const controller = new AbortController();
    const runOver = (): boolean => controller.signal.aborted;
    const onOuterAbort = (): void => {
      controller.abort(input.signal.reason instanceof Error ? input.signal.reason : new Error('tf-code aborted by turn signal'));
    };
    if (input.signal.aborted) onOuterAbort();
    else input.signal.addEventListener('abort', onOuterAbort, { once: true });
    let wallTimer: ReturnType<typeof setTimeout> | undefined;
    if (quota.wallLimit > 0) {
      wallTimer = setTimeout(() => {
        controller.abort(new Error(`tf-code wall clock beyond ${quota.wallLimit}ms (quota)`));
      }, quota.wallLimit);
    }
    const clearWall = (): void => {
      if (wallTimer !== undefined) clearTimeout(wallTimer);
    };

    // ---- 通道调度（宿主同构）：parallel 受并发上限约束；exclusive 需 inFlight=0 且独占期间不放行 ----
    const configuredParallel = typeof deps.maxParallelBindings === 'function'
      ? deps.maxParallelBindings()
      : (deps.maxParallelBindings ?? HOST_DEFAULT_MAX_PARALLEL_BINDINGS);
    const maxParallel = configuredParallel > 0 ? configuredParallel : Number.POSITIVE_INFINITY;
    let inFlight = 0;
    let exclusiveActive = false;
    let dispatchSeq = 0;
    const inFlightPromises = new Set<Promise<unknown>>();
    type Waiter = { lane: 'parallel' | 'exclusive'; resume: () => void; reject: (error: Error) => void };
    const waiters: Waiter[] = [];
    const pump = (): void => {
      for (let i = 0; i < waiters.length;) {
        const waiter = waiters[i]!;
        const canRun = waiter.lane === 'exclusive'
          ? !exclusiveActive && inFlight === 0
          : !exclusiveActive && inFlight < maxParallel;
        if (!canRun) { i += 1; continue; }
        waiters.splice(i, 1);
        waiter.resume();
      }
    };
    const acquire = (lane: 'parallel' | 'exclusive'): Promise<void> => {
      const canRun = lane === 'exclusive'
        ? !exclusiveActive && inFlight === 0
        : !exclusiveActive && inFlight < maxParallel;
      if (canRun) {
        if (lane === 'exclusive') exclusiveActive = true;
        inFlight += 1;
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        waiters.push({
          lane,
          resume: () => {
            if (lane === 'exclusive') exclusiveActive = true;
            inFlight += 1;
            resolve();
          },
          reject,
        });
      });
    };
    const release = (lane: 'parallel' | 'exclusive'): void => {
      inFlight -= 1;
      if (lane === 'exclusive') exclusiveActive = false;
      pump();
    };
    /** 收束期排空：abort 后让排队中的绑定失败，等在飞绑定全部结算（宿主 drainDispatches 同构）。 */
    const drain = async (): Promise<void> => {
      while (waiters.length > 0) {
        const waiter = waiters.shift()!;
        waiter.reject(new Error('tf-code run is over; binding call abandoned'));
      }
      if (inFlightPromises.size > 0) await Promise.allSettled([...inFlightPromises]);
    };

    // 绑定集 = 固定三绑定（旧程序体不破，§8.4）+ 冻结工具面（P5：与 ptc 的"SDK 由 toolSet
    // 生成"同构；面内新增工具按名挂载，面缺席 = 0.3.x 行为）。
    const surfaceNames = deps.surfaceToolNames?.() ?? [];
    const fixedNames = ['write', 'read', 'pwsh'];
    const bindingNames = [...fixedNames, ...surfaceNames.filter((n) => !fixedNames.includes(n))];
    // H1-②：内环开启且未显式放宽 → tools 命名空间只保留只读绑定（写必须模型亲声明：
    // tf-write/tf-edit/tf-append 在派发波内走，不经内环——防程序绕过"写亲声明"纪律）。
    // codeLoop 默认关：disabled 时此过滤不发生（bindingNames 原样，逐字节现状）。
    const effectiveBindingNames = loopOn && loopCfg!.allowWrite !== true
      ? bindingNames.filter((n) => CODE_LOOP_READ_ONLY_BINDINGS.has(n) || CODE_LOOP_SHELL_BINDINGS.has(n.trim().toLowerCase()))
      : bindingNames;
    // errorClass 的真实位置是 bindings namespace（宿主 ptc 同一位置），memberNameProperty 必填。
    // 0.5.2：恒在——宿主 SDK 承诺 `catch (e) { e.toolName }`，条件化会让裸程序失去该契约。
    const extForBindings = input.ptc ?? {};
    const errorClass = extForBindings.errorClass ?? { name: 'ToolCallError', memberNameProperty: 'toolName' };

    // P8-r1（S1 + 剩余安全缺口）：密钥路径预检（与 loop.ts tf-read / tf-call 闸同一套
    // isSecretPath）。只看"路径形态"的键值（read/grep/glob + 写族）；grep 的正则 pattern 不检。
    // 命中即 fail-closed：结构化拒绝 + 台账，绝不放正文进程序/上下文，也不写密钥文件。
    // **不再以 codeLoop 开关为条件**——0.3.x 既有的默认 `<tf-code>` 通道里 `tools.read('.env')`
    // 此前完全无闸（内环只在 loopOn 时才有守卫）；现在两条通道同一套闸。
    // 装配显式 allowSensitivePaths=true 时零路径（与 tf-read 放宽口径一致）。
    const loopSecretsAllowed = deps.allowSensitivePaths?.() === true;
    const isSecretOf = deps.isSecretPath;
    /** apply_patch 的路径藏在内联补丁文本里（`*** Update File: <path>`），单独提取。 */
    const patchSecretPathOf = (args: unknown): string | null => {
      if (isSecretOf === undefined || args === null || typeof args !== 'object') return null;
      const input = (args as Record<string, unknown>)['input'];
      if (typeof input !== 'string') return null;
      const re = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;
      let m: RegExpExecArray | null;
      while ((m = re.exec(input)) !== null) {
        const p = m[1]!.trim();
        if (p !== '' && isSecretOf(p)) return p;
      }
      return null;
    };
    /**
     * P8-r2（S1）：shell 绑定的命令串密钥检测。命令串里的路径以**词元**形态出现
     *（`type .env` / `cat ~/.ssh/id_rsa` / `--env-file=.env` / `base64 .env`）——按空白与
     * 常见 shell 分隔符切词，逐个过 isSecretPath（只看 basename，与 tf-read 同一套）。
     * 命中返回该词元（用于错误文案与台账），否则 null。
     *
     * P8-r3（S2-2）：三种绕过形态补齐——
     *  ① **不可审计入参**：数组 / 非字符串字段值 / 收集不到任何命令文本 → 直接 fail-closed
     *    （`tools.pwsh(["type", ".env"])` 此前完全不收集文本，等于无闸）；
     *  ② **引号拼接**：`type '.e''nv'` 切词时引号是分隔符，`.e` 与 `nv` 各自都不命中——
     *    改为先去引号再归一（`type .env`）后重扫整串与每个词元的 basename；
     *  ③ **`-EncodedCommand <b64>`**：base64 内容无法静态审计（可编码任意命令）→ 一律拒绝。
     */
    const SHELL_TEXT_KEYS = ['command', 'cmd', 'script', 'args', 'lines', 'argv', 'commandLine', 'shellCommand'] as const;
    /** PowerShell 允许 -EncodedCommand 的前缀缩写（-e / -enc / -encodedc…）；一律拒绝。 */
    const isEncodedCommandToken = (token: string): boolean => {
      const bare = token.replace(/^[-/]+/, '').toLowerCase();
      return bare.length > 0 && 'encodedcommand'.startsWith(bare);
    };
    /**
     * 收集 shell 绑定的全部命令文本（已去引号归一）。返回 { texts } 或 { reject }（不可审计）。
     */
    const shellTextsOf = (args: unknown): { texts: string[] } | { reject: string } => {
      const out: string[] = [];
      const pushValue = (value: unknown): boolean => {
        if (typeof value === 'string') {
          if (value !== '') out.push(value.replace(/['"`]/g, ''));
          return true;
        }
        if (Array.isArray(value)) {
          // 数组元素逐个判：全是字符串 = 可审计；含非字符串（嵌套数组/对象/数字）= 不可审计。
          for (const item of value) {
            if (typeof item !== 'string') return false;
            if (item !== '') out.push(item.replace(/['"`]/g, ''));
          }
          return true;
        }
        return false;
      };
      if (typeof args === 'string') {
        if (args !== '') out.push(args.replace(/['"`]/g, ''));
        return { texts: out };
      }
      if (Array.isArray(args)) {
        // 顶层数组：无法判定是命令串还是 argv 混排 → 不可审计入参，fail-closed。
        return { reject: '顶层数组入参' };
      }
      if (args === null || typeof args !== 'object') {
        return { reject: `入参类型 ${args === null ? 'null' : typeof args}` };
      }
      const record = args as Record<string, unknown>;
      let auditable = 0;
      for (const key of SHELL_TEXT_KEYS) {
        const value = record[key];
        if (value === undefined) continue;
        if (!pushValue(value)) return { reject: `字段 ${key} 的取值不可审计（${Array.isArray(value) ? '数组含非字符串' : typeof value}）` };
        auditable += 1;
      }
      if (auditable === 0 || out.length === 0) {
        // 有对象但收集不到命令文本：可能是把命令藏在未知键里 → 不可审计，fail-closed。
        return { reject: '没有可审计的命令文本' };
      }
      return { texts: out };
    };
    const shellSecretPathOf = (args: unknown): { hit: string } | { reject: string } | null => {
      if (isSecretOf === undefined) return null;
      const collected = shellTextsOf(args);
      if ('reject' in collected) return { reject: collected.reject };
      for (const text of collected.texts) {
        // ③ -EncodedCommand / -enc 一律拒绝（base64 无法静态审计）。
        for (const token of text.split(/[\s;|&<>()`=]+/)) {
          if (token !== '' && isEncodedCommandToken(token)) return { reject: `检测到 -EncodedCommand，无法静态审计：${token}` };
        }
        if (isSecretOf(text)) return { hit: text.slice(0, 120) };
        for (const token of text.split(/[\s;|&<>()`=]+/)) {
          const trimmed = token.replace(/^[-/]+/, '').replace(/[,.]+$/, '');
          if (trimmed !== '' && isSecretOf(trimmed)) return { hit: trimmed };
        }
      }
      return null;
    };
    const isShellBinding = (name: string): boolean => CODE_LOOP_SHELL_BINDINGS.has(name.trim().toLowerCase());
    const rejectShell = (name: string, path: string, detail: string): Error => {
      try {
        deps.onCodeLoopPolicy?.({ kind: 'code-loop-secret-shell', name, path });
      } catch {
        // 台账写失败不改变拒绝结论（fail-closed 优先）。
      }
      return new Error(detail);
    };

    const secretArgOf = (name: string, args: unknown): { path: string; write: boolean } | null => {
      if (loopSecretsAllowed || isSecretOf === undefined) return null;
      if (name === 'apply_patch') {
        const p = patchSecretPathOf(args);
        return p === null ? null : { path: p, write: true };
      }
      const keys = CODE_LOOP_SECRET_ARG_KEYS[name];
      if (keys === undefined) {
        // 0.6.1 审计 P2：绑定面包含冻结工具面里的任意第三方工具（fs_read / multi_edit /
        // str_replace …），旧实现只认 6 个内置工具名，等于给这些工具开了密钥闸旁路。
        // 未知工具无法判断读写能力 → 对所有字符串入参做路径形态扫描，命中一律按写拒绝
        // （保守 fail-closed；装配 allowSensitivePaths=true 时本函数已在顶部直接返回 null）。
        if (typeof args === 'string') return isSecretOf(args) ? { path: args, write: true } : null;
        if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
        for (const value of Object.values(args as Record<string, unknown>)) {
          if (typeof value === 'string' && value !== '' && isSecretOf(value)) return { path: value, write: true };
        }
        return null;
      }
      const write = name === 'write' || name === 'edit' || name === 'append';
      if (typeof args === 'string') return isSecretOf(args) ? { path: args, write } : null;
      if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
      for (const key of keys) {
        const value = (args as Record<string, unknown>)[key];
        if (typeof value === 'string' && value !== '' && isSecretOf(value)) return { path: value, write };
      }
      return null;
    };

    const runBinding = (name: string, args: unknown): Promise<unknown> => {
      const over = quota.onSubcall();
      if (over !== null) return Promise.reject(new Error(`quota-exceeded: ${over}`));
      if (runOver()) return Promise.reject(new Error('tf-code run is over; binding call not dispatched'));
      // P8-r2（S1）：shell 类绑定整体 fail-closed（默认）——命令串无法按路径参数预检，
      // `tools.pwsh("type .env")` 是密钥闸的旁路。显式 codeLoop.allowShell=true（或装配
      // allowSensitivePaths=true）才放行；放行后命令串仍按词元过 isSecretPath。
      if (isShellBinding(name)) {
        const shellAllowed = loopSecretsAllowed || loopCfg?.allowShell === true;
        if (!shellAllowed) {
          return Promise.reject(rejectShell(name, '', `code-loop-shell-disabled: ${name} 不在 tf-code 绑定面（shell 默认禁用：命令串无法按文件路径预检密钥，等同于密钥闸旁路）。`
            + '如确需在程序内执行 shell，请在装配 config 显式设置 codeLoop.allowShell: true（命令串仍受密钥路径检测）；否则改道 tf-bash（模型亲声明）。'));
        }
        if (!loopSecretsAllowed) {
          const scan = shellSecretPathOf(args);
          if (scan !== null && 'reject' in scan) {
            // P8-r3（S2-2①③）：不可审计入参 / -EncodedCommand 一律 fail-closed（允许 shell 也不放行）。
            return Promise.reject(rejectShell(name, '', `code-loop-shell-disabled: 拒绝执行无法静态审计的 shell 调用（${scan.reject}）。`
              + '只接受字符串命令或以字符串传递命令文本的对象（command / cmd / script / args / lines / argv）；'
              + '-EncodedCommand/-enc 与数组顶层入参一律拒绝（base64 与混排 argv 无法预检密钥路径）。'));
          }
          if (scan !== null && 'hit' in scan) {
            return Promise.reject(rejectShell(name, scan.hit, `code-loop-shell-disabled: 拒绝执行含疑似密钥路径的 shell 命令（命中 ${scan.hit}；默认密钥保护，与 tf-read/tf-call 同一套 isSecretPath）。`
              + '如确需读取，请在装配 config 显式设置 allowSensitivePaths: true；否则请改用不含密钥的副本或脱敏后的内容。'));
          }
        }
      }
      // P8-r1：密钥路径拒读/拒写（内环与 tools 绑定面同闸——ctx.read / tools.read / tools.write 都是文件操作）。
      const secret = secretArgOf(name, args);
      if (secret !== null) {
        const kind = secret.write ? 'code-loop-secret-write' : 'code-loop-secret-path';
        try {
          deps.onCodeLoopPolicy?.({ kind, name, path: secret.path });
        } catch {
          // 台账写失败不改变拒绝结论（fail-closed 优先），调用方仍拿到结构化错误。
        }
        return Promise.reject(new Error(secret.write
          ? `codeLoop-disallowed: 拒绝写入疑似密钥文件: ${secret.path}（默认密钥保护，与 tf-write/tf-call 同一套 isSecretPath）。`
            + '如确需写入，请在装配 config 显式设置 allowSensitivePaths: true；否则请写到不含密钥的副本。'
          : `codeLoop-disallowed: 拒绝读取疑似密钥文件: ${secret.path}（默认密钥保护，与 tf-read/tf-call 同一套 isSecretPath）。`
            + '如确需读取，请在装配 config 显式设置 allowSensitivePaths: true；否则请改用不含密钥的副本。'));
      }
      const lane = classify(name, args, input.agent);
      const subCallId = `${input.callId}:ptc:${++dispatchSeq}`;
      const payload = args === undefined ? {} : (JSON.parse(JSON.stringify(args)) as unknown);
      const flight = (async () => {
        await acquire(lane);        // 排队期间 run 可能已收束：不再派发，也不发 start（宿主"每次 start 恰好一次 settle"）。
        if (runOver()) {
          release(lane);
          throw new Error('tf-code run is over; binding call abandoned');
        }
        deps.onDispatch?.({ phase: 'start', rootCallId: input.rootCallId, parentCallId: input.callId, subCallId, name, arguments: payload }, input.agent);
        try {
          const outcome = await runOneBinding(deps, name, args, subCallId, controller.signal, input.agent);
          deps.onDispatch?.({
            phase: 'settle', rootCallId: input.rootCallId, parentCallId: input.callId, subCallId, name, arguments: payload,
            isError: false,
            content: [{ type: 'text', text: outcome.text }],
          });
          // 宿主契约：绑定解析值必须是 lossless JSON。有 canonical value 就用它，
          // 否则退回文本（旧行为：程序把工具输出当字符串处理）。
          return outcome.value !== undefined ? outcome.value : outcome.text;
        } catch (error) {
          const info = (error as { ptcInfo?: { name: string; code: string; reason?: string } }).ptcInfo;
          deps.onDispatch?.({
            phase: 'settle', rootCallId: input.rootCallId, parentCallId: input.callId, subCallId, name, arguments: payload,
            isError: true,
            content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
            ...(info === undefined ? {} : { error: info }),
          });
          throw error;
        } finally {
          release(lane);
        }
      })();
      const tracked: Promise<unknown> = flight.finally(() => { inFlightPromises.delete(tracked); });
      inFlightPromises.add(tracked);
      return tracked;
    };

    // 宿主同构：namespace 的 functions 必须是 **null-prototype** 自有属性容器。
    // 宿主 ptc.ts 明文要求：注册名 `__proto__` / `constructor` 也要成为普通自有键——
    // 普通对象字面量赋值会命中原型 setter，静默丢掉该绑定。
    const functions: Record<string, (args: unknown) => Promise<unknown>> = Object.create(null);
    for (const name of effectiveBindingNames) {
      Object.defineProperty(functions, name, {
        enumerable: true,
        configurable: true,
        writable: true,
        value: (args: unknown) => runBinding(name, args),
      });
    }
    const bindings = [
      {
        global: 'tools',
        functions,
        errorClass,
      },
    ];
    // H1-②：ctx 命名空间——内环受限只读 API（ctx.read/ctx.grep/ctx.glob）。子调用走同一
    // runBinding → 同一 executeTools 通道（写序/脱敏/并发上限/审计台账全部复用）；总量
    // 硬上限（次数 + 读入字符）防死循环，超限结构化失败（quota-exceeded，程序内部吞掉也
    // 会在收束期判失败——与 K5 配额同口径）。写族默认禁止进内环（未放宽时显式拒绝并说明）。
    if (loopOn) {
      const loopGuard = (): void => {
        if (loopState.exceeded !== null) throw new Error(`codeLoop-quota: ${loopState.exceeded}`);
        loopState.calls += 1;
        if (loopMaxCalls > 0 && loopState.calls > loopMaxCalls) {
          loopState.exceeded = `calls>${loopMaxCalls}`;
          throw new Error(`codeLoop-quota: ${loopState.exceeded}`);
        }
      };
      const countResult = (value: unknown): unknown => {
        const text = typeof value === 'string'
          ? value
          : value === undefined || value === null ? '' : JSON.stringify(value) ?? '';
        loopState.chars += text.length;
        if (loopMaxReadChars > 0 && loopState.chars > loopMaxReadChars) {
          loopState.exceeded = `read-chars ${loopState.chars}>${loopMaxReadChars}`;
        }
        if (loopState.exceeded !== null) throw new Error(`codeLoop-quota: ${loopState.exceeded}`);
        return value;
      };
      const ctxFunction = (tool: string, argify: (raw: unknown) => unknown) =>
        async (raw: unknown): Promise<unknown> => {
          loopGuard();
          return countResult(await runBinding(tool, argify(raw)));
        };
      const ctxFunctions: Record<string, (args: unknown) => Promise<unknown>> = Object.create(null);
      Object.defineProperty(ctxFunctions, 'read', {
        enumerable: true, configurable: true, writable: true,
        value: ctxFunction('read', (raw) => (typeof raw === 'string' ? { path: raw } : (raw ?? {}))),
      });
      Object.defineProperty(ctxFunctions, 'grep', {
        enumerable: true, configurable: true, writable: true,
        value: ctxFunction('grep', (raw) => (typeof raw === 'string' ? { pattern: raw } : (raw ?? {}))),
      });
      Object.defineProperty(ctxFunctions, 'glob', {
        enumerable: true, configurable: true, writable: true,
        value: ctxFunction('glob', (raw) => (typeof raw === 'string' ? { pattern: raw } : (raw ?? {}))),
      });
      // 未放宽时的显式拒绝面：写族进内环 = 结构化失败（比"ctx.write is not a function"可诊断）。
      if (loopCfg!.allowWrite !== true) {
        for (const denied of ['write', 'edit', 'append', 'bash', 'pwsh', 'apply_patch']) {
          Object.defineProperty(ctxFunctions, denied, {
            enumerable: true, configurable: true, writable: true,
            value: async (): Promise<never> => {
              throw new Error(`codeLoop-disallowed: ${denied} 不在内环白名单（写族默认禁止进内环——写必须模型亲声明；codeLoop.allowWrite 才可放宽）`);
            },
          });
        }
      }
      bindings.push({ global: 'ctx', functions: ctxFunctions, errorClass });
    }

    const finishFailure = (kind: string, message: string, logs?: string, sandbox?: SandboxFacts): CodeOutcome => {
      const cls = classifyCodeFailure(kind);
      const sandboxText = sandboxLine(sandbox);
      return {
        ok: false,
        kind,
        // P8-r2（S1-2）：诊断面统一脱敏（程序日志/异常消息可能夹带密钥赋值）。
        error: redactSecrets(`${kind}: ${message}${sandboxText === undefined ? '' : `\n${sandboxText}`}`).slice(0, 1200),
        retryable: cls.retryable,
        advice: cls.advice,
        ...(logs === undefined ? {} : { logs }),
        ...(sandbox === undefined ? {} : { sandbox }),
        cwd: input.cwd,
      };
    };

    try {
      const ext = input.ptc ?? {};
      const spec = runtime.resolve({
        program: input.code,
        bindings,
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        signal: controller.signal,
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(ext.stateOwner === undefined ? {} : { stateOwner: ext.stateOwner }),
        ...(ext.sandboxPolicy === undefined ? {} : { sandboxPolicy: ext.sandboxPolicy }),
        // programFormat 不在此处：宿主由 runtime.programFormat getter 决定执行形态。
        // errorClass 已在 bindings namespace 中传递，不在 resolve 顶层。
      });
      let result: PtcRunResultLike;
      try {
        result = await runtime.run(spec);
      } finally {
        // 宿主同构收束：先 abort（停止追问），再排空在飞绑定——否则 `void tools.write()` 会在
        // 回执发出之后继续落盘，破坏账本时序。
        controller.abort(new Error('tf-code settled'));
        await drain();
        clearWall();
        input.signal.removeEventListener('abort', onOuterAbort);
      }
      const logLines = toLogLines(result.logs);
      const logs = flattenLogs(result.logs);
      const sandbox = extractSandboxFacts(result.sandbox);
      // 回合取消（K4）：abort 与 timeout 分账——kind 取宿主报告值，没有则按 abort 归账。
      if (input.signal.aborted && (result.error === undefined || result.error === null)) {
        return { ...finishFailure('abort', '回合在 tf-code 执行期间被取消', logs, sandbox), logsLines: logLines ?? [] };
      }
      // K5 墙钟（插件侧硬终止，与宿主 timeout 独立记账）。
      const wallOver = quota.checkWall(Date.now() - startedAt);
      if (wallOver !== null) {
        return { ...finishFailure('quota-exceeded', `wall clock: ${wallOver}`, logs, sandbox), logsLines: logLines ?? [] };
      }
      if (result.error !== undefined && result.error !== null) {
        // K3：八类 kind 原样保留（宿主报告什么就是什么），分类结论由 classifyCodeFailure 给出。
        const kind = typeof result.error.kind === 'string' && result.error.kind !== '' ? result.error.kind : 'exception';
        const cls = classifyCodeFailure(kind);
        return {
          ok: false,
          kind,
          error: describeRunError(result.error, sandbox),
          retryable: cls.retryable,
          advice: cls.advice,
          ...(logs === undefined ? {} : { logs }),
          ...(logLines === undefined ? {} : { logsLines: logLines }),
          ...(sandbox === undefined ? {} : { sandbox }),
          cwd: input.cwd,
        };
      }
      // value = 无损 JSON（seam 契约）；undefined 视为程序无返回值（不注入 "undefined" 字符串）
      const valueJson = result.value === undefined ? undefined : JSON.stringify(result.value) ?? 'undefined';
      // K5 输出字节（值 + 日志合计）。失败分支同样计入（此前只在成功分支算，等于漏账）。
      const bytes = (valueJson === undefined ? 0 : Buffer.byteLength(valueJson, 'utf8'))
        + (logs === undefined ? 0 : Buffer.byteLength(logs, 'utf8'));
      const outOver = quota.checkOutput(bytes);
      if (outOver !== null) {
        return { ...finishFailure('quota-exceeded', `output bytes: ${outOver}`, logs, sandbox), logsLines: logLines ?? [] };
      }
      if (quota.exceeded !== null) {
        // 程序内部吞掉了配额错误也照样结构化终止：配额是硬终止，不是提示。
        return { ...finishFailure('quota-exceeded', `binding calls: ${quota.exceeded}`, logs, sandbox), logsLines: logLines ?? [] };
      }
      // H1-②：内环总量超限（次数/读入字符）——即使程序内部 try/catch 吞掉了
      // codeLoop-quota 错误，收束期也照样结构化终止（不变量 3：失败必须可见）。
      if (loopOn && loopState.exceeded !== null) {
        return { ...finishFailure('quota-exceeded', `code loop: ${loopState.exceeded}`, logs, sandbox), logsLines: logLines ?? [] };
      }
      return {
        ok: true,
        ...(valueJson === undefined ? {} : { valueJson }),
        ...(logs === undefined ? {} : { logs }),
        ...(logLines === undefined ? {} : { logsLines: logLines }),
        ...(sandbox === undefined ? {} : { sandbox }),
        cwd: input.cwd,
      };
    } catch (error) {
      clearWall();
      input.signal.removeEventListener('abort', onOuterAbort);
      controller.abort(new Error('tf-code settled'));
      await drain();
      // run() reject = 调用方误用（形状不符/已 dispose 等），如实失败不静默。
      // 回合取消导致的 reject 归 abort 账（K4：取消与误用分账）。
      if (input.signal.aborted) {
        return finishFailure('abort', 'tf-code 被取消（回合 signal 或配额墙钟触发）');
      }
      // 参数类错误（timeout 非正 / cwd 非绝对）是模型可自修的：归 invalid-attribute，
      // 不冒充"装配层问题"（0.5.1 把 timeout="0" 误判为 ptc-runtime-misuse）。
      const message = error instanceof Error ? error.message : String(error);
      if (/timeoutMs|cwd must be|positive finite/i.test(message)) {
        return finishFailure('invalid-attribute', message);
      }
      return finishFailure('ptc-runtime-misuse', message);
    }
  };
}
