// @linux-only: in-process compaction defineEval suites migrated from mock-only E2E fixtures
import { describe, expect, it } from "vitest";

import { createAgent } from "#embed/create-agent.js";
import { defineEval } from "#evals/define-eval.js";
import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import { mockModel } from "#evals/mock-model.js";
import {
  defineDynamic as defineDynamicInstructions,
  defineInstructions,
} from "#definitions/authoring/instructions.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import type { CompactionStrategy } from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";
import { defineTool } from "#tools/definition.js";
import { defineDynamic as defineDynamicTools } from "#tools/dynamic.js";

describe("compaction defineEval suites (in-process over createAgent)", () => {
  it("triggers compaction when dynamic instructions and tool schemas grow above prior usage", async () => {
    const model = mockModel({
      modelId: "request-envelope-compaction-model",
      respond(request) {
        if (
          request.messages.some(
            (message) =>
              message.role === "system" && message.text.includes("CONTEXT CHECKPOINT COMPACTION"),
          )
        ) {
          return "Earlier seed turns recorded evidence. Continue with the current request.";
        }
        if (request.lastUserMessage?.includes("[expand-envelope]")) {
          const compacted = request.messages.some((message) =>
            message.text.startsWith("Summary of our conversation so far:"),
          );
          const instructionsGrew = request.messages.some(
            (message) => message.role === "system" && message.text.includes("EXPANDED_POLICY"),
          );
          const toolsGrew = request.tools.some((tool) => tool.name === "catalog_probe");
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

    const agent = await createAgent({
      compaction: { threshold: 0.25 },
      instructions: {
        base: "Track repository evidence.",
        "catalog-policy": defineDynamicInstructions((ctx) =>
          ctx.turn?.input.some(
            (part) => part.kind === "text" && part.text.includes("[expand-envelope]"),
          )
            ? defineInstructions({
                content: `EXPANDED_POLICY ${"Use the configured catalog policy. ".repeat(140)}`,
                role: "system",
              })
            : null,
        ),
      },
      model,
      modelContextWindowTokens: 50_000,
      name: "compaction-envelope-in-process",
      sandbox: JustBashSandbox.environment(),
      tools: {
        catalog: defineDynamicTools(async (ctx) => {
          if (!JSON.stringify(await ctx.messages()).includes("[expand-envelope]")) return null;
          return {
            catalog_probe: defineTool({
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
            }),
          };
        }),
      },
    });

    const harness = await createInProcessEvalHarness(agent);
    try {
      const result = await harness.run({
        ...defineEval({
          description:
            "Growing instructions and tool schemas trigger compaction above prior provider usage.",
          async test(t) {
            const session = await t.session();
            for (let index = 0; index < 6; index += 1) {
              const seed = await session.send(
                `Seed ${index}: ${"Preserve this repository evidence. ".repeat(40)}`,
              );
              seed.expectOk();
              seed.event("context.settled", {
                count: 0,
                data: { kind: "compaction", outcome: "completed" },
              });
            }
            const expanded = await session.send(
              "[expand-envelope] Verify that the expanded request was compacted.",
            );
            expanded.expectOk();
            expanded.event("context.settled", {
              count: 1,
              data: { kind: "compaction", outcome: "completed" },
            });
            expanded.messageIncludes("DYNAMIC_ENVELOPE_COMPACTED");
          },
        }),
        id: "compaction/envelope-growth",
      });
      expect(result.error).toBeUndefined();
      expect(result.verdict).toBe("passed");
    } finally {
      await harness.close();
    }
  });

  it("produces a compaction summary from provider-measured token pressure even with short messages", async () => {
    const model = mockModel({
      modelId: "measured-compaction-model",
      respond(request) {
        if (
          request.messages.some(
            (entry) =>
              entry.role === "system" && entry.text.includes("CONTEXT CHECKPOINT COMPACTION"),
          )
        ) {
          return "Recorded the earlier evidence. Continue with the latest request.";
        }
        const message = request.lastUserMessage ?? "";
        if (message.includes("verify")) {
          return {
            text: request.messages.some((entry) =>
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

    const agent = await createAgent({
      compaction: { threshold: 0.2 },
      instructions: "Record evidence.",
      model,
      modelContextWindowTokens: 100_000,
      name: "compaction-measured-in-process",
      sandbox: JustBashSandbox.environment(),
    });

    const harness = await createInProcessEvalHarness(agent);
    try {
      const result = await harness.run({
        ...defineEval({
          description:
            "Provider-measured context pressure produces a summary even when the character estimate is small.",
          async test(t) {
            const session = await t.session();
            for (let index = 0; index < 6; index += 1) {
              const seed = await session.send(`[case: measured-tokens] record evidence ${index}.`);
              seed.expectOk();
              seed.notEvent("context.settled", {
                data: { kind: "compaction", outcome: "completed" },
              });
            }
            const measured = await session.send("[case: measured-tokens] report high usage.");
            measured.expectOk();
            const compacted = await session.send("[case: measured-tokens] verify the checkpoint.");
            compacted.expectOk();
            compacted.event("context.settled", {
              data: { kind: "compaction", outcome: "completed" },
            });
            compacted.messageIncludes("MEASURED_COMPACTION_OK");
          },
        }),
        id: "compaction/measured-tokens",
      });
      expect(result.error).toBeUndefined();
      expect(result.verdict).toBe("passed");
    } finally {
      await harness.close();
    }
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

    const model = mockModel({
      modelId: "compaction-strategy-model",
      respond(request) {
        if (
          request.messages.some(
            (entry) => entry.role === "system" && entry.text.includes(SUMMARY_INSTRUCTIONS),
          )
        ) {
          return "Alice's project code word is ORCHID-42.";
        }
        const message = request.lastUserMessage ?? "";
        if (message.includes("verify")) {
          const checkpoint = request.messages.find(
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

    const agent = await createAgent({
      experimental: {
        compaction: keepLatestTurn,
      },
      instructions: "Remember project notes.",
      model,
      modelContextWindowTokens: CONTEXT_WINDOW_TOKENS,
      name: "compaction-strategy-in-process",
      sandbox: JustBashSandbox.environment(),
    });

    const harness = await createInProcessEvalHarness(agent);
    try {
      const automaticResult = await harness.run({
        ...defineEval({
          description:
            "A request over the threshold compacts with the agent's own compaction strategy.",
          async test(t) {
            const session = await t.session();
            const opening = await session.send("Alice's project code word is ORCHID-42.");
            opening.expectOk();
            const measured = await session.send("Alice's notes report high usage today.");
            measured.expectOk();
            measured.notEvent("context.settled", { data: { kind: "compaction" } });

            const recall = await session.send("Please verify Alice's project notes.");
            recall.expectOk();
            recall.event("context.settled", { data: { kind: "compaction", outcome: "completed" } });
            recall.messageIncludes("CUSTOM_COMPACTION_OK");
          },
        }),
        id: "compaction/strategy-automatic",
      });
      expect(automaticResult.error).toBeUndefined();
      expect(automaticResult.verdict).toBe("passed");

      const manualResult = await harness.run({
        ...defineEval({
          description:
            "session.compact() rewrites history with the agent's own compaction strategy.",
          async test(t) {
            const session = await t.session();
            const opening = await session.send("Alice's project code word is ORCHID-42.");
            opening.expectOk();
            const second = await session.send("Bob joins Alice's project this week.");
            second.expectOk();

            const compacted = await session.compact();
            compacted.event("context.settled", {
              count: 1,
              data: { kind: "compaction", outcome: "completed" },
            });

            const recall = await session.send("Please verify Alice's project notes.");
            recall.expectOk();
            recall.messageIncludes("CUSTOM_COMPACTION_OK");
          },
        }),
        id: "compaction/strategy-manual",
      });
      expect(manualResult.error).toBeUndefined();
      expect(manualResult.verdict).toBe("passed");
    } finally {
      await harness.close();
    }
  });
});
