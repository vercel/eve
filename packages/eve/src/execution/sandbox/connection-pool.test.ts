import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import { AuthKey, SandboxKey, SessionIdKey, type Session } from "#context/keys.js";
import { withContextScope } from "#context/run-step.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { shutdownActiveSandboxConnections } from "#execution/sandbox/active-connections.js";
import {
  withSandboxConnectionDisposal,
  withSandboxConnectionPooling,
} from "#execution/sandbox/connection-disposal.js";
import {
  SandboxConnectionPool,
  sandboxConnectionPool,
} from "#execution/sandbox/connection-pool.js";
import { ensureSandboxAccess } from "#execution/sandbox/ensure.js";
import type { HarnessSessionBase } from "#harness/types.js";
import { mockSandbox } from "#internal/testing/mocks/mock-sandbox.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { RuntimeSandboxRegistry } from "#runtime/sandbox/registry.js";
import { ChannelKey, SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import { defineSandbox } from "#public/definitions/sandbox.js";
import { defineSandboxProvider } from "#sandbox/provider.js";
import type { SandboxConnection } from "#sandbox/provider.js";
import type { SandboxState } from "#sandbox/state.js";

vi.mock("#runtime/sandbox/prepared-artifacts.js", () => ({
  loadSandboxPreparedArtifact: vi.fn(async () => null),
}));

function createTestSandboxProvider(
  options: {
    readonly closable?: boolean;
    readonly failRun?: () => Error | undefined;
    readonly idleTimeoutMs?: number;
    readonly isReusable?: () => boolean;
    readonly poolable?: boolean;
  } = {},
) {
  const closable = options.closable ?? true;
  const poolable = options.poolable ?? true;
  const disposeSpy = vi.fn(async () => {});
  const closeSpy = vi.fn(async () => {});
  const stopSpy = vi.fn(async () => {});
  const onSessionEnd = vi.fn(async () => {});
  const onSessionIdle = vi.fn(async () => {});
  const startSpy = vi.fn();
  const resumeSpy = vi.fn();

  function makeConnection(): SandboxConnection {
    if (!closable) {
      const base = mockSandbox({ stop: stopSpy }).connection;
      return poolable
        ? withSandboxConnectionPooling(base, {
            isReusable: options.isReusable,
            reopen: () => base,
          })
        : base;
    }
    const health = { ok: true };
    const createScoped = (): SandboxConnection => {
      let disposed = false;
      const { connection } = mockSandbox({ stop: stopSpy });
      const checkScope = () => {
        if (disposed) {
          throw new Error(
            "This sandbox handle belongs to a finished execution scope. Call ctx.getSandbox() in the current scope.",
          );
        }
      };
      const scoped: SandboxConnection = {
        ...connection,
        close: closeSpy,
        spawn: async (spawnOptions) => {
          checkScope();
          const failure = options.failRun?.();
          if (failure !== undefined) {
            health.ok = false;
            throw failure;
          }
          return await connection.spawn(spawnOptions);
        },
      };
      return withSandboxConnectionDisposal(
        scoped,
        async () => {
          disposed = true;
          await disposeSpy();
          await closeSpy();
        },
        poolable
          ? {
              isReusable: () => health.ok && options.isReusable?.() !== false,
              reopen: () => createScoped(),
            }
          : undefined,
      );
    };
    return createScoped();
  }

  const provider = defineSandboxProvider({
    name: "test-pooled",
    environment: () => ({
      onSessionEnd,
      ...(options.idleTimeoutMs !== undefined && { onSessionIdle }),
      prepare: async () => null,
      resume: async (_ctx, _artifact, state) => {
        resumeSpy(state);
        return makeConnection();
      },
      start: async (ctx) => {
        startSpy(ctx.session.id);
        return { connection: makeConnection(), state: { key: ctx.session.id } };
      },
    }),
  });

  const environment = provider.environment(
    options.idleTimeoutMs === undefined ? undefined : { idleTimeoutMs: options.idleTimeoutMs },
  );
  const selector = defineSandbox(async () => await environment.open());
  const registry: RuntimeSandboxRegistry = {
    sandbox: {
      definition: {
        environment,
        kind: "independent",
        logicalPath: "agent/sandbox.ts",
        revisionHash: "hash",
        selector,
        sourceId: "sandbox",
        sourceKind: "module",
      },
      workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
    },
  };

  return {
    closeSpy,
    disposeSpy,
    onSessionEnd,
    onSessionIdle,
    registry,
    resumeSpy,
    startSpy,
    stopSpy,
  };
}

function makeSession(principalId = "alice", sessionId = "session-1", turn = 1): Session {
  const auth = {
    attributes: {},
    authenticator: "slack",
    principalId,
    principalType: "user" as const,
  };
  return {
    auth: { current: auth, initiator: auth },
    sessionId,
    turn: { id: `turn_${turn}`, sequence: turn },
  };
}

describe("SandboxConnectionPool", () => {
  afterEach(async () => {
    vi.useRealTimers();
    await sandboxConnectionPool.closeIdle();
    await shutdownActiveSandboxConnections();
  });

  it("reuses a warm sandbox across steps while fencing and disposing each step handle on release", async () => {
    const fixture = createTestSandboxProvider({ idleTimeoutMs: 60_000 });
    const pool = new SandboxConnectionPool({ idleMs: 1_000 });
    const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
    const poolScope = { authScope: "alice", pool };

    const step1 = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: fixture.registry,
      sessionId: "session-1",
      state: null,
    });
    const sandbox1 = (await step1.get())!;
    const state1 = await step1.captureState();
    await step1.release();

    expect(fixture.startSpy).toHaveBeenCalledOnce();
    expect(fixture.disposeSpy).toHaveBeenCalledOnce();
    expect(pool.size).toBe(1);
    await expect(sandbox1.run({ command: "echo stale" })).rejects.toThrow(
      /finished execution scope/,
    );

    const step2 = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: fixture.registry,
      sessionId: "session-1",
      state: state1,
    });
    const sandbox2 = (await step2.get())!;
    await expect(sandbox2.run({ command: "echo fresh" })).resolves.toMatchObject({ exitCode: 0 });
    await step2.release();

    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.disposeSpy).toHaveBeenCalledTimes(2);

    const differentCaller = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: { authScope: "bob", pool },
      registry: fixture.registry,
      sessionId: "session-1",
      state: state1,
    });
    await differentCaller.get();
    await differentCaller.release();

    expect(fixture.resumeSpy).toHaveBeenCalledOnce();

    await pool.closeIdle();
    expect(pool.size).toBe(0);
  });

  it("keeps same-step reuse working after stop() without double-releasing sibling leases", async () => {
    const fixture = createTestSandboxProvider({ idleTimeoutMs: 60_000 });
    const pool = new SandboxConnectionPool({ idleMs: 10_000 });
    const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
    const poolScope = { authScope: "alice", pool };

    const step1 = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: fixture.registry,
      sessionId: "session-1",
      state: null,
    });
    const sandbox1 = (await step1.open())!;
    const state = await step1.captureState();

    const sibling = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: fixture.registry,
      sessionId: "session-1",
      state,
    });
    await sibling.get();

    await step1.stop();
    await expect(sandbox1.run({ command: "echo after-stop" })).resolves.toMatchObject({
      exitCode: 0,
    });
    expect(fixture.disposeSpy).not.toHaveBeenCalled();

    await step1.release();
    expect(fixture.disposeSpy).toHaveBeenCalledOnce();
    await expect(sibling.release()).resolves.toBeUndefined();
    expect(pool.size).toBe(0);
  });

  it("evicts idle connections after idleMs and skips reuse when state shows sandbox was stopped idle", async () => {
    vi.useFakeTimers();
    const fixture = createTestSandboxProvider({ idleTimeoutMs: 60_000 });
    const pool = new SandboxConnectionPool({ idleMs: 500 });
    const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
    const poolScope = { authScope: "alice", pool };

    const step1 = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: fixture.registry,
      sessionId: "session-1",
      state: null,
    });
    await step1.get();
    const runningState = await step1.captureState();
    await step1.release();
    expect(pool.size).toBe(1);

    const stoppedState: SandboxState = { session: runningState.session };
    const afterIdleStop = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: fixture.registry,
      sessionId: "session-1",
      state: stoppedState,
    });
    await afterIdleStop.get();
    expect(fixture.resumeSpy).toHaveBeenCalledOnce();

    await afterIdleStop.release();
    await vi.advanceTimersByTimeAsync(500);
    expect(pool.size).toBe(0);
  });

  it("preserves shutdown tracking for non-closable sandboxes when a step rolls back", async () => {
    const fixture = createTestSandboxProvider({ closable: false });
    const pool = new SandboxConnectionPool({ idleMs: 10_000 });
    const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
    const poolScope = { authScope: "alice", pool };

    const step1 = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: fixture.registry,
      sessionId: "session-non-closable",
      state: null,
    });
    await step1.get();
    step1.markUnhealthy?.();
    await step1.release();

    expect(pool.size).toBe(0);
    await shutdownActiveSandboxConnections();
    expect(fixture.stopSpy).toHaveBeenCalledOnce();
  });

  it("discards pooled handles on markUnhealthy (rollback), stopIdle, and end", async () => {
    const fixture = createTestSandboxProvider({ idleTimeoutMs: 60_000 });
    const pool = new SandboxConnectionPool({ idleMs: 10_000 });
    const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
    const poolScope = { authScope: "alice", pool };

    const step1 = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: fixture.registry,
      sessionId: "session-1",
      state: null,
    });
    await step1.get();
    const state = await step1.captureState();
    step1.markUnhealthy?.();
    await step1.release();
    expect(pool.size).toBe(0);

    const step2 = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: fixture.registry,
      sessionId: "session-1",
      state,
    });
    await step2.get();
    await step2.release();
    expect(pool.size).toBe(1);

    const stopIdleStep = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: fixture.registry,
      sessionId: "session-1",
      state,
    });
    await stopIdleStep.stopIdle({ signal: new AbortController().signal });
    expect(pool.size).toBe(0);

    const step3 = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: fixture.registry,
      sessionId: "session-1",
      state,
    });
    await step3.get();
    await step3.release();
    expect(pool.size).toBe(1);

    const endStep = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: fixture.registry,
      sessionId: "session-1",
      state,
    });
    await endStep.end("completed");
    expect(fixture.onSessionEnd).toHaveBeenCalledOnce();
    expect(pool.size).toBe(0);
  });

  it("integrates with sandboxProvider across withContextScope steps and discards on step failure", async () => {
    const fixture = createTestSandboxProvider({ idleTimeoutMs: 60_000 });
    const agent = fromCompiledBundle({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      graph: {
        root: {
          agent: { config: { name: "test-agent" }, connections: [], definitions: [] },
          nodeId: "__root__",
          sandboxRegistry: fixture.registry,
        },
      },
    } as never);
    const session1 = makeSession("alice", "sess-provider", 1);
    const makeCtx = () => {
      const ctx = new ContextContainer();
      ctx.set(AuthKey, session1.auth.current);
      ctx.set(SessionIdKey, session1.sessionId);
      ctx.set(SessionAgentKey, agent);
      ctx.set(ChannelKey, { kind: "slack" } as never);
      return ctx;
    };

    const ctx1 = makeCtx();
    const { session: afterStep1 } = await withContextScope(
      ctx1,
      {} as HarnessSessionBase,
      async (s) => {
        await ctx1.require(SandboxKey).get();
        return { result: undefined, session: s };
      },
    );
    const savedState = afterStep1.sandboxState;
    expect(fixture.startSpy).toHaveBeenCalledOnce();
    expect(sandboxConnectionPool.size).toBe(1);

    const ctx2 = makeCtx();
    await withContextScope(ctx2, { sandboxState: savedState } as HarnessSessionBase, async (s) => {
      await ctx2.require(SandboxKey).get();
      return { result: undefined, session: s };
    });
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(sandboxConnectionPool.size).toBe(1);

    const ctx3 = makeCtx();
    await expect(
      withContextScope(ctx3, { sandboxState: savedState } as HarnessSessionBase, async () => {
        await ctx3.require(SandboxKey).get();
        throw new Error("step failed");
      }),
    ).rejects.toThrow("step failed");
    expect(sandboxConnectionPool.size).toBe(0);
  });

  it("evicts handles on Fluid freeze/thaw without waiting for timers, on tool errors, and skips non-opted-in providers", async () => {
    let now = 1_000;
    let shouldFail: Error | undefined;
    const fixture = createTestSandboxProvider({
      failRun: () => shouldFail,
      idleTimeoutMs: 60_000,
    });
    const pool = new SandboxConnectionPool({ idleMs: 500, now: () => now });
    const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
    const poolScope = { authScope: "alice", pool };

    const step1 = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: fixture.registry,
      sessionId: "session-thaw",
      state: null,
    });
    await step1.get();
    const state = await step1.captureState();
    await step1.release();
    expect(pool.size).toBe(1);

    now += 600;
    const afterThaw = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: fixture.registry,
      sessionId: "session-thaw",
      state,
    });
    const sandbox = (await afterThaw.get())!;
    expect(fixture.resumeSpy).toHaveBeenCalledOnce();

    shouldFail = new Error("sandbox died externally");
    await expect(sandbox.run({ command: "echo hi" })).rejects.toThrow("sandbox died externally");
    await afterThaw.release();
    expect(pool.size).toBe(0);

    shouldFail = undefined;
    const recovered = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: fixture.registry,
      sessionId: "session-thaw",
      state,
    });
    await recovered.get();
    expect(fixture.resumeSpy).toHaveBeenCalledTimes(2);
    await recovered.release();

    const optOut = createTestSandboxProvider({ idleTimeoutMs: 60_000, poolable: false });
    const unpooled = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: optOut.registry,
      sessionId: "session-opt-out",
      state: null,
    });
    await unpooled.get();
    await unpooled.release();
    expect(pool.size).toBe(1);
  });

  it("ignores ephemeral auth.attributes changes when scoping sandboxProvider pool keys", async () => {
    const fixture = createTestSandboxProvider({ idleTimeoutMs: 60_000 });
    const agent = fromCompiledBundle({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      graph: {
        root: {
          agent: { config: { name: "test-agent" }, connections: [], definitions: [] },
          nodeId: "__root__",
          sandboxRegistry: fixture.registry,
        },
      },
    } as never);

    const makeCtx = (requestNonce: string) => {
      const ctx = new ContextContainer();
      ctx.set(AuthKey, {
        attributes: { requestNonce },
        authenticator: "slack",
        principalId: "alice",
        principalType: "user",
      });
      ctx.set(SessionIdKey, "sess-attrs");
      ctx.set(SessionAgentKey, agent);
      ctx.set(ChannelKey, { kind: "slack" } as never);
      return ctx;
    };

    const ctx1 = makeCtx("req-1");
    const { session: afterStep1 } = await withContextScope(
      ctx1,
      {} as HarnessSessionBase,
      async (s) => {
        await ctx1.require(SandboxKey).get();
        return { result: undefined, session: s };
      },
    );

    const ctx2 = makeCtx("req-2");
    await withContextScope(
      ctx2,
      { sandboxState: afterStep1.sandboxState } as HarnessSessionBase,
      async (s) => {
        await ctx2.require(SandboxKey).get();
        return { result: undefined, session: s };
      },
    );
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(sandboxConnectionPool.size).toBe(1);
  });
});
