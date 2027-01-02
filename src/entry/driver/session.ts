import type { ChangeEntry } from '../../kernel/change-store.ts';
import { RevisionGuard } from '../../kernel/changes.ts';
import { AssistantStream } from '../assistant-stream.ts';
import { nextDriverSeq, type DriverJournal } from './journal.ts';
import { RunDiagnostics } from './diagnostics.ts';
import { ShellRuntime } from '../shell-runtime.ts';
import type {
  DriverPorts,
  GatePort,
  StreamDriverConfig,
  ToolBatchInputLike,
  ToolBatchResultLike,
} from '../stream-contracts.ts';
import { WorkspaceChanges } from '../workspace-changes.ts';
import { WorkspaceFiles } from '../workspace-files.ts';
import type { AgentInbox } from '../session/agent-inbox.ts';
import { resolve } from 'node:path';

// Host ports, cancellation and workspace resources live for the lifetime of one session.

interface ReleaseReport {
  released: string[];
  failed: Array<{ state: string; detail: string }>;
}

interface Dependencies {
  readonly journal: DriverJournal;
}

export class DriverSession {
  readonly ports: DriverPorts;
  #toolsExecutor?: DriverPorts['executeTools'];
  /** 0.6.0（PE-3）：文件句柄 stat 校验的解析根（config.projectDir，缺省回退会话 cwd/进程 cwd）。 */
  readonly files: WorkspaceFiles;
  /** 0.8.1：可落盘工作区根（显式 projectDir 或会话 cwd；两者皆无 = undefined，不写进程 cwd）。 */
  workspaceRoot: string | undefined = undefined;
  // A stopped step discards its draft. Keep unsent repairs until a later
  // request commits them. Bound the queue by cause, even across many turns.
  readonly repairs = new Map<'attribute' | 'closer' | 'reasoning', string>();
  /** Steers arriving during a turn are appended to the next model request. */
  inbox?: AgentInbox;
  pendingSteers: Array<{ text: string; message: unknown }> = [];
  readonly diagnostics = new RunDiagnostics();
  turnNumber = 0;
  #turn?: { controller: AbortController; done: Promise<void>; finish: () => void };
  get running(): boolean {
    return this.#turn !== undefined;
  }
  aborted = false;
  gate: GatePort | undefined;
  /** 4.1：文件读版本守卫（revisionFacts 在位时启用；缺省不启用 = 0.4.x 行为）。 */
  revisionGuard = new RevisionGuard();
  readonly changes: WorkspaceChanges;
  /** b 通道 PTC 对齐（第 2 轮）：tf-code state 名 → 稳定 stateOwner 对象（宿主按身份保留内存态）。
   *  0.5.2：附带建立时的 sandbox 模式——策略变化即作废旧身份（审计 M5）。 */
  codeStateOwners = new Map<string, { owner: object; mode?: string }>();
  taskId = 'task';
  sessionId: string | undefined;
  /** 当前 agent 引用（executeTools 带上 agent；fs 工具 session 解析依赖，见 ToolBatchInputLike） */
  agentRef: unknown = undefined;
  #lastInactiveStep = 0;
  #lastLiveStep = 0;
  #deadScope = false;
  #repeatedInactive = false;

  // Count distinct requests, never siblings in one parallel batch. A real
  // success anywhere in that step cancels the transient-failure streak.
  observeInactiveScope(step: number, dead: boolean): boolean {
    this.#deadScope ||= dead;
    if (step <= this.#lastInactiveStep) return false;
    this.#repeatedInactive = this.#lastInactiveStep > this.#lastLiveStep && step > this.#lastLiveStep;
    this.#lastInactiveStep = step;
    return true;
  }

  observeLiveTool(step: number): void {
    this.#lastLiveStep = Math.max(step, this.#lastLiveStep);
    if (this.#lastLiveStep >= this.#lastInactiveStep) this.#repeatedInactive = false;
  }

  get hostContextLost(): boolean { return this.#deadScope || this.#repeatedInactive; }
  /** K2：会话工作区（factory 从 session header / workingDirectory 服务解析后回填；
   *  tf-code resolve 透传，与 tf-write/tf-read 的路径解析语义一致）。 */
  sessionCwd: string | undefined = undefined;
  /** F6：resume 停机核对标记（"有意图无回执"时由 factory 置位；置位后 runTurn 直接 blocked，
   *  不发任何请求、零注入——由用户核对后重启/清除意图，不自动重放）。 */
  resumeHalt: string | null = null;
  readonly shell = new ShellRuntime((fault, detail, fields) => {
    this.#deps.journal.record({ seq: nextDriverSeq(), kind: 'fault', fault, detail });
    this.#deps.journal.write('plugin:tf-agent/fault', { fault, turn: this.turnNumber, ...fields });
  });
  readonly live: AssistantStream;
  readonly #projectDir: string | undefined;

  readonly #deps: Dependencies;
  #disposing?: Promise<ReleaseReport>;

  constructor(deps: Dependencies, ports: DriverPorts, config: StreamDriverConfig, onRestore: (path: string) => void) {
    this.#deps = deps;
    const { journal } = this.#deps;
    this.ports = ports;
    this.live = new AssistantStream(ports, journal.warn);
    this.turnNumber =
      typeof config.initialTurn === 'number' && Number.isSafeInteger(config.initialTurn) && config.initialTurn > 0
        ? config.initialTurn
        : 0;
    // 0.6.0（PE-3）：文件句柄 stat 校验的解析根（未注入 projectDir = 进程 cwd）。
    // 0.6.0 收口（核验 P2）：resolve 归一（相对 projectDir / 尾分隔符 / `..` 段）——
    // #changePath、回执 workspace、绑定 path 共用同一根形态。
    this.files = new WorkspaceFiles(resolve(config.projectDir ?? process.cwd()),
      config.allowSensitivePaths === true, ports.resolveSandboxPolicy);
    this.workspaceRoot = config.projectDir !== undefined && config.projectDir !== '' ? this.files.root : undefined;
    this.#projectDir = config.projectDir;
    this.changes = new WorkspaceChanges(this.files, {
      enabled: config.changeReceipts !== false,
      warn: journal.warn,
      receipt: entry => ports.onChangeReceipt?.(entry),
      log: data => journal.write('plugin:tf-agent/change', data),
      restored: (path, hash) => {
        if (ports.revisionFacts) this.revisionGuard.noteWrite(path, hash);
        if (hash === 'missing') ports.continuity?.files.confirmMissing(path);
        else ports.continuity?.files.observe(path);
        onRestore(path);
      },
    });
    this.gate = ports.gate;
  }

  /** K2：回填会话工作区（tf-code resolve 透传用；factory 在 createDriver 闭包里解析）。
   *  未显式配置 projectDir 时，文件根/回执/版本守卫也随会话工作区，而不是进程 cwd
   *  （桌面端进程 cwd 是 DSH profile 目录，不能让 profile 里的同名文件污染工作区守卫）。 */
  setSessionCwd(cwd: string | undefined): void {
    const normalized = typeof cwd === 'string' && cwd !== '' ? cwd : undefined;
    this.sessionCwd = normalized;
    const configured = this.#projectDir;
    if (configured === undefined || configured === '') {
      if (normalized !== undefined) {
        this.files.root = resolve(normalized);
        this.workspaceRoot = this.files.root;
      } else {
        this.files.root = resolve(process.cwd());
        this.workspaceRoot = undefined;
      }
    }
  }

  /**
   * 0.5.2（审计 M12）：释放本会话在宿主侧保留的全部 PTC 状态域。
   *
   * 0.5.1 的 `#codeStateOwners` **只增不减**——每个 `state="名"` 在宿主侧占一份内存态，
   * 会话结束/被替换后无人释放（长会话进程内持续泄漏，且同名 state 在新会话里复用旧内存）。
   * 由 StreamLoopAgent.dispose() 在 agent 生命周期结束时调用；单次失败不阻断其余释放。
   */
  dispose(): Promise<ReleaseReport> {
    if (this.#disposing) return this.#disposing;
    // Publish the shared completion before abort listeners can reenter.
    const active = this.#turn;
    this.#disposing = (active?.done ?? Promise.resolve()).then(() => this.#release());
    if (active) this.cancel('driver disposed', { keepInbox: false });
    return this.#disposing;
  }

  assertOpen(): void {
    if (this.#disposing) throw new Error('driver disposed');
  }

  beginTurn(): number {
    this.assertOpen();
    if (this.#turn) throw new Error('a turn is already running');
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#turn = { controller: new AbortController(), done: promise, finish: resolve };
    this.aborted = false;
    this.#lastInactiveStep = this.#lastLiveStep = 0;
    this.#deadScope = this.#repeatedInactive = false;
    this.diagnostics.begin(++this.turnNumber);
    return this.turnNumber;
  }

  endTurn(): void {
    const active = this.#turn;
    this.#turn = undefined;
    active?.finish();
  }

  async #release(): Promise<ReleaseReport> {
    const { journal } = this.#deps;
    try {
      this.ports.onDispose?.();
    } catch (error) {
      journal.warn('会话卸载回调失败，继续释放运行时状态', error);
    }
    const release = this.ports.ptcRuntimeRelease;
    const released: string[] = [];
    const failed: Array<{ state: string; detail: string }> = [];
    for (const [state, entry] of [...this.codeStateOwners.entries()]) {
      if (release === undefined) {
        failed.push({ state, detail: 'release-unavailable（宿主未提供 ptcRuntimeRelease）' });
        continue;
      }
      try {
        await release(entry.owner);
        this.codeStateOwners.delete(state);
        released.push(state);
      } catch (error) {
        failed.push({ state, detail: error instanceof Error ? error.message : String(error) });
      }
    }
    if (released.length > 0 || failed.length > 0) {
      journal.write('plugin:tf-agent/code', { dispose: true, released, failed: failed.map(f => f.state) });
    }
    return { released, failed };
  }

  /** Agent 作用域的工具执行器重绑（桌面端 preset 层）：
   *  web/desktop 组合把 tool-fs/tool-pwsh 从宿主平面挪进 agent preset 层（standard.patch.yml），
   *  entry 根 ctx 的 tools 服务解析不到 write/edit/bash → "unknown tool"。
   *  setup（preset 绑定）完成后用 agentCtx 的 tools 服务重绑；headless 回退根服务不变。 */
  setToolsExecutor(execute: (input: ToolBatchInputLike) => Promise<ToolBatchResultLike>): void {
    this.#toolsExecutor = execute;
  }

  executeTools(input: ToolBatchInputLike): Promise<ToolBatchResultLike> {
    return this.#toolsExecutor ? this.#toolsExecutor(input) : this.ports.executeTools(input);
  }

  /** 运行中回合的 steer 入口（修复限制 2）：下一请求装配时进追加区（对齐内建
   *  "注入运行中回合的下一步"）；流内不打断的前提不变——当前流跑完才装配。 */
  pushSteer(text: string, message?: unknown): void {
    this.pendingSteers.push({ text, message });
  }

  /** 尚未消费（未进装配历史）的 steer 的原始消息（Agent.inbox.nextStep 的如实暴露面）。 */
  get pendingSteerMessages(): readonly unknown[] {
    return [...this.pendingSteers.map(s => s.message), ...(this.inbox?.nextStep ?? [])];
  }

  /** 外部取消（Agent.cancel 的入口）：中断当前流与在途请求，并 abort 回合 signal
   *  （K4：取消传导到工具派发与 tf-code runtime；abort 后由 drain 等待在途清理再收束）。 */
  cancel(reason: unknown, options?: { keepInbox?: boolean }): void {
    if (options?.keepInbox === false) this.pendingSteers.length = 0;
    this.aborted = true;
    this.#turn?.controller.abort(reason instanceof Error ? reason : new Error(String(reason)));
  }

  notifySettled(): void {
    try {
      this.ports.onToolSettled?.();
    } catch (error) {
      this.#deps.journal.warn('工具完成通知失败，继续处理后续调用', error);
    }
  }

  /** The turn's cancellation signal, or an inert signal for direct dispatch. */
  commandSignal(): AbortSignal {
    return this.#turn?.controller.signal ?? new AbortController().signal;
  }

  /**
   * S3-2（P8-r1）：可取消等待（abortable sleep）。此前退避用裸 `setTimeout`——回合取消后
   * 仍会睡满并在醒来后继续广告/派发重试（取消不生效）。返回 false = 等待被取消，调用方
   * 必须停止后续派发。
   */
  abortableDelay(ms: number): Promise<boolean> {
    const signal = this.commandSignal();
    if (signal.aborted) return Promise.resolve(false);
    if (ms <= 0) return Promise.resolve(true);
    return new Promise<boolean>(resolve => {
      let settled = false;
      const done = (waited: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(waited);
      };
      const onAbort = (): void => done(false);
      const timer = setTimeout(() => done(true), ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  loadChangeReceipts(entries: readonly ChangeEntry[]): { loaded: number; rejected: number } {
    return this.changes.load(entries);
  }

  /** F6：置位 resume 停机核对（"有意图无回执"；零注入——只阻断，不进上下文）。 */
  setResumeHalt(detail: string): void {
    this.resumeHalt = detail;
  }

  /** F6：清除停机核对（人工核对完成后的出口）。 */
  clearResumeHalt(): void {
    this.resumeHalt = null;
  }
}
