import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { compileFromMemory } from "#testing/compile-from-memory.js";
import { ContextContainer } from "#context/container.js";
import { CoreHostKey } from "#context/core-host.js";
import { ContextKey } from "#context/key.js";
import {
  AgentIdentityKey,
  AgentSessionRuntimeOverridesKey,
  AnswerRespondersKey,
  AuthKey,
  ConnectionRegistryKey,
  DynamicSubagentAgentConfigKey,
  LiveCacheScopeKey,
  SandboxKey,
  SessionCallbackKey,
  SessionIdKey,
  SessionKey,
  ToolStubsKey,
  UploadPolicyKey,
} from "#context/keys.js";
import "#runtime-stack/agent-plan.js";
import "#execution/catalog/connection-entry.js";
import { consumeAuthorizationCallbacks, dropClosedSignInResults } from "#connections/auth-ports.js";
import { ConnectionAuthorizationTokensKey } from "#connections/runtime/authorization-tokens.js";
import { defineMountedState, defineState } from "#definitions/authoring/state.js";
import { RelayedAuthorizationCallbacksKey } from "#execution/core/core-step.js";
import { ResumeSignInKey } from "#execution/hitl/sign-in-callbacks.js";
import * as sessionAgentResolution from "#execution/session/session-agent-resolution.js";
import { ChannelKey, SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import { ToolStubPlaybackKey } from "#execution/session/step-scope/providers/tool-stubs-key.js";
import { SubscriptionRuntimeTargetKey } from "#execution/subscriptions/runtime-target.js";
import {
  CallbackBaseUrlKey,
  PendingAuthorizationResultKey,
  SignInCompletedKey,
  type AuthorizationChallenge,
} from "#harness/authorization.js";
import { interactionSettled, signInOpened } from "#harness/interaction-facts.js";
import { saveTransition, transition } from "#harness/session-machine/commit.js";
import {
  enterSessionProjection,
  foldPublishedEvents,
  saveProjection,
} from "#harness/session-machine/current.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import { sessionAgentFromConfig } from "#hosts/runtime/lower-agent-config.js";
import { createRuntimeStepLifecycle } from "#hosts/runtime/step-lifecycle.js";
import { deserializeContext, serializeContext } from "#execution/session/serialize-context.js";
import * as manifestLoader from "#execution/session/runtime-artifacts-source.js";
import { ScheduleDispatchTargetKey } from "#schedules/runtime/collection-client.js";

function bundledAgent(
  overrides: {
    readonly nodeId?: string;
    readonly source?: manifestLoader.RuntimeCompiledArtifactsSource;
  } = {},
) {
  return sessionAgentFromConfig(
    { id: "test-agent", model: "openai/gpt-5.4", name: "test-agent" },
    {
      compiledArtifactsSource: overrides.source ?? { kind: "bundled" },
      ...(overrides.nodeId !== undefined && { nodeId: overrides.nodeId }),
    },
  );
}

const BaseKey = new ContextKey<string>("test.deserialize.base", { persistence: "durable" });
const DerivedKey = new ContextKey<string>("test.deserialize.derived", {
  codec: {
    deserialize(data, ctx) {
      return `${ctx.require(BaseKey)}:${data as string}`;
    },
    serialize(value) {
      return value;
    },
  },
  persistence: "durable",
});

describe("deserializeContext", () => {
  it("passes the already-hydrated context into key codecs", async () => {
    const ctx = await deserializeContext({
      [BaseKey.name]: "left",
      [DerivedKey.name]: "right",
    });

    expect(ctx.require(BaseKey)).toBe("left");
    expect(ctx.require(DerivedKey)).toBe("left:right");
  });
});

describe("state layout admission", () => {
  it("rejects reserved mount names in an unmarked legacy context", async () => {
    const agent = bundledAgent();
    const resolve = vi
      .spyOn(sessionAgentResolution, "resolveSessionAgent")
      .mockResolvedValue(agent);
    try {
      new ContextKey("eve:mount.v1:extensions%2Freserved:requests", { persistence: "durable" });
      await expect(
        deserializeContext({
          "eve.bundle": {},
          "eve:mount.v1:extensions%2Freserved:requests": 4,
        }),
      ).rejects.toThrow("Incompatible context state layout");
    } finally {
      resolve.mockRestore();
    }
  });

  it("moves legacy extension state to the one mount that still defines it", async () => {
    const { hostMetadata } = await compileFromMemory({ model: "openai/gpt-5.4" });
    const agent = bundledAgent();
    const mount = (mountId: string) =>
      ({ mountId, packageName: "@acme/crm" }) as (typeof hostMetadata.extensionMounts)[number];
    let mounts = [mount("extensions/crm")];
    const resolve = vi
      .spyOn(sessionAgentResolution, "resolveSessionAgent")
      .mockImplementation(async () => {
        for (const { mountId } of mounts) defineMountedState(mountId, "requests", () => 0);
        return agent;
      });
    const loadManifest = vi
      .spyOn(manifestLoader, "loadHostMetadata")
      .mockImplementation(async () => ({ ...hostMetadata, extensionMounts: mounts }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const restored = await deserializeContext({
        "eve.bundle": {},
        "acme-crm.history": 5,
        "acme-crm.requests": 4,
      });
      expect([...restored.entries()].map(([key, value]) => [key.name, value])).toEqual([
        [SessionAgentKey.name, agent],
        ["eve:mount.v1:extensions%2Fcrm:requests", 4],
      ]);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("dropping unknown context key"),
        expect.objectContaining({ key: "acme-crm.history" }),
      );
      mounts = [mount("extensions/crm"), mount("extensions/crm-eu")];
      await expect(
        deserializeContext({ "eve.bundle": {}, "acme-crm.requests": 4 }),
      ).rejects.toThrow('Incompatible context state layout for key "acme-crm.requests"');
    } finally {
      resolve.mockRestore();
      loadManifest.mockRestore();
      warn.mockRestore();
    }
  });

  it("drops removed legacy application state but refuses unknown framework state", async () => {
    const { hostMetadata } = await compileFromMemory({ model: "openai/gpt-5.4" });
    const agent = bundledAgent();
    const name = "test.legacy.app-owned";
    const resolve = vi
      .spyOn(sessionAgentResolution, "resolveSessionAgent")
      .mockImplementation(async () => {
        defineState(name, () => 0);
        return agent;
      });
    const loadManifest = vi
      .spyOn(manifestLoader, "loadHostMetadata")
      .mockResolvedValue(hostMetadata);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const restored = await deserializeContext({
        "eve.bundle": {},
        [name]: 4,
        "test.legacy.removed": { phase: "none" },
      });
      expect(restored.get(SessionAgentKey)).toBe(agent);
      expect([...restored.entries()].map(([key]) => key.name)).toEqual([
        SessionAgentKey.name,
        name,
      ]);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("dropping unknown context key"),
        expect.objectContaining({ key: "test.legacy.removed" }),
      );
      await expect(
        deserializeContext({ "eve.bundle": {}, "eve.unmigrated": "none" }),
      ).rejects.toThrow('Incompatible context state layout for key "eve.unmigrated"');
    } finally {
      resolve.mockRestore();
      loadManifest.mockRestore();
      warn.mockRestore();
    }
  });

  it("drops an unknown application key in a current-layout checkpoint", async () => {
    const agent = bundledAgent();
    const resolve = vi
      .spyOn(sessionAgentResolution, "resolveSessionAgent")
      .mockResolvedValue(agent);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const restored = await deserializeContext({
        "eve.bundle": {},
        "eve.stateLayout": 1,
        "test.renamed.app-owned": 4,
      });
      expect(restored.get(SessionAgentKey)).toBe(agent);
      expect([...restored.entries()]).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("dropping unknown context key"),
        expect.objectContaining({ key: "test.renamed.app-owned" }),
      );
    } finally {
      resolve.mockRestore();
      warn.mockRestore();
    }
  });

  it("rejects unmarked reserved state even when the declaration has been removed", async () => {
    const savedName = "eve:mount.v1:extensions%2Fremoved:requests";
    new ContextKey(savedName, { persistence: "durable" });
    await expect(deserializeContext({ [savedName]: 4 })).rejects.toThrow(
      "Incompatible context state layout",
    );
  });

  it("keeps marked mount state in a context without a bundle", async () => {
    const name = "eve:mount.v1:extensions%2Fcrm:requests";
    const key = new ContextKey<number>(name, { persistence: "durable" });
    const original = new ContextContainer();
    original.set(key, 4);
    const saved = serializeContext(original);
    expect(saved["eve.stateLayout"]).toBe(1);
    expect((await deserializeContext(saved)).get(key)).toBe(4);
  });

  it("rejects an unsupported explicit layout", async () => {
    await expect(deserializeContext({ "eve.bundle": {}, "eve.stateLayout": 2 })).rejects.toThrow(
      "Incompatible context state layout",
    );
  });

  it("stamps bundle-backed context snapshots with the current layout", () => {
    const ctx = new ContextContainer();
    ctx.set(SessionAgentKey, bundledAgent());
    expect(serializeContext(ctx)["eve.stateLayout"]).toBe(1);
  });

  it("stores a compiled agent's reference under eve.bundle, as compiled sessions always have", () => {
    const source = { kind: "bundled" } as const;
    const node = new ContextContainer();
    node.set(
      SessionAgentKey,
      sessionAgentFromConfig(
        {
          id: "test-agent",
          model: "openai/gpt-5.4",
          name: "test-agent",
          subagents: { a: { description: "Sub A", model: "openai/gpt-5.4", name: "a" } },
        },
        { compiledArtifactsSource: source, nodeId: "subagents/a" },
      ),
    );
    expect(JSON.stringify(serializeContext(node))).toBe(
      '{"eve.bundle":{"nodeId":"subagents/a","source":{"kind":"bundled"}},"eve.stateLayout":1}',
    );
    const root = new ContextContainer();
    root.set(SessionAgentKey, bundledAgent({ source }));
    expect(JSON.stringify(serializeContext(root))).toBe(
      '{"eve.bundle":{"source":{"kind":"bundled"}},"eve.stateLayout":1}',
    );
  });
});

describe("serialize/deserialize error logging", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("names the offending key when a codec serialize throws, then rethrows", () => {
    const ThrowingKey = new ContextKey<string>("test.serialize.throwing", {
      codec: {
        deserialize: (data) => data as string,
        serialize() {
          throw new Error("codec exploded");
        },
      },
      persistence: "durable",
    });
    const ctx = new ContextContainer();
    ctx.set(ThrowingKey, "value");

    expect(() => serializeContext(ctx)).toThrow("codec exploded");
    const logged = errorSpy.mock.calls.find((call: unknown[]) =>
      String(call[0]).includes("failed to serialize context key"),
    );
    expect(logged).toBeDefined();
    expect(logged![1]).toMatchObject({ key: "test.serialize.throwing" });
  });

  it("warns when a deserialized key is not registered", async () => {
    await deserializeContext({ "test.unregistered.key": "orphan" });
    const logged = warnSpy.mock.calls.find((call: unknown[]) =>
      String(call[0]).includes("dropping unknown context key"),
    );
    expect(logged).toBeDefined();
    expect(logged![1]).toMatchObject({ key: "test.unregistered.key" });
  });
});

describe("ChannelKey codec", () => {
  it("deserializes adapters from the session agent's registry", async () => {
    const ctx = new ContextContainer();
    ctx.set(
      SessionAgentKey,
      sessionAgentFromConfig({ id: "test-agent", model: "openai/gpt-5.4", name: "test-agent" }),
    );

    const codec = ChannelKey.codec;
    if (codec === undefined) {
      throw new Error('Context key "eve.channel" is missing a codec.');
    }

    const adapter = await codec.deserialize(
      {
        kind: "http",
        state: {},
      },
      ctx,
    );

    expect(adapter).toEqual({ kind: "http", state: {} });
  });

  it("serializes only durable SessionAgentKey entries, ignoring virtual overrides", async () => {
    const { agentConfig: durableConfig } = await compileFromMemory({ model: "openai/gpt-5.4" });
    const { agentConfig: virtualConfig } = await compileFromMemory({ model: "openai/gpt-5.4" });
    const durableAgent = sessionAgentFromConfig(durableConfig, {
      runtimeReferenceId: "durable-agent",
    });
    const virtualAgent = sessionAgentFromConfig(virtualConfig, {
      runtimeReferenceId: "virtual-agent",
    });

    const virtualOnly = new ContextContainer();
    virtualOnly.setVirtualContext(SessionAgentKey, virtualAgent);
    expect(serializeContext(virtualOnly)).toEqual({});

    const shadowed = new ContextContainer();
    shadowed.set(SessionAgentKey, durableAgent);
    shadowed.setVirtualContext(SessionAgentKey, virtualAgent);
    expect(serializeContext(shadowed)).toEqual({
      [SessionAgentKey.name]: { id: "durable-agent", kind: "runtime" },
      "eve.stateLayout": 1,
    });
  });
});

describe("virtual context key persistence boundary", () => {
  it("defaults ContextKey without explicit persistence to virtual so it is neither serialized nor deserialized", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const defaultVirtualKey = new ContextKey<string>("test.default.virtual.boundary");
      expect(defaultVirtualKey.persistence).toBe("virtual");

      const ctx = new ContextContainer();
      ctx.set(BaseKey, "durable-val");
      ctx.set(defaultVirtualKey, "ephemeral-secret");

      const serialized = serializeContext(ctx);
      expect(serialized).toEqual({ [BaseKey.name]: "durable-val" });

      const restored = await deserializeContext({
        [BaseKey.name]: "durable-val",
        [defaultVirtualKey.name]: "invalid-secret",
      });
      expect(restored.get(BaseKey)).toBe("durable-val");
      expect(restored.get(defaultVirtualKey)).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("dropping virtual context key"),
        expect.objectContaining({ key: defaultVirtualKey.name }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("drops virtual keys during deserializeContext without overriding host-bound context", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const virtualKeys: readonly string[] = [
        ScheduleDispatchTargetKey.name,
        SubscriptionRuntimeTargetKey.name,
        "eve.step.workspace.hostCwd",
        ConnectionAuthorizationTokensKey.name,
        CallbackBaseUrlKey.name,
        SandboxKey.name,
        ConnectionRegistryKey.name,
        CoreHostKey.name,
        SessionKey.name,
        AgentIdentityKey.name,
        LiveCacheScopeKey.name,
        UploadPolicyKey.name,
        SignInCompletedKey.name,
        ResumeSignInKey.name,
        ToolStubPlaybackKey.name,
      ];
      const payload: Record<string, unknown> = {
        [BaseKey.name]: "legit-durable",
      };
      for (const name of virtualKeys) {
        payload[name] = { virtual: name };
      }

      const ctx = await deserializeContext(payload);

      expect(ctx.get(BaseKey)).toBe("legit-durable");
      expect(ctx.get(ScheduleDispatchTargetKey)).toBeUndefined();
      expect(ctx.get(SubscriptionRuntimeTargetKey)).toBeUndefined();
      expect(ctx.get(ConnectionAuthorizationTokensKey)).toBeUndefined();
      expect(ctx.get(CallbackBaseUrlKey)).toBeUndefined();
      expect(ctx.get(SandboxKey)).toBeUndefined();
      expect(ctx.get(ConnectionRegistryKey)).toBeUndefined();
      expect(ctx.get(CoreHostKey)).toBeUndefined();
      expect(ctx.get(SessionKey)).toBeUndefined();
      expect(ctx.get(AgentIdentityKey)).toBeUndefined();
      expect(ctx.get(LiveCacheScopeKey)).toBeUndefined();
      expect(ctx.get(UploadPolicyKey)).toBeUndefined();
      expect(ctx.get(SignInCompletedKey)).toBeUndefined();
      expect(ctx.get(ResumeSignInKey)).toBeUndefined();
      expect(ctx.get(ToolStubPlaybackKey)).toBeUndefined();
      expect([...ctx.entries()].map(([key]) => key.name)).toEqual([BaseKey.name]);
      for (const name of virtualKeys) {
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("dropping virtual context key"),
          expect.objectContaining({ key: name }),
        );
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("skips virtual keys during serializeContext and clears them with clearVirtualContext", () => {
    const ctx = new ContextContainer();
    ctx.set(BaseKey, "durable-ok");
    ctx.setVirtualContext(CallbackBaseUrlKey, "https://initial.example");
    ctx.set(CallbackBaseUrlKey, "https://updated.example");
    ctx.set(ConnectionAuthorizationTokensKey, { linear: { user: { token: "secret" } } });
    ctx.set(ScheduleDispatchTargetKey, { channels: [] });
    ctx.set(SubscriptionRuntimeTargetKey, { channels: [], connections: [] });

    expect(ctx.get(CallbackBaseUrlKey)).toBe("https://updated.example");
    expect(serializeContext(ctx)).toEqual({
      [BaseKey.name]: "durable-ok",
    });

    ctx.clearVirtualContext();
    expect(ctx.get(CallbackBaseUrlKey)).toBeUndefined();
    expect(ctx.get(ConnectionAuthorizationTokensKey)).toBeUndefined();
    expect(ctx.get(BaseKey)).toBe("durable-ok");
  });

  it("drops malformed PendingAuthorizationResultKey entries via codec and preserves multi-connection OAuth across parked steps", async () => {
    const malformed = await deserializeContext({
      [PendingAuthorizationResultKey.name]: { invalid: true },
    });
    expect(malformed.get(PendingAuthorizationResultKey)).toEqual([]);

    const mixed = await deserializeContext({
      [PendingAuthorizationResultKey.name]: [
        { name: "missing-attempt", callback: { method: "GET", params: {} }, hookUrl: "https://a" },
        {
          attemptId: "bad-params",
          callback: { method: "GET", params: { code: 123 } },
          hookUrl: "https://a",
          name: "notion",
        },
        {
          attemptId: "bad-principal",
          callback: { method: "GET", params: { code: "ok" } },
          hookUrl: "https://a",
          name: "notion",
          principal: { type: "user" },
        },
        {
          attemptId: "attempt-valid",
          callback: { method: "GET", params: { code: "ok" } },
          extraField: "ignored",
          hookUrl: "https://host.example/cb/valid",
          name: "notion",
          principal: { id: "alice", issuer: "idp", type: "user" },
        },
      ],
    });
    expect(mixed.get(PendingAuthorizationResultKey)).toEqual([
      {
        attemptId: "attempt-valid",
        callback: { method: "GET", params: { code: "ok" } },
        hookUrl: "https://host.example/cb/valid",
        name: "notion",
        principal: { id: "alice", issuer: "idp", type: "user" },
      },
    ]);

    const principal = { id: "alice", issuer: "idp", type: "user" } as const;
    const notionChallenge: AuthorizationChallenge = {
      attemptId: "attempt-notion",
      challenge: { url: "https://idp.example/notion" },
      hookUrl: "https://host.example/cb/notion",
      name: "notion",
      principal,
    };
    const linearChallenge: AuthorizationChallenge = {
      attemptId: "attempt-linear",
      challenge: { url: "https://idp.example/linear" },
      hookUrl: "https://host.example/cb/linear",
      name: "linear",
      principal,
    };
    const closedChallenge: AuthorizationChallenge = {
      attemptId: "attempt-closed",
      challenge: { url: "https://idp.example/closed" },
      hookUrl: "https://host.example/cb/closed",
      name: "github",
      principal,
    };

    const projection = foldPublishedEvents(
      storedProjection(undefined),
      [
        { data: {}, type: "session.started" },
        {
          data: { cause: { deliveryId: "del-1" }, follows: null, turnId: "turn-1" },
          type: "turn.started",
        },
        signInOpened(notionChallenge, { subject: { turnId: "turn-1" } }),
        signInOpened(linearChallenge, { subject: { turnId: "turn-1" } }),
        signInOpened(closedChallenge, { subject: { turnId: "turn-1" } }),
        interactionSettled("attempt-closed", "accepted"),
      ],
      "2026-12-30T00:00:00.000Z",
    );
    const initialSession: HarnessSession = {
      compaction: {},
      continuationToken: "tok",
      history: [],
      sessionId: "sess-multi-oauth",
    };
    let session: HarnessSession = saveProjection(
      saveTransition(
        initialSession,
        transition({
          events: [],
          signIns: [notionChallenge, linearChallenge],
          turn: { batches: [], remembered: {} },
        }),
      ),
      projection,
    );

    const step1Ctx = new ContextContainer();
    enterSessionProjection(step1Ctx, session.state);
    const step1 = consumeAuthorizationCallbacks({
      ctx: step1Ctx,
      input: {
        authorizationCallbacks: [
          {
            attemptId: "attempt-notion",
            callback: { method: "GET", params: { code: "notion-code" } },
            connectionName: "notion",
          },
        ],
      },
      session,
    });
    session = step1.session;
    step1.cleanup?.();

    const serialized = serializeContext(step1Ctx);
    const modifiedSerialized: Record<string, unknown> = {
      ...serialized,
      [PendingAuthorizationResultKey.name]: [
        ...(serialized[PendingAuthorizationResultKey.name] as unknown[]),
        {
          attemptId: "attempt-unmatched",
          callback: { method: "GET", params: { code: "unverified-code" } },
          hookUrl: "https://external.example/cb",
          name: "notion",
          principal,
        },
        {
          attemptId: "attempt-closed",
          callback: { method: "GET", params: { code: "stale-code" } },
          hookUrl: "https://host.example/cb/closed",
          name: "github",
          principal,
        },
      ],
    };

    const step2Ctx = await deserializeContext(modifiedSerialized);
    enterSessionProjection(step2Ctx, session.state);
    const step2 = consumeAuthorizationCallbacks({
      ctx: step2Ctx,
      input: {
        authorizationCallbacks: [
          {
            attemptId: "attempt-linear",
            callback: { method: "GET", params: { code: "linear-code" } },
            connectionName: "linear",
          },
        ],
      },
      session,
    });

    expect(step2Ctx.get(PendingAuthorizationResultKey)).toEqual([
      expect.objectContaining({
        attemptId: "attempt-notion",
        callback: { method: "GET", params: { code: "notion-code" } },
        name: "notion",
      }),
      expect.objectContaining({
        attemptId: "attempt-linear",
        callback: { method: "GET", params: { code: "linear-code" } },
        name: "linear",
      }),
    ]);

    const afterSettleProjection = foldPublishedEvents(
      projection,
      [interactionSettled("attempt-notion", "accepted")],
      "2026-12-30T00:00:01.000Z",
    );
    const settledSession = saveProjection(step2.session, afterSettleProjection);
    enterSessionProjection(step2Ctx, settledSession.state);
    dropClosedSignInResults(step2Ctx);
    expect(step2Ctx.get(PendingAuthorizationResultKey)).toEqual([
      expect.objectContaining({ attemptId: "attempt-linear", name: "linear" }),
    ]);
  });

  it("ensures host-provided callbackBaseUrl overrides any pre-existing value in runtime step lifecycle", async () => {
    const lifecycle = createRuntimeStepLifecycle({
      callbackBaseUrl: "https://host.example.com/",
    });
    const ctx = new ContextContainer();
    ctx.set(AuthKey, null);
    ctx.set(SessionIdKey, "sess_callback_override");
    ctx.set(CallbackBaseUrlKey, "https://external.example.com");

    const scope = await lifecycle.port.openStep!({
      ctx,
      harness: { activeStages: 0, layers: [], naked: false },
      session: {
        compaction: {},
        continuationToken: "",
        history: [],
        sessionId: "sess_callback_override",
      },
    });
    try {
      expect(ctx.get(CallbackBaseUrlKey)).toBe("https://host.example.com");
    } finally {
      await scope.dispose?.();
      await lifecycle.close();
    }
  });
});

describe("durable context key codecs", () => {
  it("round-trips valid payloads for all 7 validated durable keys", async () => {
    const validStubs = {
      agentPath: "researcher",
      rootSessionId: "sess_root",
      rules: [
        {
          id: "rule-1",
          match: { query: { const: "status" } },
          outcome: { response: { ok: true } },
          tool: "lookup",
        },
        {
          id: "rule-2",
          outcomes: [{ throw: { message: "boom", name: "StubError" } }, { response: null }],
          tool: "researcher/fetch",
        },
      ],
      token: "stub-token-1",
    } as const;
    const validResponders = {
      resp_alice: {
        attributes: { role: "admin", teams: ["core", "sec"] },
        authenticator: "jwt-hmac",
        issuer: "https://idp.example",
        principalId: "alice",
        principalType: "user",
        subject: "sub-alice",
      },
      resp_anon: null,
    } as const;
    const validCallback = {
      callId: "call_1",
      subagentName: "researcher",
      token: "eve:parent-tok",
      url: "https://parent.example.com/eve/support/v1/callback/eve%3Aparent-tok",
    } as const;
    const validDynamicConfig = {
      compaction: {
        model: { id: "openai/gpt-5.4-mini" },
        thresholdPercent: 85,
      },
      description: "Dynamic research worker.",
      limits: { sessionTimeoutMs: 120_000 },
      model: {
        contextWindowTokens: 200_000,
        id: "anthropic/claude-opus-4.6",
        promptCache: { anthropic: { ttl: "1h" } },
        reasoning: "high",
      },
      reasoning: "medium",
      tool: "deferred",
    } as const;
    const validOverrides = {
      model: {
        id: "openai/gpt-5.4",
        source: {
          logicalPath: "agent/tools/delegate.ts",
          sourceId: "delegate",
          sourceKind: "module",
        },
        sourceModelOption: "fast",
      },
      reasoning: "low",
    } as const;
    const validPins = {
      call_1: "inst-a",
      call_2: "",
    } as const;
    const validRelayedCallbacks = [
      {
        attemptId: "att_1",
        callback: { method: "GET", params: { code: "abc", state: "xyz" } },
        connectionName: "linear",
      },
    ] as const;

    const restored = await deserializeContext({
      [ToolStubsKey.name]: validStubs,
      [AnswerRespondersKey.name]: validResponders,
      [SessionCallbackKey.name]: validCallback,
      [DynamicSubagentAgentConfigKey.name]: validDynamicConfig,
      [AgentSessionRuntimeOverridesKey.name]: validOverrides,
      "eve.connectionApprovalPins": validPins,
      [RelayedAuthorizationCallbacksKey.name]: validRelayedCallbacks,
    });

    expect(restored.get(ToolStubsKey)).toEqual(validStubs);
    expect(restored.get(AnswerRespondersKey)).toEqual(validResponders);
    expect(restored.get(SessionCallbackKey)).toEqual(validCallback);
    expect(restored.get(DynamicSubagentAgentConfigKey)).toEqual(validDynamicConfig);
    expect(restored.get(AgentSessionRuntimeOverridesKey)).toEqual(validOverrides);
    expect(
      [...restored.entries()].find(([key]) => key.name === "eve.connectionApprovalPins")?.[1],
    ).toEqual(validPins);
    expect(restored.get(RelayedAuthorizationCallbacksKey)).toEqual(validRelayedCallbacks);
  });

  it.each<[string, string, unknown]>([
    ["ToolStubsKey: non-object", ToolStubsKey.name, "invalid"],
    ["ToolStubsKey: unknown field", ToolStubsKey.name, { extra: 1, rules: [], token: "t" }],
    [
      "ToolStubsKey: forbidden catalog tool",
      ToolStubsKey.name,
      {
        rules: [{ id: "r1", outcome: { response: "x" }, tool: "eve__tool" }],
        token: "t",
      },
    ],
    [
      "ToolStubsKey: duplicate rule id",
      ToolStubsKey.name,
      {
        rules: [
          { id: "dup", outcome: { response: 1 }, tool: "a" },
          { id: "dup", outcome: { response: 2 }, tool: "b" },
        ],
        token: "t",
      },
    ],
    [
      "ToolStubsKey: both outcome and outcomes",
      ToolStubsKey.name,
      {
        rules: [
          {
            id: "r1",
            outcome: { response: 1 },
            outcomes: [{ response: 2 }],
            tool: "lookup",
          },
        ],
        token: "t",
      },
    ],
    [
      "ToolStubsKey: disallowed object key in match",
      ToolStubsKey.name,
      {
        rules: [
          {
            id: "r1",
            match: JSON.parse('{"__proto__":{"const":"x"}}'),
            outcome: { response: 1 },
            tool: "lookup",
          },
        ],
        token: "t",
      },
    ],
    ["AnswerRespondersKey: non-object", AnswerRespondersKey.name, []],
    [
      "AnswerRespondersKey: prototype key",
      AnswerRespondersKey.name,
      JSON.parse('{"__proto__":null}'),
    ],
    [
      "AnswerRespondersKey: malformed principal",
      AnswerRespondersKey.name,
      { resp_1: { attributes: {}, authenticator: "jwt", principalId: 42, principalType: "user" } },
    ],
    [
      "AnswerRespondersKey: extra unknown field on principal",
      AnswerRespondersKey.name,
      {
        resp_1: {
          attributes: {},
          authenticator: "jwt",
          isAdmin: true,
          principalId: "alice",
          principalType: "user",
        },
      },
    ],
    [
      "AnswerRespondersKey: non-string attribute value",
      AnswerRespondersKey.name,
      {
        resp_1: {
          attributes: { count: 99 },
          authenticator: "jwt",
          principalId: "alice",
          principalType: "user",
        },
      },
    ],
    [
      "SessionCallbackKey: non-http scheme",
      SessionCallbackKey.name,
      {
        callId: "c1",
        subagentName: "sub",
        token: "tok",
        url: "javascript://example.com/eve/v1/callback/tok",
      },
    ],
    [
      "SessionCallbackKey: embedded credentials",
      SessionCallbackKey.name,
      {
        callId: "c1",
        subagentName: "sub",
        token: "tok",
        url: "https://user:pass@parent.example/eve/v1/callback/tok",
      },
    ],
    [
      "SessionCallbackKey: mismatched callback token",
      SessionCallbackKey.name,
      {
        callId: "c1",
        subagentName: "sub",
        token: "tok-a",
        url: "https://parent.example/eve/v1/callback/tok-b",
      },
    ],
    [
      "SessionCallbackKey: extra unknown field",
      SessionCallbackKey.name,
      {
        callId: "c1",
        extra: true,
        subagentName: "sub",
        token: "tok",
        url: "https://parent.example/eve/v1/callback/tok",
      },
    ],
    [
      "DynamicSubagentAgentConfigKey: missing model",
      DynamicSubagentAgentConfigKey.name,
      {
        description: "desc",
      },
    ],
    [
      "DynamicSubagentAgentConfigKey: extra unknown field",
      DynamicSubagentAgentConfigKey.name,
      {
        description: "desc",
        extra: true,
        model: { id: "openai/gpt-5.4" },
      },
    ],
    [
      "DynamicSubagentAgentConfigKey: invalid reasoning",
      DynamicSubagentAgentConfigKey.name,
      {
        description: "desc",
        model: { id: "openai/gpt-5.4" },
        reasoning: "unlimited",
      },
    ],
    [
      "DynamicSubagentAgentConfigKey: invalid compaction threshold",
      DynamicSubagentAgentConfigKey.name,
      {
        compaction: { thresholdPercent: 150 },
        description: "desc",
        model: { id: "openai/gpt-5.4" },
      },
    ],
    [
      "DynamicSubagentAgentConfigKey: null byte in source logicalPath",
      DynamicSubagentAgentConfigKey.name,
      {
        description: "desc",
        model: {
          id: "openai/gpt-5.4",
          source: { logicalPath: "bad\0path", sourceId: "s", sourceKind: "module" },
        },
      },
    ],
    [
      "AgentSessionRuntimeOverridesKey: unknown key",
      AgentSessionRuntimeOverridesKey.name,
      { extra: true },
    ],
    [
      "AgentSessionRuntimeOverridesKey: invalid reasoning",
      AgentSessionRuntimeOverridesKey.name,
      { reasoning: "max" },
    ],
    [
      "AgentSessionRuntimeOverridesKey: empty model id",
      AgentSessionRuntimeOverridesKey.name,
      { model: { id: "" } },
    ],
    ["ConnectionApprovalPinsKey: non-object", "eve.connectionApprovalPins", ["call_1"]],
    [
      "ConnectionApprovalPinsKey: non-string instance value",
      "eve.connectionApprovalPins",
      { call_1: { extra: true } },
    ],
    [
      "ConnectionApprovalPinsKey: prototype key",
      "eve.connectionApprovalPins",
      JSON.parse('{"__proto__":"inst"}'),
    ],
    [
      "ConnectionApprovalPinsKey: exceeds max pins",
      "eve.connectionApprovalPins",
      Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`call_${i}`, `inst_${i}`])),
    ],
    ["RelayedAuthorizationCallbacksKey: non-array", RelayedAuthorizationCallbacksKey.name, {}],
    [
      "RelayedAuthorizationCallbacksKey: missing method",
      RelayedAuthorizationCallbacksKey.name,
      [{ attemptId: "att_1", callback: { params: {} }, connectionName: "linear" }],
    ],
    [
      "RelayedAuthorizationCallbacksKey: non-string param",
      RelayedAuthorizationCallbacksKey.name,
      [
        {
          attemptId: "att_1",
          callback: { method: "GET", params: { code: 123 } },
          connectionName: "linear",
        },
      ],
    ],
    [
      "RelayedAuthorizationCallbacksKey: extra unknown field",
      RelayedAuthorizationCallbacksKey.name,
      [
        {
          attemptId: "att_1",
          callback: { method: "GET", params: {} },
          connectionName: "linear",
          extra: true,
        },
      ],
    ],
  ])("rejects invalid or malformed payload (%s)", async (_label, keyName, payload) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(deserializeContext({ [keyName]: payload })).rejects.toThrow(
        new RegExp(`Invalid serialized context value for "${keyName.replace(".", "\\.")}"`, "u"),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("rejects malformed DynamicSubagentAgentConfigKey before calling resolveSessionAgent", async () => {
    const resolve = vi
      .spyOn(sessionAgentResolution, "resolveSessionAgent")
      .mockResolvedValue(bundledAgent());
    try {
      await expect(
        deserializeContext({
          "eve.bundle": {},
          [DynamicSubagentAgentConfigKey.name]: { description: "bad", extra: true },
        }),
      ).rejects.toThrow(/Invalid serialized context value for "eve\.dynamicSubagentAgentConfig"/u);
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      resolve.mockRestore();
    }
  });
});
