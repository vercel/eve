import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import { AuthKey, SandboxKey, SessionIdKey } from "#context/keys.js";
import { withContextScope } from "#execution/session/step-scope/run-step.js";
import { createSessionAgent } from "#definitions/session-agent.js";
import { shutdownActiveSandboxConnections } from "#sandbox/runtime/active-connections.js";
import { withSandboxConnectionDisposal } from "#sandbox/runtime/connection-disposal.js";
import {
  SandboxConnectionPool,
  sandboxConnectionPool,
  type SandboxConnectionPoolScope,
} from "#sandbox/runtime/connection-pool.js";
import { ensureSandboxAccess } from "#sandbox/ensure.js";
import type { HarnessSessionBase } from "#harness/types.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { RuntimeSandboxRegistry } from "#sandbox/registry.js";
import { ChannelKey, SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import { defineSandbox } from "#definitions/authoring/sandbox.js";
import { defineSandboxProvider } from "#sandbox/provider.js";
import type { SandboxConnection } from "#sandbox/provider.js";
import type { SandboxState } from "#sandbox/state.js";

vi.mock("#sandbox/prepared-artifacts.js", () => ({
  loadSandboxPreparedArtifact: vi.fn(async () => null),
}));

const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();

function createTestSandboxProvider(
  options: {
    readonly closable?: boolean;
    readonly failRun?: () => Error | undefined;
    readonly idleTimeoutMs?: number;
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
        ? withSandboxConnectionDisposal(base, async () => {}, { reopen: () => base })
        : base;
    }
    const health = { ok: true };
    const createScoped = (): SandboxConnection => {
      let disposed = false;
      const { connection } = mockSandbox({ stop: stopSpy });
      const scoped: SandboxConnection = {
        ...connection,
        close: closeSpy,
        spawn: async (spawnOptions) => {
          if (disposed) {
            throw new Error(
              "This sandbox handle belongs to a finished execution scope. Call ctx.getSandbox() in the current scope.",
            );
          }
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
        poolable ? { isReusable: () => health.ok, reopen: () => createScoped() } : undefined,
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
  const registry: RuntimeSandboxRegistry = {
    sandbox: {
      definition: {
        environment,
        kind: "independent",
        logicalPath: "agent/sandbox.ts",
        revisionHash: "hash",
        selector: defineSandbox(async () => await environment.open()),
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

function openAccess(
  registry: RuntimeSandboxRegistry,
  pool: SandboxConnectionPoolScope,
  state: SandboxState | null,
  sessionId = "session-1",
) {
  return ensureSandboxAccess({
    compiledArtifactsSource,
    nodeId: "__root__",
    pool,
    registry,
    sessionId,
    state,
  });
}

describe("SandboxConnectionPool", () => {
  afterEach(async () => {
    sandboxConnectionPool.clear();
    await shutdownActiveSandboxConnections();
  });

  it("reuses a warm sandbox across steps while fencing and disposing each step handle on release", async () => {
    const fixture = createTestSandboxProvider({ idleTimeoutMs: 60_000 });
    const pool = new SandboxConnectionPool({ idleMs: 1_000 });
    const alice = { authScope: "alice", pool };

    const step1 = await openAccess(fixture.registry, alice, null);
    const sandbox1 = (await step1.get())!;
    const state1 = await step1.captureState();
    await step1.release();

    expect(fixture.startSpy).toHaveBeenCalledOnce();
    expect(fixture.disposeSpy).toHaveBeenCalledOnce();
    expect(pool.size).toBe(1);
    await expect(sandbox1.run({ command: "echo stale" })).rejects.toThrow(
      /finished execution scope/,
    );

    const step2 = await openAccess(fixture.registry, alice, state1);
    await expect((await step2.get())!.run({ command: "echo fresh" })).resolves.toMatchObject({
      exitCode: 0,
    });
    await step2.release();
    expect(fixture.resumeSpy).not.toHaveBeenCalled();
    expect(fixture.disposeSpy).toHaveBeenCalledTimes(2);

    const bob = await openAccess(fixture.registry, { authScope: "bob", pool }, state1);
    await bob.get();
    await bob.release();
    expect(fixture.resumeSpy).toHaveBeenCalledOnce();
  });

  it("keeps same-step reuse working after stop() without disturbing sibling handles", async () => {
    const fixture = createTestSandboxProvider({ idleTimeoutMs: 60_000 });
    const pool = new SandboxConnectionPool({ idleMs: 10_000 });
    const scope = { authScope: "alice", pool };

    const step1 = await openAccess(fixture.registry, scope, null);
    const sandbox1 = (await step1.open())!;
    const state = await step1.captureState();

    const sibling = await openAccess(fixture.registry, scope, state);
    const siblingSandbox = (await sibling.get())!;

    await step1.stop();
    await expect(sandbox1.run({ command: "echo after-stop" })).resolves.toMatchObject({
      exitCode: 0,
    });
    expect(fixture.disposeSpy).not.toHaveBeenCalled();
    expect(pool.size).toBe(0);

    await step1.release();
    await expect(siblingSandbox.run({ command: "echo sibling" })).resolves.toMatchObject({
      exitCode: 0,
    });
    await sibling.release();
    expect(fixture.disposeSpy).toHaveBeenCalledTimes(2);
  });

  it("evicts on wall-clock freeze/thaw expiry, idle-stopped state, tool errors, and skips non-opted-in providers", async () => {
    let now = 1_000;
    let shouldFail: Error | undefined;
    const fixture = createTestSandboxProvider({
      failRun: () => shouldFail,
      idleTimeoutMs: 60_000,
    });
    const pool = new SandboxConnectionPool({ idleMs: 500, now: () => now });
    const scope = { authScope: "alice", pool };

    const step1 = await openAccess(fixture.registry, scope, null);
    await step1.get();
    const runningState = await step1.captureState();
    await step1.release();

    const afterIdleStop = await openAccess(fixture.registry, scope, {
      session: runningState.session,
    });
    await afterIdleStop.get();
    expect(fixture.resumeSpy).toHaveBeenCalledOnce();
    await afterIdleStop.release();

    now += 600;
    const afterThaw = await openAccess(fixture.registry, scope, runningState);
    const sandbox = (await afterThaw.get())!;
    expect(fixture.resumeSpy).toHaveBeenCalledTimes(2);

    shouldFail = new Error("sandbox died externally");
    await expect(sandbox.run({ command: "echo hi" })).rejects.toThrow("sandbox died externally");
    await afterThaw.release();
    expect(pool.size).toBe(0);

    shouldFail = undefined;
    const recovered = await openAccess(fixture.registry, scope, runningState);
    await recovered.get();
    expect(fixture.resumeSpy).toHaveBeenCalledTimes(3);
    await recovered.release();

    const optOut = createTestSandboxProvider({ idleTimeoutMs: 60_000, poolable: false });
    const unpooled = await openAccess(optOut.registry, scope, null, "session-opt-out");
    await unpooled.get();
    await unpooled.release();
    expect(pool.size).toBe(1);
  });

  it("discards pooled entries on rollback, stopIdle, and end while keeping non-closable shutdown tracking", async () => {
    const closable = createTestSandboxProvider({ idleTimeoutMs: 60_000 });
    const pool = new SandboxConnectionPool({ idleMs: 10_000 });
    const scope = { authScope: "alice", pool };

    const step1 = await openAccess(closable.registry, scope, null);
    await step1.get();
    const state = await step1.captureState();
    step1.markUnhealthy?.();
    await step1.release();
    expect(pool.size).toBe(0);

    const step2 = await openAccess(closable.registry, scope, state);
    await step2.get();
    await step2.release();
    await (
      await openAccess(closable.registry, scope, state)
    ).stopIdle({
      signal: new AbortController().signal,
    });
    expect(pool.size).toBe(0);

    const step3 = await openAccess(closable.registry, scope, state);
    await step3.get();
    await step3.release();
    await (await openAccess(closable.registry, scope, state)).end("completed");
    expect(closable.onSessionEnd).toHaveBeenCalledOnce();
    expect(pool.size).toBe(0);

    const nonClosable = createTestSandboxProvider({ closable: false });
    const ncStep = await openAccess(nonClosable.registry, scope, null, "session-nc");
    await ncStep.get();
    ncStep.markUnhealthy?.();
    await ncStep.release();
    expect(pool.size).toBe(0);
    await shutdownActiveSandboxConnections();
    expect(nonClosable.stopSpy).toHaveBeenCalledOnce();
  });

  it("integrates with sandboxProvider, ignores ephemeral auth.attributes, and discards on step failure", async () => {
    const fixture = createTestSandboxProvider({ idleTimeoutMs: 60_000 });
    const agent = createSessionAgent({
      adapters: undefined as never,
      connections: () => undefined,
      delegates: () => ({}),
      harness: async () => ({ activeStages: 0, layers: [], naked: false }),
      id: () => "test-agent",
      name: () => "test-agent",
      reference: () => ({ kind: "bundle", source: compiledArtifactsSource }),
      revision: async () => "test",
      roster: () => undefined as never,
      sandbox: async () => ({
        registry: fixture.registry,
        template: { compiledArtifactsSource },
      }),
      settings: () => ({}),
      source: compiledArtifactsSource,
    });
    const makeCtx = (requestNonce: string) => {
      const ctx = new ContextContainer();
      ctx.set(AuthKey, {
        attributes: { requestNonce },
        authenticator: "slack",
        principalId: "alice",
        principalType: "user",
      });
      ctx.set(SessionIdKey, "sess-provider");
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
    expect(fixture.startSpy).toHaveBeenCalledOnce();
    expect(sandboxConnectionPool.size).toBe(1);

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

    const ctx3 = makeCtx("req-3");
    await expect(
      withContextScope(
        ctx3,
        { sandboxState: afterStep1.sandboxState } as HarnessSessionBase,
        async () => {
          await ctx3.require(SandboxKey).get();
          throw new Error("step failed");
        },
      ),
    ).rejects.toThrow("step failed");
    expect(sandboxConnectionPool.size).toBe(0);
  });
});
