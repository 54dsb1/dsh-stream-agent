import { planToolIndex, type ToolDeclLike } from '../../kernel/tool-index.ts';
import type { DriverSession } from '../driver/session.ts';
import type { DriverSettings } from '../driver/settings.ts';
import type { TaskState } from '../driver/state.ts';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

// Model-facing tool index and discovery hints.

interface Dependencies {
  readonly env: DriverSession;
  readonly settings: DriverSettings;
  readonly memory: TaskState;
}

export class ToolHints {
  /** 0.6.2：文件原语/执行通道提示只在每个任务的首请求注入一次。 */
  #toolsHintTask = -1;

  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  /**
   * H2-⑦：本请求的工具定义按需展开（nativeTools 通道；默认关 = 逐字节现状）。
   * 返回进请求的 tools 数组（full 模式 = 原数组）与索引行（index 模式；进易变尾）。
   */
  toolIndexForWire(schemas: readonly unknown[]): { tools: readonly unknown[] | undefined; indexLine: string | null } {
    const { settings, memory } = this.#deps;
    if (!settings.values.toolIndexing.enabled || !settings.values.nativeTools)
      return { tools: schemas, indexLine: null };
    const plan = planToolIndex(schemas as ToolDeclLike[], [...memory.toolIndexRevealed], settings.values.toolIndexing);
    if (plan.mode === 'full') return { tools: schemas, indexLine: null };
    // S2-15（P8-r1）：kept 为空（还没有任何工具被 tf-call 声明使用过）→ **不传 tools 字段**。
    // `tools: []` 会被宿主 400（请求体校验要求非空数组），而索引行仍然要进尾块（否则模型
    // 无法得知有哪些工具可声明）。调用点的 spread 条件同时管住 toolChoice（不传 tools 就不传）。
    return { tools: plan.schemas.length === 0 ? undefined : plan.schemas, indexLine: plan.indexLine };
  }

  /** 首步工具能力提示（只在每个任务的首请求注入一次）。 */
  toolsHint(): string | null {
    const { env, settings } = this.#deps;
    if (!settings.values.toolsHint) return null;
    if (this.#toolsHintTask === env.turnNumber) return null;
    this.#toolsHintTask = env.turnNumber;
    const parts: string[] = [
      '[tf-stream:tools] tf-mkdir path=、tf-mv from= to=（overwrite="true" 可覆盖）、' +
        'tf-rm path=（recursive="true" 删目录）、tf-stat path=。tf-glob 可用 recursive 和 max。',
      '[tf-stream:writing] tf-read 行首的 `N: ` 是行号。按字符取片段用 tf-read offset_chars= limit_chars= 或 tf-peek 同名参数。' +
        'JSON 字段可用 select_key="a.b"。工具标签使用真实尖括号。',
    ];
    const names = settings.currentSurface?.names ?? [];
    const hasShell = names.some(name => ['streambash', 'bash', 'pwsh', 'cmd'].includes(name));
    const target = env.shell.target(settings.values.shellTool, settings.currentSurface);
    const shell = settings.values.shellTool === 'cmd' ? 'cmd.exe' : target === 'pwsh' ? 'PowerShell 5.1' : 'bash';
    const dialect =
      shell === 'bash'
        ? '可用分隔符：; && || | 与重定向。'
        : shell === 'cmd.exe'
          ? '可用分隔符：& && | 与重定向。'
          : '分隔符用 ;（不支持 && 和 &）；管道传对象而非文本；需要 cmd 语法时用 cmd /d /s /c "..."。';
    parts.push(
      `[tf-stream:shell] tf-bash 由 ${shell} 执行：${dialect}${hasShell ? '' : '（工具面没有 pwsh/bash：tf-bash 不可用）'}`,
    );
    if (settings.values.codeEnabled) {
      parts.push('[tf-stream:code] tf-code 可用（PTC 通道）。');
    }
    if (!hasShell && !settings.values.codeEnabled) {
      parts.push('[tf-stream:warning] 当前没有可用的 shell 或 tf-code。');
    }
    try {
      // 0.6.4：临时目录固定在工作区内（`.tf-tmp`）——任务常约束"只在当前目录"，
      // 指向系统 tmp 会让模型 cd 出去后找不到任务文件（585/105-24 真机）。
      const dir = join(env.files.root, '.tf-tmp');
      mkdirSync(dir, { recursive: true });
      if (settings.usingFunctions())
        return (
          'Shell: ' +
          shell +
          '. Workspace scratch directory: .tf-tmp. Use a prefix such as task_ for Python helpers to avoid standard library collisions.'
        );
      parts.push(
        '[tf-stream:tmp] 工作区内可写临时目录：.tf-tmp。Python 辅助脚本可用 .tf-tmp/task_probe.py 这类带前缀的名称，避免遮蔽标准库。' +
          '插件自己的 .tf-py 是内联 python 的运行目录，不要删除或清理它。',
      );
    } catch {
      // 临时目录不可用：不阻断，提示里省略。
    }
    return parts.join('\n');
  }
}
