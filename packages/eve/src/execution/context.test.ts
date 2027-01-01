import { describe, expect, it, vi } from "vitest";

import type { ChannelAdapter } from "#channel/adapter.js";
import { ContextContainer, loadContext } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import {
  AuthKey,
  InitiatorAuthKey,
  ParentSessionKey,
  type SessionAuthContext,
  SessionIdKey,
  SessionKey,
} from "#context/keys.js";
import { ChannelKey } from "#execution/session/runtime-context-keys.js";
import { runStep } from "#execution/session/step-scope/run-step.js";
import { sessionProvider } from "#execution/session/step-scope/providers/session.js";
import { deserializeContext, serializeContext } from "#execution/session/serialize-context.js";
import { positionState } from "#testing/session-machine.js";
import type { HarnessSession } from "#harness/types.js";

vi.mock("#sandbox/ensure.js", () => ({
  ensureSandboxAccess: vi.fn().mockResolvedValue({
    captureState: vi.fn().mockResolvedValue({ initialized: false, session: null }),
    get: vi.fn().mockResolvedValue(null),
  }),
}));

function createStubSession(overrides: Partial<HarnessSession> = {}): HarnessSession {
  return {
    compaction: {},
    continuationToken: "test-token",
    history: [],
    sessionId: "sess-test",
    ...overrides,
  };
}

function createSessionWithEmissionState(input: {
  readonly state: {
    readonly sequence: number;
    readonly stepIndex: number;
    readonly turnId: string;
  };
}): HarnessSession {
  return createStubSession({ state: positionState(input.state) });
}

function createSeedContext(overrides?: {
  auth?: SessionAuthContext | null;
  channel?: ChannelAdapter;
  initiatorAuth?: SessionAuthContext | null;
  parent?: {
    readonly callId: string;
    readonly rootSessionId: string;
    readonly sessionId: string;
    readonly turn: {
      readonly id: string;
      readonly sequence: number;
    };
  };
  sessionId?: string;
}): ContextContainer {
  const ctx = new ContextContainer();
  ctx.set(AuthKey, overrides?.auth ?? null);
  ctx.set(ChannelKey, overrides?.channel ?? { kind: "http" });
  ctx.set(SessionIdKey, overrides?.sessionId ?? "sess-default");

  if (overrides?.initiatorAuth !== undefined) {
    ctx.set(InitiatorAuthKey, overrides.initiatorAuth);
  }

  if (overrides?.parent !== undefined) {
    ctx.set(ParentSessionKey, overrides.parent);
  }

  return ctx;
}

describe("runStep with sessionProvider", () => {
  it("builds a session with auth from durable context", async () => {
    const auth: SessionAuthContext = {
      attributes: { role: "admin" },
      authenticator: "jwt-hmac",
      principalId: "user-123",
      principalType: "user",
    };

    const ctx = createSeedContext({ auth, sessionId: "sess-xyz" });

    await runStep(ctx, createStubSession(), async () => {
      const session = loadContext().require(SessionKey);
      expect(session.auth).toEqual({ current: auth, initiator: auth });
      expect(session.sessionId).toBe("sess-xyz");
      expect(session.turn.id).toBe("turn_0");
      expect(session.turn.sequence).toBe(0);

      return { outcome: { kind: "idle" }, session: createStubSession() };
    });
  });

  it("preserves parent lineage and initiator auth overrides", async () => {
    const currentAuth: SessionAuthContext = {
      attributes: { role: "delegate" },
      authenticator: "jwt-hmac",
      principalId: "user-456",
      principalType: "user",
    };
    const initiatorAuth: SessionAuthContext = {
      attributes: { role: "owner" },
      authenticator: "jwt-hmac",
      principalId: "user-123",
      principalType: "user",
    };

    const ctx = createSeedContext({
      auth: currentAuth,
      initiatorAuth,
      parent: {
        callId: "call-parent",
        rootSessionId: "parent-session",
        sessionId: "parent-session",
        turn: {
          id: "parent-turn",
          sequence: 7,
        },
      },
      sessionId: "child-session",
    });

    await runStep(ctx, createStubSession(), async () => {
      const session = loadContext().require(SessionKey);
      expect(session.auth).toEqual({
        current: currentAuth,
        initiator: initiatorAuth,
      });
      expect(session.parent).toEqual({
        callId: "call-parent",
        rootSessionId: "parent-session",
        sessionId: "parent-session",
        turn: {
          id: "parent-turn",
          sequence: 7,
        },
      });

      return { outcome: { kind: "idle" }, session: createStubSession() };
    });
  });

  it("derives stable turn metadata from harness emission state", async () => {
    const ctx = createSeedContext();
    const turns: Array<{ id: string; sequence: number }> = [];

    const stepInTurn = async (session: HarnessSession) => {
      await runStep(ctx, session, async () => {
        turns.push(loadContext().require(SessionKey).turn);
        return { outcome: { kind: "idle" }, session };
      });
    };

    await stepInTurn(
      createSessionWithEmissionState({
        state: {
          sequence: 2,
          stepIndex: 0,
          turnId: "turn_2",
        },
      }),
    );
    await stepInTurn(
      createSessionWithEmissionState({
        state: {
          sequence: 2,
          stepIndex: 1,
          turnId: "turn_2",
        },
      }),
    );
    await stepInTurn(
      createSessionWithEmissionState({
        state: {
          sequence: 3,
          stepIndex: 0,
          turnId: "",
        },
      }),
    );

    expect(turns).toEqual([
      { id: "turn_2", sequence: 2 },
      { id: "turn_2", sequence: 2 },
      { id: "turn_3", sequence: 3 },
    ]);
  });

  it("preserves explicit null initiator, omits unset lineage keys, and applies between-turns delivery metadata", () => {
    const auth: SessionAuthContext = {
      attributes: {},
      authenticator: "jwt-hmac",
      principalId: "user-123",
      principalType: "user",
    };
    const ctx = createSeedContext({ auth, initiatorAuth: null, sessionId: "sess-parity" });

    const between = sessionProvider.create(ctx, createStubSession(), { requestId: "req-1" }).value;
    expect(between.auth).toEqual({ current: auth, initiator: null });
    expect("parent" in between).toBe(false);
    expect("predecessor" in between).toBe(false);
    expect(between.turn.metadata).toEqual({ requestId: "req-1" });

    const active = sessionProvider.create(
      ctx,
      createSessionWithEmissionState({
        state: { sequence: 1, stepIndex: 0, turnId: "turn_1" },
      }),
      { requestId: "should-not-override" },
    ).value;
    expect(active.turn.metadata).toBeUndefined();
  });
});

const TestCounterKey = new ContextKey<{ count: number }>("test.context.counter", {
  persistence: "durable",
});
const TestCodecKey = new ContextKey<{ value: string }>("test.context.codec", {
  codec: {
    deserialize: (data) => {
      const raw = data as { encoded: string };
      return { value: raw.encoded };
    },
    serialize: (value) => ({ encoded: value.value }),
  },
  persistence: "durable",
});

describe("durable authored context", () => {
  it("ensure initializes once and does not overwrite an existing value", async () => {
    const ctx = createSeedContext();
    const session = createStubSession();
    ctx.set(TestCounterKey, { count: 4 });

    await runStep(ctx, session, async () => {
      const existing = loadContext().ensure(TestCounterKey, () => ({ count: 0 }));
      expect(existing).toEqual({ count: 4 });
      expect(loadContext().get(TestCounterKey)).toEqual({ count: 4 });
      return { outcome: { kind: "idle" }, session };
    });
  });

  it("set accepts an updater function", async () => {
    const ctx = createSeedContext();
    const session = createStubSession();
    ctx.set(TestCounterKey, { count: 7 });

    await runStep(ctx, session, async () => {
      loadContext().set(TestCounterKey, (current) => ({ count: (current?.count ?? 0) + 1 }));
      expect(loadContext().get(TestCounterKey)).toEqual({ count: 8 });
      return { outcome: { kind: "idle" }, session };
    });

    expect(ctx.require(TestCounterKey)).toEqual({ count: 8 });
  });

  it("serializes durable values across step boundaries", async () => {
    const ctx = createSeedContext();
    const session = createStubSession();

    await runStep(ctx, session, async () => {
      loadContext().set(TestCodecKey, { value: "world" });
      return { outcome: { kind: "idle" }, session };
    });

    const serialized = serializeContext(ctx);
    expect(serialized[TestCodecKey.name]).toEqual({ encoded: "world" });
    delete serialized[ChannelKey.name];
    delete serialized[AuthKey.name];
    delete serialized[SessionIdKey.name];

    const deserialized = await deserializeContext(serialized);
    expect(deserialized.require(TestCodecKey)).toEqual({ value: "world" });
  });
});
