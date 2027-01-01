import { beforeEach, describe, expect, it, vi } from "vitest";

import { ensureSandboxAccess, sandboxIdleTimeoutMs } from "#sandbox/ensure.js";
import type { HarnessSession } from "#harness/types.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { RuntimeSandboxRegistry } from "#sandbox/registry.js";
import { SandboxTerminalCleanupKey, SessionIdKey } from "#context/keys.js";
import { createSessionAgent } from "#definitions/session-agent.js";
import { ChannelKey, SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import { ContextContainer } from "#context/container.js";
import { resolveSessionSandboxTarget } from "#execution/agent-sessions/context.js";
import {
  sandboxProvider,
  sessionSandboxIdleTimeoutMs,
} from "#execution/session/step-scope/providers/sandbox.js";
import { createStubSandboxRegistry } from "#testing/sandbox/stub-sandbox-registry.js";

vi.mock("#sandbox/ensure.js", () => ({
  ensureSandboxAccess: vi.fn(),
  sandboxIdleTimeoutMs: vi.fn(),
}));

function createHarnessSession(): HarnessSession {
  return {
    compaction: {},
    continuationToken: "",
    history: [],
    sessionId: "session_1",
  };
}

function createAgent(input: {
  readonly agentName: string;
  readonly registry: RuntimeSandboxRegistry;
}): SessionAgent {
  const source = createBundledRuntimeCompiledArtifactsSource();
  return createSessionAgent({
    adapters: undefined as never,
    connections: () => undefined,
    delegates: () => ({}),
    harness: async () => ({ activeStages: 0, layers: [], naked: false }),
    id: () => input.agentName,
    name: () => input.agentName,
    reference: () => ({ kind: "bundle", source }),
    revision: async () => "test",
    roster: () => undefined as never,
    sandbox: async () => ({
      registry: input.registry,
      template: { compiledArtifactsSource: source },
    }),
    settings: () => ({}),
    source,
  });
}

describe("sandboxProvider", () => {
  beforeEach(() => {
    vi.mocked(ensureSandboxAccess).mockResolvedValue({
      captureState: vi.fn().mockResolvedValue({ initialized: false, session: null }),
      release: vi.fn().mockResolvedValue(undefined),
      end: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(null),
      stop: vi.fn().mockResolvedValue(undefined),
      open: vi.fn().mockResolvedValue(null),
      prepare: vi.fn(),
      settle: vi.fn().mockResolvedValue(undefined),
      idleTimeoutMs: undefined,
      stopIdle: vi.fn(),
    });
  });

  it("uses explicit sharing metadata for self-delegation even without inheritsParent", async () => {
    const ctx = new ContextContainer();
    const registry: RuntimeSandboxRegistry = createStubSandboxRegistry();
    const parentSandboxState = { initialized: true, session: null };

    ctx.set(SessionAgentKey, createAgent({ agentName: "weather-agent", registry }));
    ctx.set(ChannelKey, {
      kind: "subagent",
      state: { parentSandboxState, sandboxSessionId: "root-sandbox-session" },
    });
    ctx.set(SessionIdKey, "self-child-session");

    await sandboxProvider.create(ctx, createHarnessSession());

    expect(ensureSandboxAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        ownsSandbox: false,
        sessionId: "root-sandbox-session",
        state: parentSandboxState,
      }),
    );
  });

  it("exposes terminal cleanup through a framework-only context key", async () => {
    const ctx = new ContextContainer();
    const registry: RuntimeSandboxRegistry = createStubSandboxRegistry();
    const end = vi.fn().mockResolvedValue(undefined);
    vi.mocked(ensureSandboxAccess).mockResolvedValueOnce({
      captureState: vi.fn().mockResolvedValue({ session: null }),
      release: vi.fn().mockResolvedValue(undefined),
      end,
      get: vi.fn().mockResolvedValue(null),
      stop: vi.fn().mockResolvedValue(undefined),
      open: vi.fn().mockResolvedValue(null),
      prepare: vi.fn(),
      settle: vi.fn().mockResolvedValue(undefined),
      idleTimeoutMs: undefined,
      stopIdle: vi.fn(),
    });
    ctx.set(SessionAgentKey, createAgent({ agentName: "weather-agent", registry }));
    ctx.set(ChannelKey, { kind: "slack" });
    ctx.set(SessionIdKey, "session_1");

    await sandboxProvider.create(ctx, createHarnessSession());
    await ctx.require(SandboxTerminalCleanupKey)("expired");

    expect(end).toHaveBeenCalledExactlyOnceWith("expired");
  });

  it("passes the owning session identity to sandbox access", async () => {
    const ctx = new ContextContainer();
    const registry: RuntimeSandboxRegistry = createStubSandboxRegistry();

    ctx.set(SessionAgentKey, createAgent({ agentName: "weather-agent", registry }));
    ctx.set(ChannelKey, { kind: "slack" });
    ctx.set(SessionIdKey, "session_1");

    await sandboxProvider.create(ctx, createHarnessSession());

    expect(ensureSandboxAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        ownsSandbox: true,
        sessionId: "session_1",
      }),
    );
  });

  it("closes the step's connection when the scope ends, without throwing", async () => {
    const ctx = new ContextContainer();
    ctx.set(
      SessionAgentKey,
      createAgent({ agentName: "weather-agent", registry: createStubSandboxRegistry() }),
    );
    ctx.set(SessionIdKey, "session_1");
    const release = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("interpreter stuck"));
    vi.mocked(ensureSandboxAccess).mockResolvedValue({
      captureState: vi.fn(),
      end: vi.fn(),
      get: vi.fn(),
      release,
      open: vi.fn(),
      prepare: vi.fn(),
      settle: vi.fn(),
      stop: vi.fn(),
      idleTimeoutMs: undefined,
      stopIdle: vi.fn(),
    });
    const created = await sandboxProvider.create(ctx, createHarnessSession());

    await sandboxProvider.dispose?.(created!.value);
    await expect(sandboxProvider.dispose?.(created!.value)).resolves.toBeUndefined();

    expect(release).toHaveBeenCalledTimes(2);
  });

  it("ignores parentSandboxState and sandboxSessionId on non-subagent channel adapters", async () => {
    const ctx = new ContextContainer();
    const registry: RuntimeSandboxRegistry = createStubSandboxRegistry();
    const channelParentState = { initialized: true, session: null };
    const agent = createAgent({ agentName: "weather-agent", registry });

    ctx.set(SessionAgentKey, agent);
    ctx.set(ChannelKey, {
      kind: "slack",
      state: {
        parentSandboxState: channelParentState,
        sandboxSessionId: "other-session",
      },
    });
    ctx.set(SessionIdKey, "current-session");

    await sandboxProvider.create(ctx, createHarnessSession());

    expect(ensureSandboxAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        ownsSandbox: true,
        sessionId: "current-session",
        state: null,
      }),
    );

    expect(
      resolveSessionSandboxTarget(
        {
          parentSandboxState: channelParentState,
          sandboxSessionId: "other-session",
        },
        { sessionId: "current-session" },
        "slack",
      ),
    ).toEqual({
      sandboxSessionId: "current-session",
      sandboxState: undefined,
    });

    expect(
      resolveSessionSandboxTarget(
        {
          parentSandboxState: channelParentState,
          sandboxSessionId: "root-session",
        },
        { sessionId: "child-session" },
        "subagent",
      ),
    ).toEqual({
      sandboxSessionId: "root-session",
      sandboxState: channelParentState,
    });

    vi.mocked(sandboxIdleTimeoutMs).mockClear().mockReturnValue(60_000);
    await expect(
      sessionSandboxIdleTimeoutMs({
        agent,
        channelKind: "http",
        channelState: {
          parentSandboxState: channelParentState,
          sandboxSessionId: "other-session",
        },
        sandboxState: undefined,
        sessionId: "current-session",
      }),
    ).resolves.toBe(60_000);
    expect(sandboxIdleTimeoutMs).toHaveBeenCalledWith(registry, "current-session", undefined);

    vi.mocked(sandboxIdleTimeoutMs).mockClear();
    await expect(
      sessionSandboxIdleTimeoutMs({
        agent,
        channelKind: "subagent",
        channelState: {
          parentSandboxState: channelParentState,
          sandboxSessionId: "root-session",
        },
        sandboxState: undefined,
        sessionId: "child-session",
      }),
    ).resolves.toBeUndefined();
    expect(sandboxIdleTimeoutMs).not.toHaveBeenCalled();
  });
});
