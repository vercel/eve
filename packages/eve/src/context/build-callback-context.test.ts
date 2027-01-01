import { describe, expect, it, vi } from "vitest";

import { buildCallbackContext } from "#context/build-callback-context.js";
import { withCoreHost } from "#context/core-host.js";
import { withRuntimeSandboxLifecycle } from "#sandbox/runtime/lifecycle-proxy.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SandboxKey, SessionKey } from "#context/keys.js";
import { ConversationContextKey, type ConversationContext } from "#context/conversation-context.js";

describe("buildCallbackContext", () => {
  function contextWith(conversation?: ConversationContext): ContextContainer {
    const ctx = new ContextContainer();
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "session-1",
      turn: { id: "turn-1", sequence: 0 },
    });
    if (conversation !== undefined) ctx.set(ConversationContextKey, conversation);
    return ctx;
  }

  it("exposes the session's conversation, including its space", () => {
    const conversation: ConversationContext = {
      audience: "private",
      channel: { kind: "channel:slack", name: "slack" },
      environment: "production",
      principalType: "user",
      space: { id: "slack:T1:C1", type: "shared", workspaceId: "slack:T1" },
    };

    expect(
      contextStorage.run(contextWith(conversation), buildCallbackContext).conversation,
    ).toEqual(conversation);
  });

  it("omits the conversation when the session has none", () => {
    expect(contextStorage.run(contextWith(), buildCallbackContext)).not.toHaveProperty(
      "conversation",
    );
  });

  it("preserves private-field methods and getters on getSandbox() when wrapSandboxLifecycle is omitted", async () => {
    class PrivateSandbox {
      readonly #secret = "private-ok";
      get label() {
        return this.#secret;
      }
      readSecret() {
        return this.#secret;
      }
    }
    const target = Object.freeze(new PrivateSandbox());
    const del = vi.fn(async () => {});
    const stop = vi.fn(async () => {});
    const ctx = contextWith();
    ctx.setVirtualContext(SandboxKey, {
      delete: del,
      get: async () => target as never,
      stop,
    } as never);

    const raw: unknown = await withCoreHost({}, () =>
      contextStorage.run(ctx, () => buildCallbackContext().getSandbox()),
    );
    const wrapped = raw as PrivateSandbox & {
      delete(): Promise<void>;
      stop(): Promise<void>;
    };
    expect(wrapped.label).toBe("private-ok");
    expect(wrapped.readSecret()).toBe("private-ok");
    await wrapped.delete();
    await wrapped.stop();
    expect(del).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe("withRuntimeSandboxLifecycle", () => {
  it("preserves custom methods and private receivers on frozen provider sessions", async () => {
    class CustomSession {
      readonly #token = "custom-session-ok";
      probe() {
        return this.#token;
      }
    }
    const target = Object.freeze(new CustomSession());
    const deleteSandbox = vi.fn(async () => {});
    const stop = vi.fn(async () => {});

    const session = withRuntimeSandboxLifecycle(
      target as never,
      deleteSandbox,
      stop,
    ) as CustomSession & {
      delete(): Promise<void>;
      stop(): Promise<void>;
    };

    expect(session.probe()).toBe("custom-session-ok");
    await session.delete();
    await session.stop();
    expect(deleteSandbox).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
