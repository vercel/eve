import { afterEach, describe, expect, it, vi } from "vitest";
import { coreHost } from "#context/core-host.js";
import { shutdownActiveSandboxConnections } from "#sandbox/runtime/active-connections.js";
import { runInternalCommand, withConnectionFastPaths } from "#sandbox/runtime/internal-shell.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionKey } from "#context/keys.js";
import { readDurableSession } from "#execution/durable-session-store.js";
import { importConversation, readLegacySnapshot } from "#backcompat/v26/legacy-session/snapshot.js";
import { ensureSandboxAccess } from "#runtime/sandbox/ensure.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import { defineParentSandbox, defineSandbox } from "#definitions/authoring/sandbox.js";
import { defineSandboxProvider, type SandboxSessionContext } from "#sandbox/provider.js";
import { SandboxSessionGoneError } from "#shared/sandbox-session-gone-error.js";
import { SandboxTemplateNotProvisionedError } from "#shared/sandbox-template-error.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { RuntimeSandboxRegistry } from "#runtime/sandbox/registry.js";
import { loadSandboxPreparedArtifact } from "#runtime/sandbox/prepared-artifacts.js";
import { markSandboxRunning, type SandboxState } from "#sandbox/state.js";

vi.mock("#runtime/sandbox/prepared-artifacts.js", () => ({
  loadSandboxPreparedArtifact: vi.fn(async () => null),
}));

function fixture(
  options: {
    readonly closable?: boolean;
    readonly idleTimeoutMs?: number | false;
    readonly returnCopy?: boolean;
    readonly setup?: () => void;
    readonly stopsIdle?: boolean;
  } = {},
) {
  const { returnCopy = false, setup } = options;
  const onSessionEnd = vi.fn(async () => {});
  const onSessionIdle = vi.fn(async (_context: SandboxSessionContext, _state: unknown) => {});
  const stopSandbox = vi.fn(async () => {});
  const closeSandbox = vi.fn(async () => {});
  const create = vi.fn(async () => {
    const { connection } = mockSandbox({ stop: stopSandbox });
    return options.closable === true ? { ...connection, close: closeSandbox } : connection;
  });
  const resume = vi.fn(async () => await create());
  const start = vi.fn(async (context: SandboxSessionContext) => ({
    connection: await create(),
    state: { key: context.session.id },
  }));
  const provider = defineSandboxProvider({
    name: "test",
    environment: () => ({
      onSessionEnd,
      ...(options.stopsIdle === true && { onSessionIdle }),
      prepare: async () => null,
      start,
      resume,
    }),
  });
  const environment = provider.environment(
    options.idleTimeoutMs === undefined ? undefined : { idleTimeoutMs: options.idleTimeoutMs },
  );
  const selector = defineSandbox(async () => {
    const sandbox = await environment.open();
    setup?.();
    return returnCopy ? { ...sandbox } : sandbox;
  });
  const registry: RuntimeSandboxRegistry = {
    sandbox: {
      definition: {
        environment,
        kind: "independent",
        logicalPath: "sandbox.ts",
        selector,
        revisionHash: "hash",
        sourceId: "sandbox",
        sourceKind: "module",
      },
      workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
    },
  };
  return {
    closeSandbox,
    create,
    onSessionEnd,
    onSessionIdle,
    registry,
    resume,
    start,
    stopSandbox,
  };
}
function upsertingFixture() {
  const live = new Map<string, ReturnType<typeof mockSandbox>>();
  const connect = (sessionId: string) => {
    let sandbox = live.get(sessionId);
    if (sandbox === undefined) {
      sandbox = mockSandbox();
      live.set(sessionId, sandbox);
    }
    return sandbox.connection;
  };
  const environment = defineSandboxProvider({
    name: "upserting",
    environment: () => ({
      onSessionEnd: async (context) => void live.delete(context.session.id),
      prepare: async () => null,
      start: async (context) => ({ connection: connect(context.session.id), state: null }),
      resume: async (context) => connect(context.session.id),
    }),
  }).environment();
  const registry: RuntimeSandboxRegistry = {
    sandbox: {
      definition: {
        environment,
        kind: "independent",
        logicalPath: "sandbox.ts",
        selector: defineSandbox(() => environment.open()),
        revisionHash: "hash",
        sourceId: "sandbox",
        sourceKind: "module",
      },
      workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
    },
  };
  return { live, registry };
}

async function open(
  registry: RuntimeSandboxRegistry,
  id = "session-1",
  state: Parameters<typeof ensureSandboxAccess>[0]["state"] = null,
  nodeId = "__root__",
  ownsSandbox?: boolean,
) {
  const context = new ContextContainer();
  context.set(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId: id,
    turn: { id: "turn", sequence: 0 },
  });
  return await contextStorage.run(context, async () => {
    const access = await ensureSandboxAccess({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      nodeId,
      ownsSandbox,
      registry,
      sessionId: id,
      state,
    });
    return { access, sandbox: await access.get() };
  });
}
function inheritingChildRegistry(rootRegistry: RuntimeSandboxRegistry): RuntimeSandboxRegistry {
  const parent = rootRegistry.sandbox;
  if (parent === null) throw new Error("Root registry has no sandbox.");
  return {
    sandbox: {
      definition: {
        kind: "parent",
        logicalPath: "sandbox.ts",
        selector: defineParentSandbox(),
        revisionHash: "child-hash",
        sourceId: "child-sandbox",
        sourceKind: "module",
      },
      inheritance: {
        definition: parent.definition,
        nodeId: "__root__",
        workspaceResourceRoot: parent.workspaceResourceRoot,
      },
      workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
    },
  };
}
afterEach(() => shutdownActiveSandboxConnections());

describe("ensureSandboxAccess", () => {
  it("does not prepare or start anything until the sandbox is requested", async () => {
    const value = fixture();
    await ensureSandboxAccess({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      nodeId: "__root__",
      registry: value.registry,
      sessionId: "unused",
      state: null,
    });
    expect(value.create).not.toHaveBeenCalled();
  });

  it("peeks at the sandbox without starting it", async () => {
    const value = fixture();
    const access = await ensureSandboxAccess({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      nodeId: "__root__",
      registry: value.registry,
      sessionId: "session-1",
      state: null,
    });

    expect(access.peek?.()).toBeNull();
    expect(value.create).not.toHaveBeenCalled();

    const opened = await access.get();
    expect(access.peek?.()).toBe(opened);
  });

  it("opens on prepare without waiting, and get waits for the work queued behind it", async () => {
    const value = fixture();
    let opened!: () => void;
    const gate = new Promise<void>((resolve) => {
      opened = resolve;
    });
    const createNow = value.create.getMockImplementation()!;
    value.create.mockImplementationOnce(async () => {
      await gate;
      return await createNow();
    });
    const access = await ensureSandboxAccess({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      nodeId: "__root__",
      registry: value.registry,
      sessionId: "session-1",
      state: null,
    });
    const order: string[] = [];

    access.prepare();
    access.prepare(async (openSandbox) => {
      await openSandbox();
      order.push("work");
    });
    const sandbox = access.get().then((result) => {
      order.push("get");
      return result;
    });
    await vi.waitFor(() => expect(value.create).toHaveBeenCalledOnce());
    expect(order).toEqual([]);

    opened();
    await expect(sandbox).resolves.toBeTruthy();
    expect(order).toEqual(["work", "get"]);
    expect(value.start).toHaveBeenCalledOnce();
  });

  it("retries failed queued work once before later work, then drops it without failing", async () => {
    const value = fixture();
    const access = await ensureSandboxAccess({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      nodeId: "__root__",
      registry: value.registry,
      sessionId: "session-1",
      state: null,
    });
    const order: string[] = [];
    const flaky = vi
      .fn(async (_open: () => Promise<unknown>) => {
        order.push("flaky");
      })
      .mockRejectedValueOnce(new Error("disk full"));
    const broken = vi.fn(async (_open: () => Promise<unknown>) => {
      order.push("broken");
      throw new Error("disk still full");
    });

    access.prepare(flaky);
    access.prepare(broken);
    access.prepare(async () => void order.push("later"));

    await expect(access.settle()).resolves.toBeUndefined();
    await expect(access.get()).resolves.toBeTruthy();
    expect(flaky).toHaveBeenCalledTimes(2);
    expect(order).toEqual(["flaky", "broken", "broken", "later"]);
  });

  it("retries once when get() joins a failing in-flight speculative open()", async () => {
    let failFirst!: (error: Error) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const value = fixture();
    value.start.mockImplementationOnce(() => {
      markStarted();
      return new Promise((_, reject) => {
        failFirst = reject;
      });
    });

    const access = await ensureSandboxAccess({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      nodeId: "__root__",
      registry: value.registry,
      sessionId: "speculative-retry",
      state: null,
    });

    const speculative = access.open();
    speculative.catch(() => {});
    await started;

    const real1 = access.get();
    const real2 = access.get();
    failFirst(new Error("transient resume failure"));

    await expect(speculative).rejects.toThrow("transient resume failure");
    await expect(Promise.all([real1, real2])).resolves.toEqual([
      expect.anything(),
      expect.anything(),
    ]);
    expect(value.start).toHaveBeenCalledTimes(2);
    await access.release();
  });

  it("keeps missing production artifacts fatal without starting a sandbox", async () => {
    vi.mocked(loadSandboxPreparedArtifact).mockResolvedValueOnce(undefined);
    const value = fixture();
    const failure = open(value.registry);
    await expect(failure).rejects.toThrow(SandboxTemplateNotProvisionedError);
    await expect(failure).rejects.toThrow('agent node "__root__"');
    expect(value.create).not.toHaveBeenCalled();
  });

  it("creates and returns a real sandbox", async () => {
    const value = fixture();
    expect((await open(value.registry)).sandbox).toBeTruthy();
    expect(value.create).toHaveBeenCalledOnce();
    expect(value.start).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "session" }),
      undefined,
      null,
    );
  });
  it("resumes persisted provider state without invoking the selector", async () => {
    const setup = vi.fn();
    const value = fixture({ setup });
    await open(value.registry, "session-1", {
      session: { providerName: "test", state: null, stateProtocolVersion: 1 },
    });
    expect(setup).not.toHaveBeenCalled();
    expect(value.create).toHaveBeenCalledOnce();
  });

  it("starts a fresh sandbox when the persisted one is gone", async () => {
    const setup = vi.fn();
    const value = fixture({ setup });
    value.create.mockRejectedValueOnce(
      new SandboxSessionGoneError('docker session "ses_1" is no longer available to resume.'),
    );
    const { access, sandbox } = await open(value.registry, "session-1", {
      session: { providerName: "test", state: null, stateProtocolVersion: 1 },
    });
    expect(sandbox).toBeTruthy();
    expect(setup).toHaveBeenCalledOnce();
    expect(value.start).toHaveBeenCalledOnce();
    await expect(access.captureState()).resolves.toEqual({
      session: {
        generation: expect.any(String),
        providerName: "test",
        state: { key: "session-1" },
        stateProtocolVersion: 1,
      },
    });
  });

  it("starts a fresh sandbox for a session saved with the removed microsandbox provider", async () => {
    const setup = vi.fn();
    const value = fixture({ setup });
    const { access } = await open(value.registry, "session-1", {
      session: { providerName: "microsandbox", state: { key: "old" }, stateProtocolVersion: 1 },
    });
    expect(setup).toHaveBeenCalledOnce();
    expect(value.start).toHaveBeenCalledOnce();
    await expect(access.captureState()).resolves.toEqual({
      session: {
        generation: expect.any(String),
        providerName: "test",
        state: { key: "session-1" },
        stateProtocolVersion: 1,
      },
    });
  });

  it.each([
    ["another provider", { providerName: "other", stateProtocolVersion: 1 }],
    ["another state protocol", { providerName: "test", stateProtocolVersion: 2 }],
  ])("starts a fresh sandbox for state %s recorded", async (_, record) => {
    const setup = vi.fn();
    const value = fixture({ setup });
    const { access } = await open(value.registry, "session-1", {
      session: { ...record, state: { key: "old" } },
    });
    expect(setup).toHaveBeenCalledOnce();
    expect(value.start).toHaveBeenCalledOnce();
    await expect(access.captureState()).resolves.toEqual({
      session: {
        generation: expect.any(String),
        providerName: "test",
        state: { key: "session-1" },
        stateProtocolVersion: 1,
      },
    });
  });

  it("keeps the persisted sandbox when resume fails for another reason", async () => {
    const value = fixture();
    value.create.mockRejectedValueOnce(new Error("daemon unavailable"));
    const state = {
      session: { providerName: "test", state: { key: "old" }, stateProtocolVersion: 1 },
    };
    const access = await ensureSandboxAccess({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      nodeId: "__root__",
      registry: value.registry,
      sessionId: "session-1",
      state,
    });
    await expect(access.get()).rejects.toThrow("daemon unavailable");
    expect(value.start).not.toHaveBeenCalled();
    await expect(access.captureState()).resolves.toEqual(state);
  });

  it("starts a fresh sandbox for a session imported from eve 0.54", async () => {
    const setup = vi.fn();
    const value = fixture({ setup });
    const imported = importConversation(
      readLegacySnapshot({
        sessionId: "session-1",
        snapshot: {
          version: 1,
          session: {
            sessionId: "session-1",
            continuationToken: "http:legacy",
            history: [],
            agent: { system: "" },
            sandboxState: {
              initialized: true,
              session: {
                backendName: "test",
                metadata: { sandboxId: "sbx_old" },
                sessionKey: "old",
              },
            },
          },
        },
      }),
    );

    await open(
      value.registry,
      "session-1",
      readDurableSession(imported.sessionState).sandboxState ?? null,
    );

    expect(setup).toHaveBeenCalledOnce();
    expect(value.start).toHaveBeenCalledOnce();
  });

  it("runs the parent's selector when a child that inherits its sandbox opens it first", async () => {
    const setup = vi.fn();
    const value = fixture({ setup });

    await open(inheritingChildRegistry(value.registry), "parent-session", null, "child");

    expect(setup).toHaveBeenCalledOnce();
    expect(value.start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ session: expect.objectContaining({ id: "parent-session" }) }),
      undefined,
      null,
    );
  });

  it("rejects a fabricated sandbox", async () => {
    const value = fixture({ returnCopy: true });
    await expect(open(value.registry)).rejects.toThrow("must return the sandbox it opens");
  });

  it("shares one selector invocation across concurrent first access", async () => {
    const value = fixture();
    const context = new ContextContainer();
    context.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "session-1",
      turn: { id: "turn", sequence: 0 },
    });
    await contextStorage.run(context, async () => {
      const access = await ensureSandboxAccess({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
        nodeId: "__root__",
        registry: value.registry,
        sessionId: "session-1",
        state: null,
      });
      const [first, second] = await Promise.all([access.get(), access.get()]);
      expect(second).toBe(first);
    });
    expect(value.create).toHaveBeenCalledOnce();
  });

  it("starts one sandbox when separate accesses to a shared session open concurrently", async () => {
    const value = fixture();
    const [owner, subagent] = await Promise.all([open(value.registry), open(value.registry)]);
    expect(value.start).toHaveBeenCalledOnce();
    expect(value.create).toHaveBeenCalledTimes(2);
    expect((await subagent.access.captureState()).session).toEqual(
      (await owner.access.captureState()).session,
    );
  });

  it("shares the parent's start with a subagent that inherits its sandbox", async () => {
    const value = fixture();
    const [owner, subagent] = await Promise.all([
      open(value.registry),
      open(inheritingChildRegistry(value.registry), "session-1", null, "child"),
    ]);
    expect(value.start).toHaveBeenCalledOnce();
    expect(value.create).toHaveBeenCalledTimes(2);
    expect((await subagent.access.captureState()).session).toEqual(
      (await owner.access.captureState()).session,
    );
  });

  it("lets only one waiter retry after a shared start fails", async () => {
    const value = fixture();
    value.start.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      throw new Error("start failed");
    });
    const results = await Promise.allSettled([
      open(value.registry),
      open(value.registry),
      open(value.registry),
    ]);
    expect(results.map(({ status }) => status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
    expect(value.start).toHaveBeenCalledTimes(2);
  });

  it("retries session setup after a selector failure", async () => {
    let attempts = 0;
    const value = fixture({
      closable: true,
      setup: () => {
        attempts += 1;
        if (attempts === 1) throw new Error("setup failed");
      },
    });
    const context = new ContextContainer();
    context.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "session-1",
      turn: { id: "turn", sequence: 0 },
    });
    await contextStorage.run(context, async () => {
      const access = await ensureSandboxAccess({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
        nodeId: "__root__",
        registry: value.registry,
        sessionId: "session-1",
        state: null,
      });
      await expect(access.get()).rejects.toThrow("setup failed");
      expect(value.closeSandbox).toHaveBeenCalledOnce();
      await shutdownActiveSandboxConnections();
      expect(value.stopSandbox).not.toHaveBeenCalled();
      await expect(access.get()).resolves.toBeTruthy();
    });
    expect(attempts).toBe(2);
  });

  it("stops and closes tracked connections at server shutdown", async () => {
    const value = fixture({ closable: true });
    await open(value.registry);
    await shutdownActiveSandboxConnections();
    expect(value.stopSandbox).toHaveBeenCalledOnce();
    expect(value.closeSandbox).toHaveBeenCalledOnce();
  });

  it("closes a connection it cannot use", async () => {
    const value = fixture();
    value.create.mockImplementationOnce(async () => ({
      ...mockSandbox().connection,
      close: value.closeSandbox,
      workspaceRoot: "app",
    }));
    await expect(open(value.registry)).rejects.toThrow("workspaceRoot must be an absolute path");
    expect(value.closeSandbox).toHaveBeenCalledOnce();
  });

  it("stops a stopped sandbox without close() again at shutdown until its session ends", async () => {
    const value = fixture();
    const { access, sandbox } = await open(value.registry);
    if (sandbox === null) throw new Error("Expected a sandbox.");
    await access.stop();
    await sandbox.run({ command: "true" });
    expect(value.create).toHaveBeenCalledOnce();
    await shutdownActiveSandboxConnections();
    expect(value.stopSandbox).toHaveBeenCalledTimes(2);

    const ended = await open(value.registry, "session-2");
    await ended.access.stop();
    await ended.access.end("completed");
    await shutdownActiveSandboxConnections();
    expect(value.stopSandbox).toHaveBeenCalledTimes(3);

    const closable = fixture({ closable: true });
    await (await open(closable.registry, "session-3")).access.stop();
    await shutdownActiveSandboxConnections();
    expect(closable.stopSandbox).toHaveBeenCalledOnce();
  });

  it.each([
    ["session", false, { closed: 0, stopped: 1 }],
    ["session", true, { closed: 1, stopped: 0 }],
    ["call", false, { closed: 0, stopped: 0 }],
    ["none", true, { closed: 1, stopped: 0 }],
  ] as const)(
    "lets go of a %s access's connection (closable: %s) when its step ends",
    async (shutdownTracking, closable, expected) => {
      const value = fixture({ closable });
      const access = await ensureSandboxAccess({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
        nodeId: "__root__",
        registry: value.registry,
        sessionId: "session-1",
        shutdownTracking,
        state: null,
      });
      await access.get();

      await access.release();
      await shutdownActiveSandboxConnections();

      expect(value.closeSandbox).toHaveBeenCalledTimes(expected.closed);
      expect(value.stopSandbox).toHaveBeenCalledTimes(expected.stopped);
      await access.get();
      expect(value.create).toHaveBeenCalledTimes(2);
    },
  );

  it("deletes a dedicated sandbox and creates a fresh connection on next access", async () => {
    const value = fixture();
    const { access } = await open(value.registry);
    await access.delete?.();
    await access.get();
    expect(value.onSessionEnd).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ session: expect.objectContaining({ id: "session-1" }) }),
      { key: "session-1" },
      { signal: undefined, reason: "deleted" },
    );
    expect(value.create).toHaveBeenCalledTimes(2);
  });

  it("passes terminal cleanup to the provider from durable state", async () => {
    const value = fixture();
    const { access } = await open(value.registry);

    await access.end("expired");

    expect(value.onSessionEnd).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ session: expect.objectContaining({ id: "session-1" }) }),
      { key: "session-1" },
      { reason: "expired" },
    );
    await expect(access.captureState()).resolves.toEqual({ session: null });
    await expect(access.get()).resolves.toBeNull();
    await expect(access.open()).resolves.toBeNull();
    expect(value.start).toHaveBeenCalledOnce();
  });

  it("removes a sandbox a sharing child opened when the parent session ends without opening it", async () => {
    const value = upsertingFixture();
    const child = await ensureSandboxAccess({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      nodeId: "child",
      ownsSandbox: false,
      registry: inheritingChildRegistry(value.registry),
      sessionId: "parent-session",
      state: null,
    });
    await child.get();
    await child.end("completed");
    expect([...value.live.keys()]).toEqual(["parent-session"]);

    const parent = await ensureSandboxAccess({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      nodeId: "__root__",
      registry: value.registry,
      sessionId: "parent-session",
      state: null,
    });
    await parent.end("completed");

    expect(value.live.size).toBe(0);
  });

  it("cleans up an unrecorded key at session end without starting a sandbox", async () => {
    const value = fixture();
    const access = await ensureSandboxAccess({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      nodeId: "__root__",
      registry: value.registry,
      sessionId: "unused",
      state: null,
    });

    await access.end("expired");

    expect(value.onSessionEnd).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ session: expect.objectContaining({ id: "unused" }) }),
      null,
      { reason: "expired" },
    );
    expect(value.start).not.toHaveBeenCalled();
    expect(value.create).not.toHaveBeenCalled();
  });

  it("does not end a sandbox borrowed from another session", async () => {
    const value = fixture();
    const { onSessionEnd } = value;
    const access = await ensureSandboxAccess({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      nodeId: "__root__",
      ownsSandbox: false,
      registry: value.registry,
      sessionId: "child",
      state: {
        session: { providerName: "test", state: null, stateProtocolVersion: 1 },
      },
    });

    await access.end?.("completed");

    expect(onSessionEnd).not.toHaveBeenCalled();
    expect(value.create).not.toHaveBeenCalled();
  });
});

describe("idle stop marker", () => {
  function unopened(
    registry: RuntimeSandboxRegistry,
    state: SandboxState | null,
    ownsSandbox?: boolean,
  ) {
    return ensureSandboxAccess({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      nodeId: "__root__",
      ownsSandbox,
      registry,
      sessionId: "session-1",
      state,
    });
  }

  it("records that the sandbox may be running once a step opens it, with this deployment's window", async () => {
    const value = fixture({ idleTimeoutMs: 60_000, stopsIdle: true });
    const untouched = await unopened(value.registry, null);
    await expect(untouched.captureState()).resolves.toEqual({ session: null });

    const { access } = await open(value.registry);
    const recorded = await access.captureState();
    expect(recorded).toEqual({
      running: { idleTimeoutMs: 60_000 },
      session: expect.objectContaining({ providerName: "test" }),
    });

    const later = await unopened(fixture({ idleTimeoutMs: 0, stopsIdle: true }).registry, recorded);
    await expect(later.captureState()).resolves.toEqual({
      ...recorded,
      running: { idleTimeoutMs: 0 },
    });
    for (const off of [
      fixture({ idleTimeoutMs: false, stopsIdle: true }),
      fixture({ idleTimeoutMs: 0, stopsIdle: false }),
    ]) {
      const dropped = await unopened(off.registry, recorded);
      await expect(dropped.captureState()).resolves.toEqual({ session: recorded.session });
    }
  });

  it("reads a session recorded before the marker existed as clear", async () => {
    const value = fixture({ stopsIdle: true });
    const { access } = await open(value.registry);
    const { session } = await access.captureState();

    const legacy = await unopened(value.registry, { session });
    await expect(legacy.captureState()).resolves.toEqual({ session });
  });

  it("never records the marker for a session that shares another session's sandbox", async () => {
    const value = fixture({ idleTimeoutMs: 0, stopsIdle: true });
    const owner = await open(value.registry);
    const shared = await open(
      value.registry,
      "session-1",
      await owner.access.captureState(),
      "__root__",
      false,
    );

    await expect(shared.access.captureState()).resolves.not.toHaveProperty("running");
  });

  it("clears the marker when the session stops or deletes its sandbox", async () => {
    const value = fixture({ idleTimeoutMs: 0, stopsIdle: true });
    const stopped = await open(value.registry);
    await stopped.access.stop();
    await expect(stopped.access.captureState()).resolves.not.toHaveProperty("running");
    await stopped.access.get();
    await expect(stopped.access.captureState()).resolves.toHaveProperty("running");

    const deleted = await open(value.registry, "session-2");
    await deleted.access.delete?.();
    await expect(deleted.access.captureState()).resolves.toEqual({ session: null });
  });

  it("stops the recorded sandbox without opening it", async () => {
    const value = fixture({ idleTimeoutMs: 0, stopsIdle: true });
    const { access } = await open(value.registry);
    const recorded = await access.captureState();
    await access.release();
    value.start.mockClear();

    const idle = await unopened(value.registry, recorded);
    const { signal } = new AbortController();
    await idle.stopIdle({ signal });

    expect(value.onSessionIdle).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: "session",
        session: expect.objectContaining({ id: "session-1" }),
      }),
      { key: "session-1" },
      { signal },
    );
    expect(value.start).not.toHaveBeenCalled();
    expect(value.resume).not.toHaveBeenCalled();
  });

  it("leaves the sandbox alone when this deployment turned the idle stop off", async () => {
    const value = fixture({ idleTimeoutMs: false, stopsIdle: true });
    const recorded = { running: { idleTimeoutMs: 0 }, session: null };

    await (
      await unopened(value.registry, recorded)
    ).stopIdle({ signal: new AbortController().signal });

    expect(value.onSessionIdle).not.toHaveBeenCalled();
  });

  it("registers CoreHost fast-path forwarding so cold ensureSandboxAccess preserves connection fast paths", async () => {
    expect(coreHost().host?.sandbox?.forwardSessionFastPaths).toBeTypeOf("function");
    const runFast = vi.fn(async () => ({
      exitCode: 0,
      status: "completed" as const,
      stderr: "",
      stdout: "fast-path-ok\n",
      truncated: false,
    }));
    const provider = defineSandboxProvider({
      name: "test-fast-path",
      environment: () => ({
        onSessionEnd: async () => {},
        prepare: async () => null,
        resume: async () => {
          throw new Error("unexpected resume");
        },
        start: async () => ({
          connection: withConnectionFastPaths(mockSandbox().connection, { runFast }),
          state: { key: "session-fast-path" },
        }),
      }),
    });
    const environment = provider.environment();
    const selector = defineSandbox(async () => await environment.open());
    const registry: RuntimeSandboxRegistry = {
      sandbox: {
        definition: {
          environment,
          kind: "independent",
          logicalPath: "sandbox.ts",
          revisionHash: "hash",
          selector,
          sourceId: "sandbox",
          sourceKind: "module",
        },
        workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
      },
    };
    const { access } = await open(registry, "session-fast-path");
    const sandbox = await access.get();
    expect(sandbox).not.toBeNull();

    const result = await runInternalCommand(sandbox!, { command: "echo hi" });
    expect(result.stdout).toBe("fast-path-ok\n");
    expect(runFast).toHaveBeenCalledTimes(1);
    await access.release();
  });

  it("reports and deduplicates sandbox usage across stop, resume, idle, delete, and end", async () => {
    const reported: unknown[] = [];
    const idleUsage = {
      activeCpuMs: 120,
      durationMs: 5_000,
      providerSessionId: "sbx_1",
    };
    const timeoutUsage = {
      activeCpuMs: 240,
      durationMs: 15_000,
      providerSessionId: "sbx_2",
    };
    const stopUsage = {
      activeCpuMs: 80,
      durationMs: 2_000,
      providerSessionId: "sbx_3",
    };
    const deleteUsage = {
      activeCpuMs: 40,
      durationMs: 1_000,
      providerSessionId: "sbx_4",
    };

    let resumeCount = 0;
    const provider = defineSandboxProvider({
      name: "test-usage",
      environment: () => ({
        onSessionEnd: async (_ctx, _state, { reason }) =>
          reason === "deleted" ? deleteUsage : idleUsage,
        onSessionIdle: async () => idleUsage,
        prepare: async () => null,
        resume: async (ctx) => {
          resumeCount += 1;
          if (resumeCount === 1) {
            ctx.reportStoppedUsage?.(idleUsage);
            ctx.reportStoppedUsage?.(timeoutUsage);
          }
          return {
            ...mockSandbox().connection,
            stop: async () => stopUsage,
          };
        },
        start: async () => ({
          connection: {
            ...mockSandbox().connection,
            stop: async () => stopUsage,
          },
          state: { key: "session-usage" },
        }),
      }),
    });
    const environment = provider.environment({ idleTimeoutMs: 0 });
    const selector = defineSandbox(async () => await environment.open());
    const registry: RuntimeSandboxRegistry = {
      sandbox: {
        definition: {
          environment,
          kind: "independent",
          logicalPath: "sandbox.ts",
          revisionHash: "hash",
          selector,
          sourceId: "sandbox",
          sourceKind: "module",
        },
        workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
      },
    };

    const first = await ensureSandboxAccess({
      nodeId: "root",
      onStopped: (data) => reported.push(data),
      registry,
      sessionId: "session-usage",
      state: null,
    });
    await first.get();
    const afterStart = await first.captureState();
    const idleResult = await first.stopIdle({ signal: new AbortController().signal });
    expect(idleResult).toEqual({
      provider: "test-usage",
      reason: "idle",
      usage: idleUsage,
    });
    const afterIdle = await first.captureState();
    expect(afterIdle.lastReportedSessionId).toBe("sbx_1");
    await first.release();

    const second = await ensureSandboxAccess({
      nodeId: "root",
      onStopped: (data) => reported.push(data),
      registry,
      sessionId: "session-usage",
      state: {
        session: afterStart.session,
        lastReportedSessionId: afterIdle.lastReportedSessionId,
      },
    });
    await second.get();
    expect(reported).toEqual([{ provider: "test-usage", reason: "stopped", usage: timeoutUsage }]);

    await second.stop();
    expect(reported).toEqual([
      { provider: "test-usage", reason: "stopped", usage: timeoutUsage },
      { provider: "test-usage", reason: "requested", usage: stopUsage },
    ]);

    await second.delete?.();
    expect(reported).toEqual([
      { provider: "test-usage", reason: "stopped", usage: timeoutUsage },
      { provider: "test-usage", reason: "requested", usage: stopUsage },
      { provider: "test-usage", reason: "deleted", usage: deleteUsage },
    ]);
    await second.release();

    const deferredReported: unknown[] = [];
    const deferredResume = await ensureSandboxAccess({
      nodeId: "root",
      onStopped: (data) => deferredReported.push(data),
      registry,
      sessionId: "session-usage",
      state: { pendingStopReason: "idle", session: afterStart.session },
    });
    resumeCount = 0;
    await deferredResume.get();
    expect(deferredReported).toEqual([
      { provider: "test-usage", reason: "idle", usage: idleUsage },
      { provider: "test-usage", reason: "stopped", usage: timeoutUsage },
    ]);
    const afterDeferred = await deferredResume.captureState();
    expect(afterDeferred.pendingStopReason).toBeUndefined();
    await deferredResume.release();

    const shared = await ensureSandboxAccess({
      nodeId: "root",
      onStopped: (data) => reported.push(data),
      ownsSandbox: false,
      registry,
      sessionId: "session-usage",
      state: afterStart,
    });
    await shared.get();
    await shared.stop();
    expect(reported).toHaveLength(3);
    await shared.release();
  });

  it("clears pendingStopReason when a new run resumes without reporting and keeps session-end distinct from prior stops", async () => {
    const newRunEndUsage = {
      activeCpuMs: 90,
      durationMs: 3_000,
      providerSessionId: "sbx_run_2",
    };
    const timeoutUsage = {
      activeCpuMs: 110,
      durationMs: 4_000,
      providerSessionId: "sbx_run_3",
    };
    const deferredIdleUsage = {
      activeCpuMs: 65,
      durationMs: 2_500,
      providerSessionId: "sbx_run_4",
    };
    const noIdTimeoutUsage = {
      activeCpuMs: 55,
      durationMs: 1_500,
    };

    let resumeBehavior: "noop" | "report-timeout" | "report-no-id" = "noop";
    let endBehavior: "stop-live" | "report-already-stopped" | "report-prior-and-stop-live" =
      "stop-live";

    const provider = defineSandboxProvider({
      name: "test-pending-reason",
      environment: () => ({
        onSessionEnd: async (ctx) => {
          if (endBehavior === "report-already-stopped") {
            ctx.reportStoppedUsage?.(deferredIdleUsage);
            return undefined;
          }
          if (endBehavior === "report-prior-and-stop-live") {
            ctx.reportStoppedUsage?.(deferredIdleUsage);
            ctx.reportStoppedUsage?.(timeoutUsage);
            return newRunEndUsage;
          }
          return newRunEndUsage;
        },
        onSessionIdle: async () => undefined,
        prepare: async () => null,
        resume: async (ctx) => {
          if (resumeBehavior === "report-timeout") {
            ctx.reportStoppedUsage?.(timeoutUsage);
          } else if (resumeBehavior === "report-no-id") {
            ctx.reportStoppedUsage?.(noIdTimeoutUsage);
          }
          return {
            ...mockSandbox().connection,
            stop: async () => undefined,
          };
        },
        start: async () => ({
          connection: {
            ...mockSandbox().connection,
            stop: async () => undefined,
          },
          state: { key: "session-pending" },
        }),
      }),
    });
    const environment = provider.environment({ idleTimeoutMs: 0 });
    const registry: RuntimeSandboxRegistry = {
      sandbox: {
        definition: {
          environment,
          kind: "independent",
          logicalPath: "sandbox.ts",
          revisionHash: "hash",
          selector: defineSandbox(async () => await environment.open()),
          sourceId: "sandbox",
          sourceKind: "module",
        },
        workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
      },
    };

    const first = await ensureSandboxAccess({
      nodeId: "root",
      registry,
      sessionId: "session-pending",
      state: null,
    });
    await first.get();
    await first.stop();
    const afterStopping = await first.captureState();
    expect(afterStopping.pendingStopReason).toBe("requested");

    await first.get();
    const afterReopen = await first.captureState();
    expect(afterReopen.pendingStopReason).toBeUndefined();

    endBehavior = "stop-live";
    await expect(first.end("completed")).resolves.toEqual([
      {
        provider: "test-pending-reason",
        reason: "session-end",
        usage: newRunEndUsage,
      },
    ]);
    await first.release();

    const timeoutReported: unknown[] = [];
    const second = await ensureSandboxAccess({
      nodeId: "root",
      onStopped: (data) => timeoutReported.push(data),
      registry,
      sessionId: "session-pending-timeout",
      state: { pendingStopReason: "requested", session: afterStopping.session },
    });
    resumeBehavior = "noop";
    await second.get();
    const afterSecondResume = await second.captureState();
    expect(afterSecondResume.pendingStopReason).toBeUndefined();
    await second.release();

    const third = await ensureSandboxAccess({
      nodeId: "root",
      onStopped: (data) => timeoutReported.push(data),
      registry,
      sessionId: "session-pending-timeout",
      state: afterSecondResume,
    });
    resumeBehavior = "report-timeout";
    await third.get();
    expect(timeoutReported).toEqual([
      { provider: "test-pending-reason", reason: "stopped", usage: timeoutUsage },
    ]);
    await third.release();

    const fourth = await ensureSandboxAccess({
      nodeId: "root",
      registry,
      sessionId: "session-pending-idle-end",
      state: { session: afterStopping.session },
    });
    await expect(
      fourth.stopIdle({ signal: new AbortController().signal }),
    ).resolves.toBeUndefined();
    const afterIdleStop = await fourth.captureState();
    expect(afterIdleStop.pendingStopReason).toBe("idle");
    endBehavior = "report-already-stopped";
    await expect(fourth.end("expired")).resolves.toEqual([
      {
        provider: "test-pending-reason",
        reason: "idle",
        usage: deferredIdleUsage,
      },
    ]);
    await fourth.release();

    const liveEndWithStalePending = await ensureSandboxAccess({
      nodeId: "root",
      registry,
      sessionId: "session-pending-live-end",
      state: { pendingStopReason: "idle", session: afterStopping.session },
    });
    endBehavior = "stop-live";
    await expect(liveEndWithStalePending.end("completed")).resolves.toEqual([
      {
        provider: "test-pending-reason",
        reason: "session-end",
        usage: newRunEndUsage,
      },
    ]);
    await liveEndWithStalePending.release();

    const bothPriorAndLiveEnd = await ensureSandboxAccess({
      nodeId: "root",
      registry,
      sessionId: "session-pending-both-end",
      state: { pendingStopReason: "idle", session: afterStopping.session },
    });
    endBehavior = "report-prior-and-stop-live";
    await expect(bothPriorAndLiveEnd.end("completed")).resolves.toEqual([
      {
        provider: "test-pending-reason",
        reason: "idle",
        usage: deferredIdleUsage,
      },
      {
        provider: "test-pending-reason",
        reason: "stopped",
        usage: timeoutUsage,
      },
      {
        provider: "test-pending-reason",
        reason: "session-end",
        usage: newRunEndUsage,
      },
    ]);
    await bothPriorAndLiveEnd.release();

    const noIdReported: unknown[] = [];
    const noIdFirst = await ensureSandboxAccess({
      nodeId: "root",
      onStopped: (data) => noIdReported.push(data),
      registry,
      sessionId: "session-pending-no-id",
      state: { pendingStopReason: "requested", session: afterStopping.session },
    });
    resumeBehavior = "noop";
    await noIdFirst.get();
    const afterNoIdReopen = await noIdFirst.captureState();
    await noIdFirst.release();

    const noIdSecond = await ensureSandboxAccess({
      nodeId: "root",
      onStopped: (data) => noIdReported.push(data),
      registry,
      sessionId: "session-pending-no-id",
      state: afterNoIdReopen,
    });
    resumeBehavior = "report-no-id";
    await noIdSecond.get();
    expect(noIdReported).toEqual([
      { provider: "test-pending-reason", reason: "stopped", usage: noIdTimeoutUsage },
    ]);
    await noIdSecond.release();

    const markedRunning = markSandboxRunning(
      {
        sandboxState: {
          lastReportedSessionId: "sbx_prev",
          pendingStopReason: "idle",
          session: afterStopping.session,
        },
      },
      30_000,
    );
    expect(markedRunning.sandboxState).toEqual({
      lastReportedSessionId: "sbx_prev",
      pendingStopReason: "idle",
      running: { idleTimeoutMs: 30_000 },
      session: afterStopping.session,
    });

    const recoveredReported: unknown[] = [];
    const recovered = await ensureSandboxAccess({
      nodeId: "root",
      onStopped: (data) => recoveredReported.push(data),
      registry,
      sessionId: "session-pending-recovered",
      state: markedRunning.sandboxState ?? null,
    });
    resumeBehavior = "report-timeout";
    await recovered.get();
    expect(recoveredReported).toEqual([
      { provider: "test-pending-reason", reason: "idle", usage: timeoutUsage },
    ]);
    await expect(recovered.captureState()).resolves.not.toHaveProperty("pendingStopReason");
    await recovered.release();
  });
});
