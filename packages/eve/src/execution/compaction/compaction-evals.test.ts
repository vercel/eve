import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";

import { adaptCompactionStrategy } from "#execution/compaction/strategy.js";
import type { CompactionStrategy } from "#shared/compaction-strategy.js";
import { defineHarness } from "#shared/harness-definition.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";
import { coreTestSession, ofType } from "#testing/core-session.js";
import { defineTool } from "#tools/definition.js";

function systemTextOf(options: LanguageModelV4CallOptions): string {
  return options.prompt
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n");
}

function messageTexts(options: LanguageModelV4CallOptions): { role: string; text: string }[] {
  return options.prompt.map((message) => ({
    role: message.role,
    text:
      typeof message.content === "string"
        ? message.content
        : message.content
            .filter(
              (part): part is { readonly type: "text"; readonly text: string } =>
                part.type === "text",
            )
            .map((part) => part.text)
            .join("\n"),
  }));
}

function lastUserText(options: LanguageModelV4CallOptions): string {
  return (
    messageTexts(options)
      .filter((entry) => entry.role === "user")
      .at(-1)?.text ?? ""
  );
}

function completedCompactions(
  events: Awaited<ReturnType<ReturnType<typeof coreTestSession>["readEvents"]>>,
) {
  return ofType(events, "context.settled").filter(
    (event) => event.data.kind === "compaction" && event.data.outcome === "completed",
  );
}

describe("compaction over coreTestSession", () => {
  it("triggers compaction when dynamic instructions and tool schemas grow above prior usage", async () => {
    const catalogProbe = defineTool({
      description: "Inspect the expanded catalog.",
      execute: () => "catalog-ready",
      inputSchema: {
        additionalProperties: false,
        properties: {
          query: {
            description: "Catalog query documentation. ".repeat(650),
            type: "string",
          },
        },
        required: ["query"],
        type: "object",
      },
    });

    const harness = defineHarness({
      instructions: (ctx, below) => {
        const expanded = ctx.turn?.input.some(
          (part) => part.kind === "text" && part.text.includes("[expand-envelope]"),
        );
        return below().then((base) =>
          expanded
            ? [
                ...base,
                { text: `EXPANDED_POLICY ${"Use the configured catalog policy. ".repeat(140)}` },
              ]
            : base,
        );
      },
      provideTools: { catalog_probe: catalogProbe },
      tools: async (ctx, below) => {
        const current = await below();
        const expanded =
          ctx.input.includes("[expand-envelope]") ||
          JSON.stringify(ctx.history).includes("[expand-envelope]");
        if (expanded) return current;
        const { catalog_probe: _hidden, ...rest } = current;
        return rest;
      },
    });

    const session = coreTestSession({
      agent: {
        compaction: { threshold: 0.25 },
        defaultTools: false,
        harness,
        instructions: "Track repository evidence.",
        modelContextWindowTokens: 50_000,
      },
      sessionId: "compaction-envelope-growth",
      steps: (options) => {
        if (systemTextOf(options).includes("CONTEXT CHECKPOINT COMPACTION")) {
          return "Earlier seed turns recorded evidence. Continue with the current request.";
        }
        if (lastUserText(options).includes("[expand-envelope]")) {
          const compacted = messageTexts(options).some((entry) =>
            entry.text.startsWith("Summary of our conversation so far:"),
          );
          const instructionsGrew = systemTextOf(options).includes("EXPANDED_POLICY");
          const toolsGrew = (options.tools ?? []).some((tool) => tool.name === "catalog_probe");
          if (!compacted || !instructionsGrew || !toolsGrew) {
            throw new Error(
              `Expanded request was not compacted: ${JSON.stringify({ compacted, instructionsGrew, toolsGrew })}`,
            );
          }
          return { text: "DYNAMIC_ENVELOPE_COMPACTED", usage: { inputTokens: 9_000 } };
        }
        return {
          text: "Seed evidence recorded. ".repeat(64),
          usage: { inputTokens: 8_000 },
        };
      },
    });

    for (let index = 0; index < 6; index += 1) {
      const seed = await session.send(
        `Seed ${index}: ${"Preserve this repository evidence. ".repeat(40)}`,
      );
      expect(seed.status).toBe("idle");
      expect(completedCompactions(await session.readEvents())).toHaveLength(0);
    }

    const expanded = await session.send(
      "[expand-envelope] Verify that the expanded request was compacted.",
    );
    expect(expanded.status).toBe("idle");
    expect(expanded.settledTurn?.output).toBe("DYNAMIC_ENVELOPE_COMPACTED");
    expect(completedCompactions(await session.readEvents())).toHaveLength(1);
  });

  it("produces a compaction summary from provider-measured token pressure even with short messages", async () => {
    const session = coreTestSession({
      agent: {
        compaction: { threshold: 0.2 },
        defaultTools: false,
        instructions: "Record evidence.",
        modelContextWindowTokens: 100_000,
      },
      sessionId: "compaction-measured-tokens",
      steps: (options) => {
        if (systemTextOf(options).includes("CONTEXT CHECKPOINT COMPACTION")) {
          return "Recorded the earlier evidence. Continue with the latest request.";
        }
        const message = lastUserText(options);
        if (message.includes("verify")) {
          return {
            text: messageTexts(options).some((entry) =>
              entry.text.startsWith("Summary of our conversation so far:"),
            )
              ? "MEASURED_COMPACTION_OK"
              : "MEASURED_COMPACTION_MISSING",
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        }
        return {
          text: "Evidence recorded.",
          usage: {
            inputTokens: message.includes("report high usage") ? 30_000 : 1,
            outputTokens: 1,
          },
        };
      },
    });

    for (let index = 0; index < 6; index += 1) {
      const seed = await session.send(`[case: measured-tokens] record evidence ${index}.`);
      expect(seed.status).toBe("idle");
      expect(completedCompactions(await session.readEvents())).toHaveLength(0);
    }

    expect((await session.send("[case: measured-tokens] report high usage.")).status).toBe("idle");
    const compacted = await session.send("[case: measured-tokens] verify the checkpoint.");
    expect(compacted.status).toBe("idle");
    expect(compacted.settledTurn?.output).toBe("MEASURED_COMPACTION_OK");
    expect(completedCompactions(await session.readEvents())).toHaveLength(1);
  });

  it("runs a custom compaction strategy both automatically over threshold and on manual session.compact()", async () => {
    const SUMMARY_INSTRUCTIONS = "Keep Alice's project code word exactly as written.";
    const STRATEGY_NOTE = "Kept by keepLatestTurn.";
    const CONTEXT_WINDOW_TOKENS = 100_000;

    const keepLatestTurn: CompactionStrategy = async (ctx) => {
      const { history } = ctx;
      if (!ctx.requested && !ctx.overflow && ctx.tokens <= 0.2 * CONTEXT_WINDOW_TOKENS) {
        return undefined;
      }
      const latest = history
        .map((message) => message.role === "user" && message.kind === "user")
        .lastIndexOf(true);
      const { text } = await ctx.call({
        messages: [
          ...history.slice(0, latest),
          {
            content: "Summarize the conversation above for the next model.",
            kind: "context.compaction",
            role: "user",
          },
        ],
        system: SUMMARY_INSTRUCTIONS,
      });
      const head: StoredHistoryMessage[] = [
        {
          content: "The conversation so far is summarized below.",
          kind: "context.compaction",
          role: "user",
        },
        { content: `${text} ${STRATEGY_NOTE}`, role: "assistant" },
      ];
      return [...head, ...history.slice(latest)];
    };

    const openCustomSession = (sessionId: string) =>
      coreTestSession({
        agent: {
          defaultTools: false,
          harness: defineHarness({ compact: adaptCompactionStrategy(keepLatestTurn) }),
          instructions: "Remember project notes.",
          modelContextWindowTokens: CONTEXT_WINDOW_TOKENS,
        },
        sessionId,
        steps: (options) => {
          if (systemTextOf(options).includes(SUMMARY_INSTRUCTIONS)) {
            return "Alice's project code word is ORCHID-42.";
          }
          const message = lastUserText(options);
          if (message.includes("verify")) {
            const checkpoint = messageTexts(options).find(
              (entry) => entry.role === "assistant" && entry.text.includes(STRATEGY_NOTE),
            );
            return {
              text: checkpoint?.text.includes("ORCHID-42")
                ? "CUSTOM_COMPACTION_OK"
                : "CUSTOM_COMPACTION_MISSING",
              usage: { inputTokens: 1, outputTokens: 1 },
            };
          }
          return {
            text: "Noted.",
            usage: {
              inputTokens: message.includes("report high usage") ? 30_000 : 1,
              outputTokens: 1,
            },
          };
        },
      });

    const automatic = openCustomSession("compaction-strategy-automatic");
    await automatic.send("Alice's project code word is ORCHID-42.");
    await automatic.send("Alice's notes report high usage today.");
    expect(completedCompactions(await automatic.readEvents())).toHaveLength(0);

    const autoRecall = await automatic.send("Please verify Alice's project notes.");
    expect(autoRecall.status).toBe("idle");
    expect(autoRecall.settledTurn?.output).toBe("CUSTOM_COMPACTION_OK");
    expect(completedCompactions(await automatic.readEvents())).toHaveLength(1);

    const manual = openCustomSession("compaction-strategy-manual");
    await manual.send("Alice's project code word is ORCHID-42.");
    await manual.send("Bob joins Alice's project this week.");
    await manual.compact();
    expect(completedCompactions(await manual.readEvents())).toHaveLength(1);

    const manualRecall = await manual.send("Please verify Alice's project notes.");
    expect(manualRecall.status).toBe("idle");
    expect(manualRecall.settledTurn?.output).toBe("CUSTOM_COMPACTION_OK");
  });
});
