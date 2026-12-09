import type { LanguageModel } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { ContextContainer, contextStorage } from "#context/container.js";
import { ConversationIdKey } from "#context/keys.js";
import { prepareStepRequest } from "#execution/model-port/call/request.js";
import { resolveModelProfile } from "#execution/model-port/model-profile.js";
import type { HarnessSession } from "#harness/types.js";

function createSession(): HarnessSession {
  return {
    compaction: {},
    continuationToken: "http:test",
    history: [],
    sessionId: "session-test",
  };
}

describe("prepareStepRequest", () => {
  it("sends the trace conversation ID to Gateway without changing direct-provider options", async () => {
    const session: HarnessSession = { ...createSession(), rootSessionId: "root-session" };
    const reference = {
      id: "anthropic/claude-sonnet-4-5",
      providerOptions: { gateway: { order: ["bedrock"] }, openai: { store: false } },
    };
    const context = new ContextContainer();
    context.set(ConversationIdKey, "forwarded-conversation");
    const prepare = (model: LanguageModel) =>
      prepareStepRequest({
        messages: [],
        model: reference,
        profile: resolveModelProfile(model),
        session,
      });

    await contextStorage.run(context, async () => {
      expect(prepare("anthropic/claude-sonnet-4-5").providerOptions).toEqual({
        gateway: {
          cacheAnchorMessageIndex: 0,
          caching: "auto",
          order: ["bedrock"],
          sessionId: "forwarded-conversation",
        },
        openai: { store: false },
      });
      expect(
        prepare(
          new MockLanguageModelV3({
            modelId: "anthropic/claude-sonnet-4-5",
            provider: "gateway.language-model",
          }),
        ).providerOptions,
      ).toEqual({
        gateway: {
          cacheAnchorMessageIndex: 0,
          caching: "auto",
          order: ["bedrock"],
          sessionId: "forwarded-conversation",
        },
        openai: { store: false },
      });
      expect(
        prepare(
          new MockLanguageModelV3({
            modelId: "claude-sonnet-4-5",
            provider: "anthropic.messages",
          }),
        ).providerOptions,
      ).toEqual({
        gateway: { order: ["bedrock"] },
        openai: { store: false },
      });
    });
  });

  it("preserves an authored Gateway session ID", () => {
    const prepared = prepareStepRequest({
      messages: [],
      model: {
        id: "anthropic/claude-sonnet-4-5",
        providerOptions: { gateway: { sessionId: "authored-session" } },
      },
      profile: resolveModelProfile("anthropic/claude-sonnet-4-5"),
      session: createSession(),
    });
    expect(prepared.providerOptions).toEqual({
      gateway: { cacheAnchorMessageIndex: 0, caching: "auto", sessionId: "authored-session" },
    });
  });

  it("gives a Gateway Anthropic model a 1-hour cache on every breakpoint and no automatic caching", () => {
    const prepared = prepareStepRequest({
      messages: [
        { content: "a", role: "user" },
        { content: "b", role: "assistant" },
        { content: "c", role: "user" },
      ],
      model: {
        id: "anthropic/claude-sonnet-4-5",
        providerOptions: { gateway: { order: ["anthropic"] } },
      },
      profile: resolveModelProfile("anthropic/claude-sonnet-4-5", { anthropic: { ttl: "1h" } }),
      session: createSession(),
    });
    expect(prepared.providerOptions).toEqual({
      gateway: { order: ["anthropic"], sessionId: "session-test" },
    });
    const oneHour = {
      anthropic: { cacheControl: { ttl: "1h", type: "ephemeral" } },
      bedrock: { cachePoint: { ttl: "1h", type: "default" } },
    };
    expect(prepared.messages?.map((message) => message.providerOptions)).toEqual([
      undefined,
      oneHour,
      oneHour,
    ]);
  });

  it("removes an authored automatic caching option from a Gateway model with a 1-hour cache", () => {
    const prepared = prepareStepRequest({
      messages: [{ content: "a", role: "user" }],
      model: {
        id: "anthropic/claude-sonnet-4-5",
        providerOptions: { gateway: { caching: "auto", order: ["anthropic"] } },
      },
      profile: resolveModelProfile("anthropic/claude-sonnet-4-5", { anthropic: { ttl: "1h" } }),
      session: createSession(),
    });
    expect(prepared.providerOptions).toEqual({
      gateway: { order: ["anthropic"], sessionId: "session-test" },
    });
  });

  it("marks an opaque Bedrock profile with the authored Anthropic cache TTL", () => {
    const model = new MockLanguageModelV3({
      modelId: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc",
      provider: "amazon-bedrock",
    });
    const prepared = prepareStepRequest({
      messages: [{ content: "c", role: "user" }],
      model: { id: "test-model" },
      profile: resolveModelProfile(model, { anthropic: { ttl: "1h" } }),
      session: createSession(),
    });
    expect(prepared.messages?.[0]?.providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } },
      bedrock: { cachePoint: { type: "default", ttl: "1h" } },
    });
  });

  it("gives a direct OpenAI model only a prompt cache key", () => {
    const model = new MockLanguageModelV3({ modelId: "gpt-5", provider: "openai.chat" });
    const prepared = prepareStepRequest({
      messages: [{ content: "hi", role: "user" }],
      model: { id: "test-model" },
      profile: resolveModelProfile(model),
      session: createSession(),
    });
    expect(prepared.providerOptions).toEqual({ openai: { promptCacheKey: expect.any(String) } });
    expect(prepared.messages?.[0]?.providerOptions).toBeUndefined();
  });
});
