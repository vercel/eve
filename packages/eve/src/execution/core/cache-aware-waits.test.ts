import { describe, expect, it } from "vitest";
import { createCoreSession, memory } from "#embed/core-session.js";
import { defineTool } from "#embed/bare-core-agent.js";
import { createPromptCacheHarness } from "#execution/core/cache-aware-waits.js";
import { fromAiSdkMessages } from "#execution/model-port/message-codec.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";

describe("harness request announcements and cacheAwareWaitsHarness", () => {
  it("commits request-stage ctx.announce() on attempt success and rolls it back on call fallback", async () => {
    const primary = createScriptedModel(
      ["ok-1", "ok-2", { error: new Error("primary unavailable") }],
      { modelId: "primary-model", provider: "anthropic.messages" },
    );
    const fallback = createScriptedModel(["recovered"], {
      modelId: "fallback-model",
      provider: "openai.responses",
    });

    let mode = "fast";
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          call: async (_ctx, below) => {
            try {
              return await below();
            } catch {
              return await below({ model: fallback.model });
            }
          },
          request: async (ctx, below) => {
            const req = await below();
            const value = ctx.model.id === "fallback-model" ? "safe" : mode;
            ctx.announce({
              initial: "",
              key: "custom.mode",
              render: (previous) =>
                previous === undefined
                  ? `Mode set to ${value}.`
                  : `Mode changed from ${previous} to ${value}.`,
              value,
            });
            return req;
          },
        }),
        model: primary.model,
      },
      sessionId: "s-request-announce-rollback",
      storage: memory(),
    });

    const userTextsOf = (prompt: (typeof primary.calls)[number]["prompt"]) =>
      prompt
        .filter((m) => m.role === "user")
        .map((m) =>
          m.content
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("")
            .trim(),
        );

    try {
      expect((await session.send("Turn 1")).status).toBe("idle");
      expect(userTextsOf(primary.calls[0]!.prompt)).toEqual(["Mode set to fast.", "Turn 1"]);

      expect((await session.send("Turn 2")).status).toBe("idle");
      expect(userTextsOf(primary.calls[1]!.prompt)).toEqual([
        "Mode set to fast.",
        "Turn 1",
        "Turn 2",
      ]);

      mode = "failed-primary";
      expect((await session.send("Turn 3")).status).toBe("idle");
      expect(userTextsOf(primary.calls[2]!.prompt)).toEqual([
        "Mode set to fast.",
        "Turn 1",
        "Turn 2",
        "Mode changed from fast to failed-primary.",
        "Turn 3",
      ]);
      expect(userTextsOf(fallback.calls[0]!.prompt)).toEqual([
        "Mode set to fast.",
        "Turn 1",
        "Turn 2",
        "Mode changed from fast to safe.",
        "Turn 3",
      ]);

      const history = fromAiSdkMessages(await session.history());
      const stateMessages = history
        .filter((m) => m.role === "user" && m.kind === "context.state")
        .map((m) => m.content);
      expect(stateMessages).toEqual(["Mode set to fast.", "Mode changed from fast to safe."]);
    } finally {
      session.close();
    }
  });

  it("composes cacheAwareWaitsHarness on standalone createCoreSession across TTL updates, fallback, and gateway caching overrides", async () => {
    const gatewayAnthropic = createScriptedModel(["ok-1", "ok-2", "ok-5", "ok-6"], {
      modelId: "anthropic/claude-sonnet-4-5",
      provider: "gateway.language-model",
    });
    const anthropic1h = createScriptedModel(["ok-3"], {
      modelId: "claude-opus-5-5",
      provider: "anthropic.messages",
    });
    const failingPrimary = createScriptedModel([{ error: new Error("gateway primary down") }], {
      modelId: "anthropic/claude-sonnet-4-5",
      provider: "gateway.language-model",
    });
    const openaiFallback = createScriptedModel(["ok-4"], {
      modelId: "openai/gpt-5",
      provider: "gateway.language-model",
    });

    let active: "gateway-5m" | "direct-1h" | "failing-primary" = "gateway-5m";
    let disableCaching = false;

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          call: async (_ctx, below) => {
            try {
              return await below();
            } catch {
              return await below({ model: openaiFallback.model });
            }
          },
          model: () => {
            if (active === "direct-1h") {
              return {
                model: anthropic1h.model,
                modelOptions: { promptCache: { anthropic: { ttl: "1h" } } },
              };
            }
            if (active === "failing-primary") return failingPrimary.model;
            return gatewayAnthropic.model;
          },
          request: async (_ctx, below) => {
            const req = await below();
            if (!disableCaching) return req;
            return {
              ...req,
              providerOptions: {
                ...req.providerOptions,
                gateway: { ...req.providerOptions?.gateway, caching: false },
              },
            };
          },
          use: [createPromptCacheHarness({ shapePromptCache: false })],
        }),
        model: gatewayAnthropic.model,
      },
      sessionId: "s-standalone-cache-aware-waits",
      storage: memory(),
    });

    const userTextsOf = (prompt: (typeof gatewayAnthropic.calls)[number]["prompt"]) =>
      prompt
        .filter((m) => m.role === "user")
        .map((m) =>
          m.content
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("")
            .trim(),
        );

    try {
      expect((await session.send("Turn 1")).status).toBe("idle");
      expect(userTextsOf(gatewayAnthropic.calls[0]!.prompt)).toEqual([
        expect.stringContaining("240s"),
        "Turn 1",
      ]);

      expect((await session.send("Turn 2")).status).toBe("idle");
      expect(userTextsOf(gatewayAnthropic.calls[1]!.prompt)).toEqual([
        expect.stringContaining("240s"),
        "Turn 1",
        "Turn 2",
      ]);

      active = "direct-1h";
      expect((await session.send("Turn 3")).status).toBe("idle");
      expect(userTextsOf(anthropic1h.calls[0]!.prompt)).toEqual([
        expect.stringContaining("240s"),
        "Turn 1",
        "Turn 2",
        expect.stringContaining("3000s"),
        "Turn 3",
      ]);

      active = "failing-primary";
      expect((await session.send("Turn 4")).status).toBe("idle");
      expect(userTextsOf(openaiFallback.calls[0]!.prompt)).toEqual([
        expect.stringContaining("240s"),
        "Turn 1",
        "Turn 2",
        expect.stringContaining("3000s"),
        "Turn 3",
        expect.stringContaining("no longer uses the 1h wait budget"),
        "Turn 4",
      ]);

      active = "gateway-5m";
      expect((await session.send("Turn 5")).status).toBe("idle");
      expect(userTextsOf(gatewayAnthropic.calls[2]!.prompt)).toEqual([
        expect.stringContaining("240s"),
        "Turn 1",
        "Turn 2",
        expect.stringContaining("3000s"),
        "Turn 3",
        expect.stringContaining("no longer uses the 1h wait budget"),
        "Turn 4",
        expect.stringContaining("240s"),
        "Turn 5",
      ]);

      disableCaching = true;
      expect((await session.send("Turn 6")).status).toBe("idle");
      expect(userTextsOf(gatewayAnthropic.calls[3]!.prompt)).toEqual([
        expect.stringContaining("240s"),
        "Turn 1",
        "Turn 2",
        expect.stringContaining("3000s"),
        "Turn 3",
        expect.stringContaining("no longer uses the 1h wait budget"),
        "Turn 4",
        expect.stringContaining("240s"),
        "Turn 5",
        expect.stringContaining("no longer uses the 5m wait budget"),
        "Turn 6",
      ]);
    } finally {
      session.close();
    }
  });

  it("compiles promptCache mode off to disable provider caching and prevents Anthropic 1h leakage on OpenAI fallback", async () => {
    const failingAnthropic = createScriptedModel([{ error: new Error("anthropic down") }], {
      modelId: "claude-opus-5-5",
      provider: "anthropic.messages",
    });
    const openaiFallback = createScriptedModel(["fallback-ok", "off-ok"], {
      modelId: "gpt-5",
      provider: "openai.responses",
    });

    let mode: "auto" | "off" = "auto";
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          call: async (_ctx, below) => {
            try {
              return await below();
            } catch {
              return await below({ model: openaiFallback.model });
            }
          },
          request: async (_ctx, below) => {
            const req = await below();
            return {
              ...req,
              promptCache: mode === "off" ? { mode: "off" } : { mode: "auto", ttl: "1h" },
            };
          },
          use: [createPromptCacheHarness({ shapePromptCache: false })],
        }),
        instructions: "System rules.",
        model: failingAnthropic.model,
      },
      sessionId: "s-semantic-prompt-cache",
      storage: memory(),
    });

    try {
      expect((await session.send("Turn 1")).status).toBe("idle");
      expect(failingAnthropic.calls[0]?.prompt[0]?.providerOptions?.anthropic).toEqual({
        cacheControl: { ttl: "1h", type: "ephemeral" },
      });
      const fallbackCall = openaiFallback.calls[0]!;
      expect(fallbackCall.providerOptions?.anthropic).toBeUndefined();
      expect(fallbackCall.prompt[0]?.providerOptions?.anthropic).toBeUndefined();
      expect(fallbackCall.providerOptions?.openai).toMatchObject({
        promptCacheKey: expect.any(String),
      });

      mode = "off";
      expect((await session.send("Turn 2")).status).toBe("idle");
      const offCall = openaiFallback.calls[1]!;
      expect(offCall.providerOptions?.openai?.promptCacheKey).toBeUndefined();
      expect(offCall.providerOptions?.gateway).toBeUndefined();
      expect(offCall.prompt.every((m) => m.providerOptions?.anthropic === undefined)).toBe(true);
    } finally {
      session.close();
    }
  });

  it("supports HarnessAnnouncement.placement before_input vs after_input and exposes HarnessCallContext.step", async () => {
    const scripted = createScriptedModel([
      { toolCall: { id: "tc-1", input: {}, name: "ping" } },
      "all done",
    ]);
    const stepsSeen: number[] = [];
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          call: async (ctx, below) => {
            stepsSeen.push(ctx.step);
            return await below();
          },
          request: async (ctx, below) => {
            const req = await below();
            ctx.announce({
              initial: "",
              key: "notice.before",
              placement: "before_input",
              render: () => "BEFORE_NOTICE",
              value: "v1",
            });
            ctx.announce({
              initial: "",
              key: "notice.after",
              placement: "after_input",
              render: () => "AFTER_NOTICE",
              value: "v1",
            });
            return req;
          },
        }),
        model: scripted.model,
        tools: {
          ping: defineTool({
            description: "Ping.",
            execute: async () => ({ ok: true }),
            inputSchema: {},
          }),
        },
      },
      sessionId: "s-placement-and-step",
      storage: memory(),
    });

    try {
      expect((await session.send("Hello world")).status).toBe("idle");
      expect(stepsSeen).toEqual([0, 1]);
      const userTexts = scripted.calls[0]!.prompt.filter((m) => m.role === "user").map((m) =>
        m.content
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("")
          .trim(),
      );
      expect(userTexts).toEqual(["BEFORE_NOTICE", "Hello world", "AFTER_NOTICE"]);
    } finally {
      session.close();
    }
  });
});
