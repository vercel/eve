import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import { AuthKey, SandboxKey, SessionIdKey, type Session } from "#context/keys.js";
import { withContextScope } from "#context/run-step.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { shutdownActiveSandboxConnections } from "#execution/sandbox/active-connections.js";
import { withSandboxConnectionDisposal } from "#execution/sandbox/connection-disposal.js";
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

function createTestSandboxProvider(options: { readonly idleTimeoutMs?: number } = {}) {
  const disposeSpy = vi.fn(async () => {});
  const closeSpy = vi.fn(async () => {});
  const stopSpy = vi.fn(async () => {});
  const onSessionEnd = vi.fn(async () => {});
  const onSessionIdle = vi.fn(async () => {});
  const startSpy = vi.fn();
  const resumeSpy = vi.fn();

  function makeConnection(): SandboxConnection {
    const { connection } = mockSandbox({ stop: stopSpy });
    return withSandboxConnectionDisposal({ ...connection, close: closeSpy }, disposeSpy);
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

  it("reuses a warm sandbox connection across steps and turns, skipping provider resume", async () => {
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
    await step1.get();
    const state1 = await step1.captureState();
    await step1.release();

    expect(fixture.startSpy).toHaveBeenCalledOnce();
    expect(fixture.disposeSpy).not.toHaveBeenCalled();
    expect(fixture.closeSpy).not.toHaveBeenCalled();
    expect(pool.size).toBe(1);

    const step2 = await ensureSandboxAccess({
      compiledArtifactsSource,
      nodeId: "__root__",
      pool: poolScope,
      registry: fixture.registry,
      sessionId: "session-1",
      state: state1,
    });
    await step2.get();
    await step2.release();

    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.closeSpy).not.toHaveBeenCalled();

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
    expect(fixture.disposeSpy).toHaveBeenCalledTimes(2);
    expect(fixture.closeSpy).toHaveBeenCalledTimes(2);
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
    expect(fixture.closeSpy).toHaveBeenCalledOnce();

    await afterIdleStop.release();
    await vi.advanceTimersByTimeAsync(500);
    expect(fixture.closeSpy).toHaveBeenCalledTimes(2);
    expect(pool.size).toBe(0);
  });

  it("discards pooled handles on markUnhealthy (rollback), stop, delete, end, and stopIdle", async () => {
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

    expect(fixture.closeSpy).toHaveBeenCalledOnce();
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
    expect(fixture.closeSpy).toHaveBeenCalledTimes(2);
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
    expect(fixture.closeSpy).toHaveBeenCalledTimes(3);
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
    expect(fixture.closeSpy).not.toHaveBeenCalled();

    const ctx2 = makeCtx();
    await withContextScope(ctx2, { sandboxState: savedState } as HarnessSessionBase, async (s) => {
      await ctx2.require(SandboxKey).get();
      return { result: undefined, session: s };
    });
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.closeSpy).not.toHaveBeenCalled();

    const ctx3 = makeCtx();
    await expect(
      withContextScope(ctx3, { sandboxState: savedState } as HarnessSessionBase, async () => {
        await ctx3.require(SandboxKey).get();
        throw new Error("step failed");
      }),
    ).rejects.toThrow("step failed");
    expect(fixture.closeSpy).toHaveBeenCalledOnce();
  });
});
