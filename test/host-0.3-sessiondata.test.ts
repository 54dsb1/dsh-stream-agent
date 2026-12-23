// test/host-0.3-sessiondata.test.ts —— 0.3.0-alpha.1 宿主一致性回归
//
// 0.3.0 架构变更（deepseek-harness dsh-v0.3.0-alpha.1）：
//   · 会话创建：ctx.sessionData.create/open 取得 SessionData → ctx.sessions.prepare(data, {mode})
//   · Session 构造在内存中补 session/end-seed → 进入/公告前必须 data.flush()
//   · agent-loop 的 createAgent/resume 私有化，统一经 ctx.agents.create/resume → setFactory 仍在
//
// 本文件用按宿主源码同形的 fake sessionData 复核插件的两条新路径：
//   1. create：sessionData.create → prepare(data,{mode:'create'}) → flush → enter/announce
//   2. resume：sessionData.open({mode:'write'}) → prepare(data,{mode:'restore'}) → flush
// 并断言旧 sessionPersistence 通道不被触碰。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  SingleStreamDriver,
  createStreamAgentFactory,
  createSessionEventWriter,
  detectCodeChannelSource,
  installReadOnlyConcurrency,
  normalizeStreamShim,
} from '../src/entry/loop.ts';
import { ToolSurfaceHolder } from '../src/entry/tool-surface.ts';
import { createMockModel } from '../src/entry/mock-provider.ts';

interface FakeEvent {
  type: string;
  data: unknown;
  opts?: unknown;
}

interface FakeData {
  header: { id: string };
  events: FakeEvent[];
  readonly seq: number;
  flushed: number;
  closed: boolean;
  snapshotEvents(fromSeq?: number): readonly FakeEvent[];
  append(events: readonly FakeEvent[]): void;
  flush(): Promise<void>;
  close(): Promise<void>;
}

function makeData(id: string, seed: FakeEvent[] = [], inheritedEventCount = 0): FakeData {
  const events = [...seed];
  return {
    header: { id },
    events,
    inheritedEventCount,
    get seq() {
      return events.length;
    },
    flushed: 0,
    closed: false,
    snapshotEvents(fromSeq = 0) {
      return events.slice(fromSeq);
    },
    append(appended) {
      events.push(...appended);
    },
    async flush() {
      this.flushed += 1;
    },
    async close() {
      this.closed = true;
    },
  } as FakeData & { inheritedEventCount: number };
}

function sessionFromData(data: FakeData) {
  return {
    id: data.header.id,
    header: data.header,
    get seq() {
      return data.events.length;
    },
    append(type: string, payload: unknown, opts?: unknown) {
      const event = { type, data: payload, opts };
      data.events.push(event);
      return { seq: data.events.length - 1 };
    },
    snapshotEvents(fromSeq = 0) {
      return data.events.slice(fromSeq);
    },
  };
}

function createHost0_3() {
  const calls = {
    created: 0,
    opened: 0,
    prepared: [] as Array<{ data: FakeData; mode: string }>,
    flushed: [] as FakeData[],
    enteredSession: 0,
    announcedSession: 0,
    enteredAgent: 0,
    announcedAgent: 0,
    legacyPersistence: 0,
    destroyed: [] as FakeData[],
    lastCreateOptions: undefined as { seed?: readonly FakeEvent[]; inheritedEventCount?: number; parentSource?: { sessionId: string; endSeq: number } } | undefined,
  };
  const created: FakeData[] = [];

  const sessionData = {
    async create(id: string, meta: unknown, options?: { seed?: readonly FakeEvent[]; inheritedEventCount?: number; parentSource?: { sessionId: string; endSeq: number } }) {
      calls.created += 1;
      calls.lastCreateOptions = options;
      const data = makeData(id, [...(options?.seed ?? [])], options?.inheritedEventCount ?? 0);
      created.push(data);
      return data;
    },
    async open(id: string, options: { mode: string }) {
      calls.opened += 1;
      assert.equal(options.mode, 'write', '0.3.0 resume 必须以写模式打开');
      const data = makeData(id, [
        { type: 'session/start', data: { id } },
        { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] }, opts: { surfaceOp: 'append' } },
      ]);
      created.push(data);
      return data;
    },
  };

  const sessions = {
    prepare(input: unknown, options?: { mode?: string }) {
      assert.ok(input !== null && typeof input === 'object', '0.3.0 prepare 必须收到 SessionData');
      calls.prepared.push({ data: input as FakeData, mode: options?.mode ?? '' });
      return sessionFromData(input as FakeData);
    },
    enter() {
      calls.enteredSession += 1;
      return () => {};
    },
    announce() {
      calls.announcedSession += 1;
    },
  };

  const agents = {
    setFactory() {
      return () => {};
    },
    enter() {
      calls.enteredAgent += 1;
      return () => {};
    },
    async announce() {
      calls.announcedAgent += 1;
    },
  };

  const persistence = {
    // 只作为“后端已挂载”的探测点；0.3.0 路径由 sessionData.open 内部消费它。
    async open() {
      calls.legacyPersistence += 1;
      throw new Error('legacy sessionPersistence.open must not be called directly under 0.3.0 sessionData');
    },
    async create() {
      calls.legacyPersistence += 1;
      throw new Error('legacy sessionPersistence.create must not be used under 0.3.0 sessionData');
    },
  };

  const ctx = {
    sessions,
    agents,
    get(service: string) {
      if (service === 'sessionData') return sessionData;
      if (service === 'sessionPersistence') return persistence;
      return undefined;
    },
  };

  return { ctx, calls, created };
}

function createFactory(ctx: unknown, warnings: string[] = []) {
  // 本文件不驱动模型；借用现成剧本满足 mock-provider 的 fail-fast 校验。
  const scenario = JSON.parse(readFileSync(join(import.meta.dirname, 'scenarios', '5-file-basic.json'), 'utf8'));
  const model = createMockModel({ scenarios: [scenario], provider: 'mock' });
  return createStreamAgentFactory({
    ctx: ctx as never,
    onWarning: (message) => { warnings.push(message); },
    createDriver({ session }) {
      return {
        driver: new SingleStreamDriver(
          {
            stream: (options) => normalizeStreamShim(model.adapter.stream({
              provider: options.provider,
              model: options.model,
              messages: options.messages,
              signal: options.signal,
            })),
            executeTools: async () => ({ results: [] }),
            events: createSessionEventWriter(session),
          },
          { provider: 'mock', model: 'mock-scenario', streamIdleTimeoutMs: 5_000 },
        ),
      };
    },
  });
}

describe('0.3.0 宿主：SessionData 会话创建/恢复', () => {
  it('C0.3.1 createAgent：sessionData.create → prepare(data, create) → flush → 双公告 → dispose 关闭数据', async () => {
    const { ctx, calls, created } = createHost0_3();
    const factory = createFactory(ctx);
    const sessionId = `s-${randomUUID()}`;

    const handle = await factory.createAgent(ctx, {
      sessionId,
      meta: { cwd: '/tmp/0.3' },
      seed: [{ type: 'session/start', data: { id: sessionId } }],
      inheritedEventCount: 1,
      parentSource: { sessionId: 'parent-1', endSeq: 1 },
      agentOptions: { provider: 'mock', model: 'mock-scenario' },
    });

    assert.equal(calls.created, 1, 'sessionData.create 应调用一次');
    assert.equal(calls.legacyPersistence, 0, '不得触碰旧 sessionPersistence');
    assert.deepEqual(calls.lastCreateOptions?.parentSource, { sessionId: 'parent-1', endSeq: 1 }, 'fork 形态 parentSource 必须转交 SessionData');
    assert.equal(calls.prepared.length, 1);
    assert.equal(calls.prepared[0].mode, 'create', 'prepare mode 必须是 create');
    assert.equal(calls.prepared[0].data, created[0], 'prepare 必须收到同一 SessionData');
    assert.equal(created[0].flushed, 1, 'enter/announce 前必须 flush 一次');
    assert.equal(calls.enteredSession, 1);
    assert.equal(calls.announcedSession, 1);
    assert.equal(calls.enteredAgent, 1);
    assert.equal(calls.announcedAgent, 1);

    await handle.dispose();
    assert.equal(created[0].closed, true, 'dispose 必须关闭 SessionData 写句柄');
  });

  it('C0.3.2 resume：sessionData.open(write) → prepare(data, restore) → flush；dispose 关闭数据', async () => {
    const { ctx, calls, created } = createHost0_3();
    const factory = createFactory(ctx);
    const sessionId = `s-${randomUUID()}`;

    const handle = await factory.resume(ctx, {
      resumeSessionId: sessionId,
      agentOptions: { provider: 'mock', model: 'mock-scenario' },
    });

    assert.equal(calls.opened, 1, 'sessionData.open 应调用一次');
    assert.equal(calls.created, 0, 'resume 不得走 create');
    assert.equal(calls.legacyPersistence, 0, '不得触碰旧 sessionPersistence');
    assert.equal(calls.prepared.length, 1);
    assert.equal(calls.prepared[0].mode, 'restore', 'prepare mode 必须是 restore');
    assert.equal(created[0].flushed, 1, 'restore 后必须 flush（end-seed 落盘）');
    assert.equal(calls.enteredSession, 1);
    assert.equal(calls.announcedAgent, 1);

    await handle.dispose();
    assert.equal(created[0].closed, true);
  });

  it('C0.3.3 createFromData：移交的 SessionData 直接 prepare(mode) 并接管关闭', async () => {
    const { ctx, calls } = createHost0_3();
    const factory = createFactory(ctx);
    const sessionId = `s-${randomUUID()}`;
    const data = makeData(sessionId, [
      { type: 'session/start', data: { id: sessionId } },
      { type: 'session/end-seed', data: {} },
    ]);

    const handle = await factory.createFromData(ctx, data, {
      mode: 'create',
      agentOptions: { provider: 'mock', model: 'mock-scenario' },
    });

    assert.equal(calls.created, 0, 'createFromData 不得再调用 sessionData.create');
    assert.equal(calls.prepared.length, 1);
    assert.equal(calls.prepared[0].data, data);
    assert.equal(calls.prepared[0].mode, 'create');
    assert.equal(calls.announcedAgent, 1);

    await handle.dispose();
    assert.equal(data.closed, true, 'createFromData 的 data 由工厂接管并在 dispose 关闭');
  });

  it('C0.4.1 start(create)：0.4.0 宿主统一 factory.start 入口路由到 createAgent', async () => {
    const { ctx, calls, created } = createHost0_3();
    const factory = createFactory(ctx);
    const sessionId = `s-${randomUUID()}`;
    const handle = await factory.start(ctx, {
      kind: 'create',
      sessionId,
      meta: { cwd: '/tmp/0.4' },
      agentOptions: { provider: 'mock', model: 'mock-scenario' },
    });
    assert.equal(calls.created, 1, 'start(kind=create) 必须经 sessionData.create');
    assert.equal(calls.prepared.length, 1);
    assert.equal(calls.prepared[0].mode, 'create');
    assert.equal(calls.announcedAgent, 1);
    await handle.dispose();
    assert.equal(created[0].closed, true);
  });

  it('C0.4.2 start(resume)：0.4.0 的 sessionId 映射为 resumeSessionId', async () => {
    const { ctx, calls, created } = createHost0_3();
    const factory = createFactory(ctx);
    const sessionId = `s-${randomUUID()}`;
    const handle = await factory.start(ctx, {
      kind: 'resume',
      sessionId,
      agentOptions: { provider: 'mock', model: 'mock-scenario' },
    });
    assert.equal(calls.opened, 1, 'start(kind=resume) 必须经 sessionData.open');
    assert.equal(calls.created, 0);
    assert.equal(calls.prepared[0].mode, 'restore');
    assert.equal(calls.announcedAgent, 1);
    await handle.dispose();
    assert.equal(created[0].closed, true);
  });

  it('C0.4.3 start(data)：0.4.0 的移交数据直接 createFromData，不重复创建', async () => {
    const { ctx, calls } = createHost0_3();
    const factory = createFactory(ctx);
    const sessionId = `s-${randomUUID()}`;
    const data = makeData(sessionId, [
      { type: 'session/start', data: { id: sessionId } },
      { type: 'session/end-seed', data: {} },
    ]);
    const handle = await factory.start(ctx, {
      kind: 'data',
      data,
      agentOptions: { provider: 'mock', model: 'mock-scenario' },
    });
    assert.equal(calls.created, 0, 'start(kind=data) 不得再创建 SessionData');
    assert.equal(calls.prepared.length, 1);
    assert.equal(calls.prepared[0].data, data);
    assert.equal(calls.prepared[0].mode, 'create');
    assert.equal(calls.announcedAgent, 1);
    await handle.dispose();
    assert.equal(data.closed, true);
  });
});

describe('0.3.0 宿主：工具面（resolve/schemas → getAll）', () => {
  it('C0.3.4 ToolSurfaceHolder 从 getAll(agent) 冻结工具面与原生 schema', async () => {
    const tools = {
      getAll() {
        return [
          { name: 'read', description: 'read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
          { name: 'run_code', description: 'run a program', parameters: { type: 'object', properties: {} } },
        ];
      },
    };
    const surface = new ToolSurfaceHolder(tools, { policy: 'reserved-only', profile: 'full', nativeTools: true });
    assert.equal(surface.hasService, true, '0.3.0 getAll 必须被视为已接服务面');
    const frozen = await surface.resolve({ agent: { id: 'agent-1' } });
    assert.ok(frozen !== undefined);
    assert.deepEqual(frozen.names, ['read', 'run_code']);
    assert.deepEqual(frozen.schemas.map((s) => s.name), ['read', 'run_code']);
    assert.equal(surface.validateCallName('read'), null, '工具面内工具应通过 tf-call 校验');
    assert.match(surface.validateCallName('reed') ?? '', /unknown-tool/);
    assert.equal(detectCodeChannelSource(tools, undefined), 'preset', 'getAll 出现 run_code = PTC preset 在位');
  });

  it('C0.3.5 旧 resolve/schemas 路径仍优先（2.x 回归）', async () => {
    const legacyTools = {
      async resolve() {
        return { ok: true };
      },
      schemas() {
        return [{ name: 'grep', description: 'search', parameters: { type: 'object', properties: {} } }];
      },
      getAll() {
        return [{ name: 'should-not-win' }];
      },
    };
    const surface = new ToolSurfaceHolder(legacyTools, { policy: 'reserved-only', profile: 'full', nativeTools: true });
    const frozen = await surface.resolve({ agent: {} });
    assert.deepEqual(frozen?.names, ['grep']);
  });

  it('C0.3.6 只读并发标记：0.3.0 已原生声明 → 无需补丁且不告警', () => {
    const tools = {
      getAll() {
        return [
          { name: 'glob', isConcurrencySafe: () => true },
          { name: 'grep', isConcurrencySafe: () => true },
        ];
      },
    };
    assert.deepEqual(installReadOnlyConcurrency(tools, ['glob', 'grep']), [], '无需补丁 = 空列表');
    const needsPatch = { getAll: () => [{ name: 'glob' }] };
    assert.equal(installReadOnlyConcurrency(needsPatch, ['glob']), null, '0.3.0 无 executable 且未声明 → 明确不可安装');
  });
});
