import { conversationHistory } from './session-events.js';
                                                             
                                                            
                                                          
                                                           
import { BatchExecutor } from './commands/batch-executor.js';
import { CommandDispatch } from './commands/command-dispatch.js';
import { CommandExecutor } from './commands/command-executor.js';
import { ContextCompactor } from './context/context-compactor.js';
import { ContextPressure } from './context/context-pressure.js';
import { ContextReplay } from './context/context-replay.js';
import { DriverJournal } from './driver/journal.js';
import { DriverReport } from './driver/report.js';
import { DriverSession } from './driver/session.js';
import { DriverSettings } from './driver/settings.js';
import { TaskState, TurnState, StepState, DriverCounters, ConversationState, CommandState } from './driver/state.js';
import { FileBindings } from './context/file-bindings.js';
import { HistoryArchive } from './context/history-archive.js';
import { ModelStream } from './turn/model-stream.js';
import { NativeExecutor } from './commands/native-executor.js';
import { ObservationDelivery } from './turn/observation-delivery.js';
import { PeekExecutor } from './commands/peek-executor.js';
                                                                              
import { ReadPrefetch } from './context/read-prefetch.js';
import { RequestAssembly } from './context/request-assembly.js';
import { StepFeedback } from './turn/step-feedback.js';
import { RequestPipeline } from './turn/request-pipeline.js';
import { StepDecision } from './turn/step-decision.js';
import { StepContinuation } from './turn/step-continuation.js';
import { StepRunner } from './turn/step-runner.js';
             
              
             
                     
                     
                      
                               
import { TaskIntake } from './turn/task-intake.js';
import { ToolHints } from './commands/tool-hints.js';
import { TurnProgress } from './turn/turn-progress.js';
import { TurnRunner } from './turn/turn-runner.js';

// Route PTC audit events to their owning agent, including parallel sessions.
const DISPATCH_TARGETS = new WeakMap                            ();

/** 取某 agent 的派发账本目标（未知 agent = undefined，事件丢弃但不抛错）。 */
export function dispatchTargetOf(agent         )                                 {
  return typeof agent === 'object' && agent !== null ? DISPATCH_TARGETS.get(agent) : undefined;
}

// Public driver facade. All mutable dependencies are constructed once per session.

export class SingleStreamDriver {
           #env               ;
           #journal               ;
           #settings                ;
           #reporter              ;
           #archiveIndex                ;
           #intake            ;
           #runner            ;

  constructor(ports             , config                    , renderer                  , obs                    ) {
    const journal = new DriverJournal(ports.onWarning ?? (() => {}));
    const env = new DriverSession({ journal }, ports, config, path => prefetcher.noteFileMutation(path));
    const memory = new TaskState();
    const counters = new DriverCounters();
    const timeline = new ConversationState();
    const settings = new DriverSettings({ env, journal, memory, counters, timeline }, config, renderer, obs);
    const round = new TurnState();
    const frame = new StepState();
    const dispatch = new CommandState();

    // These are references to state, never a global service registry. Each
    // consumer declares the exact subset it may read in its own constructor.
    const session = { env, journal, settings, memory };
    const commands = { ...session, round, frame, dispatch };
    const request = { ...commands, counters, timeline };

    const assembly = new RequestAssembly({ ...commands, timeline });
    const reporter = new DriverReport({ ...session, round, counters, timeline, assembly });
    const archiveIndex = new HistoryArchive(session);
    const bindings = new FileBindings({ env, journal, settings, round, dispatch });
    const delivery = new ObservationDelivery({ ...session, frame, counters, dispatch });
    const prefetcher = new ReadPrefetch({ ...session, dispatch, bindings, delivery });
    const intake = new TaskIntake({ ...session, counters, timeline, dispatch, prefetcher });
    const pressure = new ContextPressure({ journal, settings, timeline });
    const replayLog = new ContextReplay({ journal, settings, memory, round, bindings, prefetcher, delivery });
    const compactor = new ContextCompactor({ ...request, pressure, archiveIndex, bindings, replayLog, delivery });

    const progressMeter = new TurnProgress({ ...session, round, dispatch });
    const batches = new BatchExecutor({ ...session, dispatch, prefetcher });
    const peeks = new PeekExecutor({ journal, settings, frame, counters, timeline, dispatch, bindings, delivery });
    const executor = new CommandExecutor({
      ...commands,
      archiveIndex,
      progressMeter,
      bindings,
      prefetcher,
      batches,
      peeks,
      delivery,
    });
    const dispatcher = new CommandDispatch({ ...commands, progressMeter, prefetcher, executor });
    const hints = new ToolHints({ env, settings, memory });
    const nativeCalls = new NativeExecutor({ ...session, counters, delivery });
    const upstream = new ModelStream({ ...request, dispatcher, hints, nativeCalls });
    const feedbackBuilder = new StepFeedback({
      journal,
      settings,
      memory,
      frame,
      counters,
      dispatch,
      reporter,
      delivery,
    });

    const requests = new RequestPipeline({
      env,
      journal,
      settings,
      counters,
      timeline,
      reporter,
      compactor,
      pressure,
      archiveIndex,
      progressMeter,
      assembly,
      hints,
      delivery,
    });
    const decision = new StepDecision({ env, journal, settings, round, frame, timeline, dispatch, progressMeter });
    const continuation = new StepContinuation({
      ...request,
      assembly,
      replayLog,
      prefetcher,
      delivery,
      feedbackBuilder,
    });
    const steps = new StepRunner({
      ...session,
      frame,
      round,
      counters,
      dispatch,
      compactor,
      progressMeter,
      upstream,
      dispatcher,
      prefetcher,
      peeks,
      requests,
      decision,
      continuation,
    });
    const runner = new TurnRunner({
      ...commands,
      timeline,
      reporter,
      compactor,
      archiveIndex,
      steps,
      dispatcher,
      assembly,
      replayLog,
      peeks,
      delivery,
    });

    this.#env = env;
    this.#journal = journal;
    this.#settings = settings;
    this.#reporter = reporter;
    this.#archiveIndex = archiveIndex;
    this.#intake = intake;
    this.#runner = runner;
  }

  /** 注入 ledger 通道（探针 C 定案的 plugin:tf-agent/* 落盘口；缺省只进内存 records）。 */
  attachLedger(sink            ) {
    this.#journal.attachLedger(sink);
  }

  /** 运行时模型路由切换（Agent.model.select 的落点）。 */
  applySelection(selection                                                                 ) {
    this.#settings.applySelection(selection);
  }

  /** v0.4.2：assistant 消息宿主来源的实时值（写入时取，不缓存；applySelection 后随动）。
   *  会话日志与请求装配共用；kind 固定 'model'。空串由 makeAssistantMessage 兜底为
   *  'unknown'（宿主校验拒绝空字符串）。 */
  modelSource() {
    return this.#settings.modelSource();
  }

  /** v0.4.2：运行时缓存口径快照（控制页/对账用）。口径与 dsh-llm Usage 一致：
   *  计费输入 = 未命中输入 + 缓存读 + 缓存写。适配器从未上报缓存字段（离线 mock /
   *  旧宿主）时 cacheHitRatio 为 null——不把缺数据渲染成 0%。
   *  v0.4.3（P0-7①）：cacheHitRatio 是 **diagnostic-only**（分母随总量压缩收缩，比值
   *  不可跨实验比较——升级清单 §0.5）；对账主口径是聚合三元组 providerInputSum / requests /
   *  resetCount，全部可从 request 记录外部复算（providerInputSum = Σ providerInputTokens，
   *  requests = request 记录数，resetCount = 最后一条记录的 resetSeq）。 */
  cacheStats() {
    return this.#reporter.cacheStats();
  }

  /** Agent 层接线：会话 id（请求路由 stamp）与任务 id（gate 凭据绑定）。 */
  setIdentity(sessionId                    , taskId        )       {
    if (this.#env.sessionId !== sessionId) {
      this.#archiveIndex.reset();
    }
    this.#env.sessionId = sessionId;
    this.#env.taskId = taskId;
  }

  /** Agent 构造完成后回填引用：工具批的 agent 字段（fs 工具 session 解析依赖）。 */
  setAgent(agent         )       {
    if (agent != null) this.#env.assertOpen();
    const previous = this.#env.agentRef;
    if (previous && typeof previous === 'object' && DISPATCH_TARGETS.get(previous) === this) {
      DISPATCH_TARGETS.delete(previous);
    }
    this.#env.agentRef = agent;
    // 0.5.2（审计 M4）：登记 agent → 驱动器，供 tf-code 子调用审计按会话路由。
    if (typeof agent === 'object' && agent !== null) DISPATCH_TARGETS.set(agent, this);
  }

  /** K2：回填会话工作区（tf-code resolve 透传用；factory 在 createDriver 闭包里解析）。
   *  未显式配置 projectDir 时，文件根/回执/版本守卫也随会话工作区，而不是进程 cwd
   *  （桌面端进程 cwd 是 DSH profile 目录，不能让 profile 里的同名文件污染工作区守卫）。 */
  setSessionCwd(cwd                    ) {
    this.#env.setSessionCwd(cwd);
  }

  /** 0.5.2：回填 PTC 运行时描述符（装配层在 createCodeExecutor 构造时取得）。 */
  setPtcDescriptor(descriptor                                  ) {
    this.#settings.setPtcDescriptor(descriptor);
  }

  /** F6：置位 resume 停机核对（"有意图无回执"；零注入——只阻断，不进上下文）。 */
  setResumeHalt(detail        ) {
    this.#env.setResumeHalt(detail);
  }

  /** F6：清除停机核对（人工核对完成后的出口）。 */
  clearResumeHalt() {
    this.#env.clearResumeHalt();
  }

  /** 预检查通道可用性，调用返回的 apply 后才在下一任务边界切换。 */
  prepareChannel(channel           ) {
    return this.#settings.prepareChannel(channel);
  }

  setChannel(channel           ) {
    return this.#settings.setChannel(channel);
  }

  /** 会话级档位切换（只改数值，不换前缀不换基）。排队到任务边界生效。 */
  setTier(tier        ) {
    return this.#settings.setTier(tier);
  }

  /** 运行期生效上限（控制栏/状态面/`limits` 子命令读取同一份投影）。 */
  limitsSnapshot() {
    return this.#settings.limitsSnapshot();
  }

  /**
   * 0.5.4-P8（H1-②）：归一后的 tf-code 内环配置（装配层 createCodeExecutor 每次运行
   * 经 currentDriverRef 现取——disabled 时执行器走零代码路径，逐字节现状）。
   */
  codeLoopConfig() {
    return this.#settings.codeLoopConfig();
  }

  /**
   * P8-r1（S1）：内环安全面的装配取值（allowSensitivePaths 与 tf-read/tf-call 同一字段，
   * 现取——控制面板/装配改动即时生效，不缓存）。
   */
  codeLoopSecurity() {
    return this.#settings.codeLoopSecurity();
  }

  /** P8-r1（S1）：内环策略拒绝台账（密钥路径闸命中；失败可见且可复核，不静默）。 */
  writeCodeLoopPolicy(event                                              ) {
    this.#settings.writeCodeLoopPolicy(event);
  }

  /**
   * 会话级上限调整（0.5.2）。允许任意 ≥0 的整数：插件不再预设装配上限，
   * 因此不存在"超过装配上限"的拒绝；0 = 该会话不限制。
   * 返回被接受/忽略的键，调用方据此展示（不静默）。
   */
  setLimits(patch         , options                        = {}) {
    return this.#settings.setLimits(patch, options);
  }

  /**
   * 会话级预算调整（§4.6 runtime.setBudget；0.5.2 起等价于 setLimits）。
   * maxSteps/maxInputTokens 两旋钮；undefined = 不改；0 = 不限制。
   * 保留旧方法名与返回形状（桌面页/CLI 已在用）。
   */
  setBudget(budget                                                ) {
    return this.#settings.setBudget(budget);
  }

  /** 兼容旧模式名，同时提交通道与档位变更。 */
  setMode(mode        ) {
    return this.#settings.setMode(mode);
  }

  /** 生效的双旋钮值（任务指令 > 用户上限 > 0=不限制；§4.6）。 */
  effectiveLimits() {
    return this.#settings.effectiveLimits();
  }

  /** 控制栏展示运行时生效值，零上限表示不限制。 */
  effectiveParams() {
    return this.#settings.effectiveParams();
  }

  /** S5 快照贡献端口（apply() 注入；代码通道的状态摘要注入通道，U10 探针面）。 */
  setRuntimeContextPort(port                        ) {
    this.#reporter.setRuntimeContextPort(port);
  }

  /** 当前语义状态摘要行（控制页 / S5 贡献共用同一投影；无计划时 null）。 */
  stateDigestLine() {
    return this.#reporter.stateDigestLine();
  }

  /** 释放调度路由和 PTC 状态，重复调用共享同一清理过程。 */
  dispose() {
    this.setAgent(undefined);
    return this.#env.dispose();
  }

  #restoredConversation = false;

  restoreContext(seed                    , session          )       {
    this.#reporter.restoreContext(seed);
    if (!seed.length || !session || this.#restoredConversation || this.#settings.renderer.appendBlockCount) return;
    // Restore only in the new driver's renderer. Never append to the host
    // log, enqueue an old task or execute a tool while opening a session.
    let history;
    try {
      history = conversationHistory(session);
    } catch {
      // A projection failure must not prevent the user from opening the log.
      this.#journal.warn('无法读取宿主当前可见的历史消息，保留原会话记录');
      return;
    }
    if (!history.length) return;
    for (const message of history) this.#settings.renderer.appendHistory(message);
    this.#restoredConversation = true;
    this.#env.ports.continuity?.restoredConversation?.();
  }

  // Host maintenance runs while the driver is idle. Project before dropping
  // anything so a failed host read leaves the previous renderer intact.
  refreshConversation(session         )       {
    const history = conversationHistory(session);
    this.#runner.replaceHistory(history);
    this.#restoredConversation = true;
    this.#env.ports.continuity?.restoredConversation?.();
  }

  runtimeStatus() {
    return this.#reporter.runtimeStatus();
  }

  /** F7：按句柄取回观测原文（段边界丢弃的旧段原文、命令产出等）；未知句柄返回 null。
   *  只读通道，不进上下文——供排障/回取与评测断言使用。 */
  peekHandle(handle        , fromLine = 1, toLine = Number.MAX_SAFE_INTEGER) {
    return this.#reporter.peekHandle(handle, fromLine, toLine);
  }

  /** v0.4.0（P5）：当前冻结工具面的工具名（tf-code 全绑定生成用）。无面 = 空数组（0.3.x 行为）。 */
  surfaceNames() {
    return this.#reporter.surfaceNames();
  }

  /** 0.6.0（RA-1）：最近一次成功投影的 AssemblyPlan（dry-run 对账用；null = 尚未投影）。
   *  返回不可变快照语义：调用方只读，不得改写（内部对象不对外暴露写路径）。 */
  lastAssemblyPlan() {
    return this.#reporter.lastAssemblyPlan();
  }

  /** 0.6.0（RA-1）：dry-run —— 用当前状态投影一次但不发送、不改变任何状态。
   *  与真实请求逐字段 diff 用它（同一状态两次投影必须逐字节一致）。 */
  assemblyDryRun() {
    return this.#reporter.assemblyDryRun();
  }

  /** 0.6.0（RA-3）：工具名可达性（声明面之外的按名调用仍应可用）。 */
  toolReachable(name        ) {
    return this.#reporter.toolReachable(name);
  }

  /** Agent 作用域的工具执行器重绑（桌面端 preset 层）：
   *  web/desktop 组合把 tool-fs/tool-pwsh 从宿主平面挪进 agent preset 层（standard.patch.yml），
   *  entry 根 ctx 的 tools 服务解析不到 write/edit/bash → "unknown tool"。
   *  setup（preset 绑定）完成后用 agentCtx 的 tools 服务重绑；headless 回退根服务不变。 */
  setToolsExecutor(execute                                                             ) {
    this.#env.setToolsExecutor(execute);
  }

  snapshot() {
    return this.#reporter.snapshot();
  }

  /** 兼容旧版请求记录，当前固定为 normal。 */
  budgetLevel() {
    return this.#reporter.budgetLevel();
  }

  /** 任务级花费（严格口径：input + output + 注入折算；观测告警与报表用，不含 cacheRead）。 */
  taskSpentTokens() {
    return this.#reporter.taskSpentTokens();
  }

  /** 记录原始正文和媒体，读取结构化任务参数，等待 runTurn 发出请求。 */
  pushUserTask(text        , message          ) {
    this.#env.assertOpen();
    const started = performance.now();
    this.#intake.pushUserTask(text, message);
    this.#env.diagnostics.intake(performance.now() - started);
  }

  noteStartup(profile                                                 )       {
    this.#env.diagnostics.startup = profile;
  }

  bindInbox(inbox                                               )       {
    this.#env.inbox = inbox;
  }

  get nextTurnNumber()         { return this.#env.turnNumber + 1; }

  /** 运行中回合的 steer 入口（修复限制 2）：下一请求装配时进追加区（对齐内建
   *  "注入运行中回合的下一步"）；流内不打断的前提不变——当前流跑完才装配。 */
  pushSteer(text        , message          ) {
    this.#env.assertOpen();
    this.#env.pushSteer(text, message);
  }

  /** 尚未消费（未进装配历史）的 steer 的原始消息（Agent.inbox.nextStep 的如实暴露面）。 */
  get pendingSteerMessages() {
    return this.#env.pendingSteerMessages;
  }

  /** 仅恢复历史结束标记用于展示，避免旧命令占用 ID 或在新回合重复执行。 */
  rehydrateRecords(records                                                )                                       {
    return this.#journal.rehydrateRecords(records);
  }

  /** 外部取消（Agent.cancel 的入口）：中断当前流与在途请求，并 abort 回合 signal
   *  （K4：取消传导到工具派发与 tf-code runtime；abort 后由 drain 等待在途清理再收束）。 */
  cancel(reason         , options                          ) {
    this.#env.cancel(reason, options);
  }

  /** 跑一个回合（从当前装配历史到 FINISH/blocked）。异常一律上抛（fail-open，红线 5）。 */
  runTurn() {
    return this.#runner.runTurn();
  }

  loadChangeReceipts(entries                        ) {
    return this.#env.loadChangeReceipts(entries);
  }

  /** b 通道：子调用审计的私有 ledger 写入口（装配层在 driver 建好后挂接 dispatchWriter）。 */
  writeDispatchLedger(event                  ) {
    this.#journal.writeDispatchLedger(event);
  }
}

export {
  DEFAULT_SEGMENT_MAX_CHARS,
  DEFAULT_STALL_GUARD,
  STEP_PROSE_COMMIT_LIMIT,
  MAX_TRUNCATION_RETRIES,
  DSML_RUNAWAY_ABORT_CHARS,
  DSML_RUNAWAY_NUDGE,
  MAX_PREFIX_AUTO_CONTINUES,
  DEFAULT_PEEK_ANCHOR_EVERY,
  DURABLE_TAIL_PREFIXES,
  parsePlanItems,
  planActiveDuplicates,
} from './driver/policy.js';
                                                        
