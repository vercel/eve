import { describe, expect, it } from "vitest";
import { createCoreSession, memory } from "#embed/core-session.js";
import { cacheAwareWaitsHarness } from "#execution/core/cache-aware-waits.js";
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
          use: [cacheAwareWaitsHarness],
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
});
