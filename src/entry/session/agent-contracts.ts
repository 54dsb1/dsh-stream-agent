import type { FileLedgerFallback } from '../json-persistence.ts';
import type { SingleStreamDriver } from '../single-stream-driver.ts';
import type { StreamLoopAgent } from '../stream-agent.ts';

// Public duck-typed host contracts. No host runtime imports.
export interface SessionsServiceLike {
  /** 0.2.x：prepare(sessionId, opts)；0.3.0：prepare(sessionData, { mode })。
   *  运行期按调用方是否提供 SessionData 分派。 */
  prepare(input: unknown, opts?: unknown): unknown;
  enter?(session: unknown): () => void;
  announce?(session: unknown): void;
}

/**
 * 0.3.0 宿主 SessionData 面（@deepseek-ai/dsh-session-data 的 duck-type 子集）。
 * 会话日志与写句柄由 SessionData 持有；Session 由 sessions.prepare(data, {mode}) 构造。
 */
export interface SessionDataLike {
  readonly header?: unknown;
  readonly seq?: number;
  readonly inheritedEventCount?: number;
  snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): readonly unknown[];
  append?(events: readonly unknown[]): void;
  flush?(): Promise<void>;
  close?(): Promise<void>;
}

/** 0.3.0 ctx.sessionData 服务面（PersistedSessionDataService / MemorySessionDataService）。 */
export interface SessionDataServiceLike {
  create?(
    id: string,
    meta?: unknown,
    options?: {
      seed?: readonly unknown[];
      inheritedEventCount?: number;
      parentSource?: unknown;
      signal?: AbortSignal;
    },
  ): Promise<SessionDataLike>;
  open?(id: string, options: { mode: 'write'; signal?: AbortSignal }): Promise<SessionDataLike>;
}

export interface AgentsRegistryLike {
  enter?(agent: unknown, owner: unknown): () => void;
  announce?(agent: unknown, source: string, signal?: AbortSignal): Promise<void>;
}

export interface AgentOptionsLike {
  provider?: string;
  model?: string;
  reasoningEffort?: string;
  maxTokens?: number;
}

export interface StoredSessionHandle {
  close(): Promise<void>;
  append?(events: readonly unknown[]): Promise<void>;
  read?(from: number): Promise<{ events: readonly unknown[]; eventState?: unknown }>;
  header?: unknown;
  inheritedEventCount?: number;
}

export interface SessionPersistenceLike {
  create(header: unknown, opts?: { inheritedEventCount?: number; signal?: AbortSignal }): Promise<StoredSessionHandle>;
  open(id: string, mode: string, opts?: { signal?: AbortSignal }): Promise<StoredSessionHandle>;
}

export interface StreamAgentFactoryDeps {
  pluginSetupMs?: number;
  /** 宿主 ctx（duck-type：sessions / agents / get() 服务读取） */
  ctx: {
    sessions?: SessionsServiceLike;
    agents?: AgentsRegistryLike;
    get?(service: string): unknown;
    effect?(fn: () => () => void, name?: string): unknown;
  };
  /** 0.3.0+：带 sessionData 授权的 agent 作用域父 ctx（apply 经 ctx.inject 建立；0.2.x 返回 undefined）。 */
  resolveScopeCtx?(): Promise<unknown | undefined>;
  /** 每次 agent 创建时构造驱动器（session 已就绪；依赖注入点：离线注 mock 流，宿主注 ctx.llm.stream） */
  createDriver(agent: { sessionId: string; agentOptions: AgentOptionsLike; session: unknown }): {
    driver: SingleStreamDriver;
  };
  /** 修复限制 3：宿主 sessionPersistence 缺位时的本地 JSONL 持久化工厂。
   *  缺省 = 不降级（create 不落盘、resume 报结构化错误——v0.1 行为）。 */
  createFallbackPersistence?(sessionId: string): SessionPersistenceLike | undefined;
  /** 修复限制 4：bundle 形态 plugin record 通道不可达时的本地文件台账工厂。
   *  缺省 = 降级易失内存台账（v0.1 行为）。 */
  fallbackLedger?(sessionId: string): FileLedgerFallback | undefined;
  onWarning?: (message: string, detail?: unknown) => void;
}

export interface CreateAgentOptionsLike {
  sessionId: string;
  parentAgent?: unknown;
  meta?: unknown;
  seed?: readonly unknown[];
  inheritedEventCount?: number;
  /** 0.3.0 fork 形态 create：父会话身份与共享前缀长度（存储收到完整子日志）。 */
  parentSource?: { sessionId: string; endSeq: number };
  agentOptions?: AgentOptionsLike;
  signal?: AbortSignal;
  setup?: (agentCtx: unknown, agent: StreamLoopAgent) => unknown;
}

export interface ResumeAgentOptionsLike {
  resumeSessionId: string;
  parentAgent?: unknown;
  agentOptions?: AgentOptionsLike;
  signal?: AbortSignal;
  setup?: (agentCtx: unknown, agent: StreamLoopAgent) => unknown;
}

/** 0.3.0 AgentFactory.createFromData 的选项子集（data 由调用方/Registry 移交）。 */
export interface CreateAgentFromDataOptionsLike {
  mode: 'create' | 'restore';
  agentOptions?: AgentOptionsLike;
  signal?: AbortSignal;
  setup?: (agentCtx: unknown, agent: StreamLoopAgent) => unknown;
}

/** 0.4.0 宿主 AgentFactory.start 的请求形状（create/data/resume 三态合一）。 */
export type AgentStartRequestLike =
  | {
      kind: 'create';
      sessionId: string;
      meta?: unknown;
      seed?: readonly unknown[];
      inheritedEventCount?: number;
      parentSource?: { sessionId: string; endSeq: number };
      agentOptions?: AgentOptionsLike;
      signal?: AbortSignal;
      setup?: (agentCtx: unknown, agent: StreamLoopAgent) => unknown;
    }
  | {
      kind: 'resume';
      sessionId: string;
      agentOptions?: AgentOptionsLike;
      signal?: AbortSignal;
      setup?: (agentCtx: unknown, agent: StreamLoopAgent) => unknown;
    }
  | {
      kind: 'data';
      data: SessionDataLike;
      agentOptions?: AgentOptionsLike;
      signal?: AbortSignal;
      setup?: (agentCtx: unknown, agent: StreamLoopAgent) => unknown;
    };

export interface AgentHandleLike {
  agent: StreamLoopAgent;
  dispose(): Promise<void>;
}

export interface DshScopeLike {
  scopeTarget?(base: unknown, key: unknown): unknown;
  createScope(
    ctx: unknown,
    key: unknown,
    options?: { parent?: unknown },
  ): {
    ctx: unknown;
    rawDispose(): void | Promise<void>;
    dispose(): Promise<void>;
  };
}

export interface StreamAgentFactory {
  /** 0.4.0 宿主 AgentRegistry 唯一调用的入口：create/data/resume 统一分派。 */
  start(ownerCtx: unknown, request: AgentStartRequestLike): Promise<AgentHandleLike>;
  createAgent(ownerCtx: unknown, options: CreateAgentOptionsLike): Promise<AgentHandleLike>;
  resume(ownerCtx: unknown, options: ResumeAgentOptionsLike): Promise<AgentHandleLike>;
  /** 0.3.0：会话 fork/导入把已取得的可写 SessionData 交给工厂（AgentFactory 新增方法）。 */
  createFromData(
    ownerCtx: unknown,
    data: SessionDataLike,
    options: CreateAgentFromDataOptionsLike,
  ): Promise<AgentHandleLike>;
}

export type LaunchRequest =
  | ({ kind: 'create' } & CreateAgentOptionsLike)
  | ({ kind: 'resume' } & ResumeAgentOptionsLike)
  | ({ kind: 'data'; data: SessionDataLike } & CreateAgentFromDataOptionsLike);
