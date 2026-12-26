import { afterEach, describe, expect, it, vi } from "vitest";
import { coreHost } from "#context/core-host.js";
import { shutdownActiveSandboxConnections } from "#sandbox/runtime/active-connections.js";
import { runInternalCommand, withConnectionFastPaths } from "#sandbox/runtime/internal-shell.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionKey } from "#context/keys.js";
import { readDurableSession } from "#execution/durable-session-store.js";
import { importConversation, readLegacySnapshot } from "#backcompat/v26/legacy-session/snapshot.js";
import { ensureSandboxAccess } from "#sandbox/ensure.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import { defineParentSandbox, defineSandbox } from "#definitions/authoring/sandbox.js";
import { defineSandboxProvider, type SandboxSessionContext } from "#sandbox/provider.js";
import { SandboxSessionGoneError } from "#shared/sandbox-session-gone-error.js";
import { SandboxTemplateNotProvisionedError } from "#shared/sandbox-template-error.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { RuntimeSandboxRegistry } from "#sandbox/registry.js";
import { loadSandboxPreparedArtifact } from "#sandbox/prepared-artifacts.js";
import type { SandboxState } from "#sandbox/state.js";

vi.mock("#sandbox/prepared-artifacts.js", () => ({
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

  it("keeps ensurePrepared lazy until get(), runs it once per open, and reruns after sandbox recreation", async () => {
    const value = fixture();
    const access = await ensureSandboxAccess({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      nodeId: "__root__",
      registry: value.registry,
      sessionId: "session-lazy",
      state: null,
    });
    let runs = 0;
    access.ensurePrepared?.(async () => {
      runs += 1;
    });

    await access.settle();
    expect(value.start).not.toHaveBeenCalled();
    expect(runs).toBe(0);
    expect(access.wasTouched?.()).toBe(false);

    await access.get();
    expect(value.start).toHaveBeenCalledTimes(1);
    expect(runs).toBe(1);

    await access.get();
    expect(runs).toBe(1);

    await access.delete?.();
    await access.get();
    expect(value.start).toHaveBeenCalledTimes(2);
    expect(runs).toBe(2);
    await access.release();
  });

  it("rotates existing sessions onto a new template when rotateOnTemplateChange is enabled", async () => {
    const onSessionEnd = vi.fn(async () => {});
    const start = vi.fn(
      async (_ctx: unknown, _opts: unknown, artifact: Readonly<{ snapshotId: string }>) => ({
        connection: mockSandbox().connection,
        state: { snapshotId: artifact.snapshotId },
      }),
    );
    const resume = vi.fn(async () => mockSandbox().connection);
    const provider = defineSandboxProvider({
      name: "rotatable",
      environment: () => ({
        onSessionEnd,
        prepare: async () => ({ snapshotId: "v1" }),
        resume,
        start,
      }),
    });
    const environment = provider.environment({ rotateOnTemplateChange: true });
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

    let activeArtifact = { snapshotId: "v1" };
    vi.mocked(loadSandboxPreparedArtifact).mockImplementation(async () => activeArtifact);
    try {
      const first = await ensureSandboxAccess({
        nodeId: "__root__",
        registry,
        sessionId: "session-rotate",
        state: null,
      });
      await first.get();
      const stateAfterV1 = await first.captureState();
      await first.release();
      expect(start).toHaveBeenCalledTimes(1);
      expect(stateAfterV1.session?.templateFingerprint).toBeTypeOf("string");

      const unchanged = await ensureSandboxAccess({
        nodeId: "__root__",
        registry,
        sessionId: "session-rotate",
        state: stateAfterV1,
      });
      await unchanged.get();
      await unchanged.release();
      expect(resume).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(1);
      expect(onSessionEnd).not.toHaveBeenCalled();

      activeArtifact = { snapshotId: "v2" };
      const nonOwner = await ensureSandboxAccess({
        nodeId: "__root__",
        ownsSandbox: false,
        registry,
        sessionId: "session-rotate",
        state: stateAfterV1,
      });
      await nonOwner.get();
      await nonOwner.release();
      expect(onSessionEnd).not.toHaveBeenCalled();
      expect(resume).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenCalledTimes(1);

      const preFlagState = {
        session: {
          providerName: stateAfterV1.session!.providerName,
          state: stateAfterV1.session!.state,
          stateProtocolVersion: stateAfterV1.session!.stateProtocolVersion,
        },
      };
      const adopted = await ensureSandboxAccess({
        nodeId: "__root__",
        registry,
        sessionId: "session-rotate",
        state: preFlagState,
      });
      await adopted.get();
      const stateAfterAdopt = await adopted.captureState();
      await adopted.release();
      expect(onSessionEnd).not.toHaveBeenCalled();
      expect(resume).toHaveBeenCalledTimes(3);
      expect(start).toHaveBeenCalledTimes(1);
      expect(stateAfterAdopt.session?.templateFingerprint).toBeTypeOf("string");

      const rotated = await ensureSandboxAccess({
        nodeId: "__root__",
        registry,
        sessionId: "session-rotate",
        state: stateAfterV1,
      });
      await rotated.get();
      const stateAfterV2 = await rotated.captureState();
      await rotated.release();
      expect(onSessionEnd).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenLastCalledWith(expect.anything(), undefined, { snapshotId: "v2" });
      expect(stateAfterV2.session?.templateFingerprint).not.toBe(
        stateAfterV1.session?.templateFingerprint,
      );
    } finally {
      vi.mocked(loadSandboxPreparedArtifact).mockImplementation(async () => null);
    }
  });
});
