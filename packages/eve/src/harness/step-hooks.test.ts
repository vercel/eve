import type { LanguageModel, ModelMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { ContextContainer, contextStorage } from "#context/container.js";
import { ConversationIdKey } from "#context/keys.js";
import { createFrameworkUserMessage, markEphemeral } from "#harness/messages.js";
import { resolveModelProfile } from "#harness/model-profile.js";
import { buildStepHooks } from "#harness/step-hooks.js";
import type { HarnessSession } from "#harness/types.js";

function createSession(): HarnessSession {
  return {
    compaction: {},
    continuationToken: "http:test",
    history: [],
    sessionId: "session-test",
  };
}

describe("buildStepHooks", () => {
  it("starts the step from onStepStart, not prepareStep", async () => {
    const startStep = vi.fn(async () => {});
    const hooks = buildStepHooks({
      model: { id: "test-model" },
      profile: resolveModelProfile("openai/gpt-5"),
      session: createSession(),
      startStep,
    });
    const messages: ModelMessage[] = [{ content: "hello", role: "user" }];

    await hooks.prepareStep({
      messages,
      model: {} as never,
      instructions: undefined,
      initialInstructions: undefined,
      initialMessages: [],
      responseMessages: [],
      runtimeContext: {},
      toolsContext: {},
      experimental_sandbox: undefined,
      stepNumber: 0,
      steps: [],
    });
    expect(startStep).not.toHaveBeenCalled();

    await Reflect.apply(hooks.onStepStart, null, [{ messages }]);

    expect(startStep).toHaveBeenCalledWith(messages);
  });

  it("sends the trace conversation ID to Gateway without changing direct-provider options", async () => {
    const session: HarnessSession = { ...createSession(), rootSessionId: "root-session" };
    const reference = {
      id: "anthropic/claude-sonnet-4-5",
      providerOptions: { gateway: { order: ["bedrock"] }, openai: { store: false } },
    };
    const context = new ContextContainer();
    context.set(ConversationIdKey, "forwarded-conversation");
    const prepare = (model: LanguageModel) =>
      buildStepHooks({
        model: reference,
        profile: resolveModelProfile(model),
        session,
      }).prepareStep({
        messages: [],
        model,
        instructions: undefined,
        initialInstructions: undefined,
        initialMessages: [],
        responseMessages: [],
        runtimeContext: {},
        toolsContext: {},
        experimental_sandbox: undefined,
        stepNumber: 0,
        steps: [],
      });

    await contextStorage.run(context, async () => {
      expect((await prepare("anthropic/claude-sonnet-4-5"))?.providerOptions).toEqual({
        gateway: {
          cacheAnchorMessageIndex: 0,
          caching: "auto",
          order: ["bedrock"],
          sessionId: "forwarded-conversation",
        },
        openai: { store: false },
      });
      expect(
        (
          await prepare(
            new MockLanguageModelV3({
              modelId: "anthropic/claude-sonnet-4-5",
              provider: "gateway.language-model",
            }),
          )
        )?.providerOptions,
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
        (
          await prepare(
            new MockLanguageModelV3({
              modelId: "claude-sonnet-4-5",
              provider: "anthropic.messages",
            }),
          )
        )?.providerOptions,
      ).toEqual({
        gateway: { order: ["bedrock"] },
        openai: { store: false },
      });
    });
  });

  it("preserves an authored Gateway session ID", async () => {
    const hooks = buildStepHooks({
      model: {
        id: "anthropic/claude-sonnet-4-5",
        providerOptions: { gateway: { sessionId: "authored-session" } },
      },
      profile: resolveModelProfile("anthropic/claude-sonnet-4-5"),
      session: createSession(),
    });

    const prepared = await hooks.prepareStep({
      messages: [],
      model: "anthropic/claude-sonnet-4-5",
      instructions: undefined,
      initialInstructions: undefined,
      initialMessages: [],
      responseMessages: [],
      runtimeContext: {},
      toolsContext: {},
      experimental_sandbox: undefined,
      stepNumber: 0,
      steps: [],
    });
    expect(prepared?.providerOptions).toEqual({
      gateway: { cacheAnchorMessageIndex: 0, caching: "auto", sessionId: "authored-session" },
    });
  });

  it("gives a Gateway Anthropic model a 1-hour cache on every breakpoint and no automatic caching", async () => {
    const hooks = buildStepHooks({
      model: {
        id: "anthropic/claude-sonnet-4-5",
        providerOptions: { gateway: { order: ["anthropic"] } },
      },
      profile: resolveModelProfile("anthropic/claude-sonnet-4-5", { anthropic: { ttl: "1h" } }),
      session: createSession(),
    });

    const prepared = await hooks.prepareStep({
      messages: [
        { content: "a", role: "user" },
        { content: "b", role: "assistant" },
        { content: "c", role: "user" },
      ],
      model: "anthropic/claude-sonnet-4-5",
      instructions: undefined,
      initialInstructions: undefined,
      initialMessages: [],
      responseMessages: [],
      runtimeContext: {},
      toolsContext: {},
      experimental_sandbox: undefined,
      stepNumber: 0,
      steps: [],
    });
    expect(prepared?.providerOptions).toEqual({
      gateway: { order: ["anthropic"], sessionId: "session-test" },
    });
    const oneHour = {
      anthropic: { cacheControl: { ttl: "1h", type: "ephemeral" } },
      bedrock: { cachePoint: { ttl: "1h", type: "default" } },
    };
    expect(prepared?.messages?.map((message) => message.providerOptions)).toEqual([
      undefined,
      oneHour,
      oneHour,
    ]);
  });

  it("removes an authored automatic caching option from a Gateway model with a 1-hour cache", async () => {
    const hooks = buildStepHooks({
      model: {
        id: "anthropic/claude-sonnet-4-5",
        providerOptions: { gateway: { caching: "auto", order: ["anthropic"] } },
      },
      profile: resolveModelProfile("anthropic/claude-sonnet-4-5", { anthropic: { ttl: "1h" } }),
      session: createSession(),
    });

    const prepared = await hooks.prepareStep({
      messages: [{ content: "a", role: "user" }],
      model: "anthropic/claude-sonnet-4-5",
      instructions: undefined,
      initialInstructions: undefined,
      initialMessages: [],
      responseMessages: [],
      runtimeContext: {},
      toolsContext: {},
      experimental_sandbox: undefined,
      stepNumber: 0,
      steps: [],
    });
    expect(prepared?.providerOptions).toEqual({
      gateway: { order: ["anthropic"], sessionId: "session-test" },
    });
  });

  it("marks an opaque Bedrock profile with the authored Anthropic cache TTL", async () => {
    const model = new MockLanguageModelV3({
      modelId: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc",
      provider: "amazon-bedrock",
    });
    const hooks = buildStepHooks({
      model: { id: "test-model" },
      profile: resolveModelProfile(model, { anthropic: { ttl: "1h" } }),
      session: createSession(),
    });

    const prepared = await hooks.prepareStep({
      messages: [{ content: "c", role: "user" }],
      model,
      instructions: undefined,
      initialInstructions: undefined,
      initialMessages: [],
      responseMessages: [],
      runtimeContext: {},
      toolsContext: {},
      experimental_sandbox: undefined,
      stepNumber: 0,
      steps: [],
    });
    expect(prepared?.messages?.[0]?.providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } },
      bedrock: { cachePoint: { type: "default", ttl: "1h" } },
    });
  });

  it("gives a direct OpenAI model only a prompt cache key", async () => {
    const model = new MockLanguageModelV3({ modelId: "gpt-5", provider: "openai.chat" });
    const hooks = buildStepHooks({
      model: { id: "test-model" },
      profile: resolveModelProfile(model),
      session: createSession(),
    });

    const prepared = await hooks.prepareStep({
      messages: [{ content: "hi", role: "user" }],
      model,
      instructions: undefined,
      initialInstructions: undefined,
      initialMessages: [],
      responseMessages: [],
      runtimeContext: {},
      toolsContext: {},
      experimental_sandbox: undefined,
      stepNumber: 0,
      steps: [],
    });
    expect(prepared?.providerOptions).toEqual({ openai: { promptCacheKey: expect.any(String) } });
    expect(prepared?.messages?.[0]?.providerOptions).toBeUndefined();
  });

  it("marks the last durable message before trailing ephemeral context on Gateway Anthropic auto-caching", async () => {
    const fiveMinutes = {
      anthropic: { cacheControl: { type: "ephemeral" } },
      bedrock: { cachePoint: { type: "default" } },
    };
    const ephemeral = markEphemeral(
      createFrameworkUserMessage("context.instruction", "Client page: /settings"),
    );
    const prepare = (
      model: LanguageModel,
      providerOptions?: Parameters<typeof buildStepHooks>[0]["model"]["providerOptions"],
    ) =>
      buildStepHooks({
        model: { id: typeof model === "string" ? model : model.modelId, providerOptions },
        profile: resolveModelProfile(model),
        session: createSession(),
      }).prepareStep({
        messages: [{ content: "Hello.", role: "user" }, ephemeral],
        model,
        instructions: undefined,
        initialInstructions: undefined,
        initialMessages: [],
        responseMessages: [],
        runtimeContext: {},
        toolsContext: {},
        experimental_sandbox: undefined,
        stepNumber: 0,
        steps: [],
      });

    const gatewayAuto = await prepare("anthropic/claude-sonnet-4-5");
    expect(gatewayAuto?.providerOptions).toEqual({
      gateway: { cacheAnchorMessageIndex: 0, caching: "auto", sessionId: "session-test" },
    });
    expect(gatewayAuto?.messages?.map((message) => message.providerOptions)).toEqual([
      fiveMinutes,
      undefined,
    ]);

    const optedOut = await prepare("anthropic/claude-sonnet-4-5", {
      gateway: { caching: false },
    });
    expect(optedOut?.messages?.map((message) => message.providerOptions)).toEqual([
      undefined,
      undefined,
    ]);

    const nonAnthropic = await prepare("openai/gpt-5");
    expect(nonAnthropic?.messages?.map((message) => message.providerOptions)).toEqual([
      undefined,
      undefined,
    ]);
  });
});
