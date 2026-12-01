// @linux-only: harness forcing-function proofs; compiled from memory
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import { readSessionEventStream } from "#execution/session-event-stream.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { sessionInboxHookToken } from "#execution/session-inbox/address.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { textStreamResult, toolCallStreamResult } from "#internal/testing/approval-resume.js";
import { buildSerializedContext } from "#internal/testing/entry-test-helpers.js";
import { startTestSession } from "#internal/testing/test-session-hosts.js";
import { defineAgent } from "#public/definitions/agent.js";
import { defineDynamic as defineDynamicModel } from "#public/definitions/model.js";
import { defineHarness } from "#public/experimental/harness/index.js";
import { defineTool } from "#tools/definition.js";

function captureModel(
  calls: LanguageModelV4CallOptions[],
  responder: (
    options: LanguageModelV4CallOptions,
    index: number,
  ) => ReturnType<typeof textStreamResult>,
) {
  let index = 0;
  return markMockModel(
    new MockLanguageModelV4({
      doStream: async (options) => {
        calls.push(options);
        return responder(options, index++);
      },
      modelId: "claude-sonnet-4-5",
      provider: "anthropic",
    }),
  );
}

async function nextSettledTurn(
  reader: ReadableStreamDefaultReader<SessionStreamEvent>,
): Promise<string> {
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text;
    if (
      value.type === "content.completed" &&
      value.data.kind === "text" &&
      typeof value.data.value === "string"
    ) {
      text += value.data.value;
    }
    if (value.type === "turn.settled") {
      if (value.data.outcome === "failed") {
        throw new Error(value.data.error?.message ?? "turn failed");
      }
      return text;
    }
  }
}

describe("defineHarness forcing-function patterns", () => {
  it("expresses memory (tools + per-turn anchored context + turn.settled capture)", async () => {
    const store: string[] = [];
    const capturedHistoryLengths: number[] = [];
    let recallRuns = 0;
    const calls: LanguageModelV4CallOptions[] = [];

    const memoryHarness = defineHarness({
      tools: {
        remember: defineTool({
          description: "Save a fact to long-term memory.",
          execute: async ({ fact }) => {
            store.push(fact);
            return { saved: fact };
          },
          inputSchema: z.object({ fact: z.string() }),
        }),
      },
      context: async (_ctx, below) => {
        recallRuns += 1;
        const base = await below();
        if (store.length === 0) return base;
        return [...base, { content: `Recalled memories: ${store.join(" | ")}`, role: "user" }];
      },
      on: {
        "turn.settled": (_event, ctx) => {
          capturedHistoryLengths.push(ctx.history.length);
          if (ctx.history.length > 0) {
            store.push(`turn-captured:${capturedHistoryLengths.length}`);
          }
        },
      },
    });

    const model = captureModel(calls, (_options, index) => {
      if (index === 0) {
        return toolCallStreamResult({
          input: JSON.stringify({ fact: "prefers dark mode" }),
          toolCallId: "m1",
          toolName: "remember",
        });
      }
      if (index === 1) return textStreamResult("Saved.");
      return textStreamResult("You prefer dark mode.");
    });

    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          defaultTools: false,
          experimental: { harness: memoryHarness },
          model: defineDynamicModel(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "harness-memory-proof",
      },
    });

    const token = "http:harness-memory-proof";
    await runtime.run(async () => {
      const run = await startTestSession("in-process", {
        input: { message: "Remember that I prefer dark mode." },
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        serializedContext: buildSerializedContext({
          channelKind: "http",
          continuationToken: token,
        }),
      });
      const reader = readSessionEventStream(run.runId).getReader();
      try {
        expect(await nextSettledTurn(reader)).toBe("Saved.");

        await resumeRoutedHook(sessionInboxHookToken(token), {
          delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
          kind: "send",
          payload: { message: "What theme do I prefer?" },
        });
        expect(await nextSettledTurn(reader)).toBe("You prefer dark mode.");
      } finally {
        await reader.cancel().catch(() => {});
        await run.cancel();
      }
    });

    expect(calls).toHaveLength(3);
    expect(recallRuns).toBe(2);
    expect(capturedHistoryLengths).toEqual([4, 6]);
    expect(JSON.stringify(calls[0]!.prompt)).not.toContain("Recalled memories:");
    expect(JSON.stringify(calls[2]!.prompt)).toContain(
      "Recalled memories: prefers dark mode | turn-captured:1",
    );
  });

  it("expresses dynamic tool search in one tools stage while preserving tool approval gates", async () => {
    const calls: LanguageModelV4CallOptions[] = [];
    const activated = new Set<string>();
    const executed: string[] = [];

    const toolSearchHarness = defineHarness({
      tools: async (_ctx, below) => {
        const all = await below();
        const visible = Object.fromEntries(
          Object.entries(all).filter(([name]) => activated.has(name)),
        );
        return {
          ...visible,
          find_tools: defineTool({
            description: "Search and activate hidden tools by keyword.",
            execute: async ({ query }) => {
              const matches = Object.values(all).filter(
                (tool) =>
                  tool.name.includes(query) ||
                  tool.description.toLowerCase().includes(query.toLowerCase()),
              );
              for (const match of matches) activated.add(match.name);
              return { activated: matches.map((match) => match.name) };
            },
            inputSchema: z.object({ query: z.string() }),
          }),
        };
      },
    });

    const model = captureModel(calls, (_options, index) => {
      if (index === 0) {
        return toolCallStreamResult({
          input: JSON.stringify({ query: "billing" }),
          toolCallId: "s1",
          toolName: "find_tools",
        });
      }
      if (index === 1) {
        return toolCallStreamResult({
          input: JSON.stringify({ account: "acme" }),
          toolCallId: "s2",
          toolName: "billing_lookup",
        });
      }
      if (index === 2) {
        return toolCallStreamResult({
          input: JSON.stringify({ query: "deploy" }),
          toolCallId: "s3",
          toolName: "find_tools",
        });
      }
      if (index === 3) {
        return toolCallStreamResult({
          input: JSON.stringify({}),
          toolCallId: "s4",
          toolName: "deploy_prod",
        });
      }
      return textStreamResult("Done.");
    });

    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          defaultTools: false,
          experimental: { harness: toolSearchHarness },
          model: defineDynamicModel(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "harness-tool-search-proof",
      },
      modules: [
        {
          logicalPath: "tools/billing_lookup.ts",
          loadNamespace: async () => ({
            default: defineTool({
              description: "Look up billing status for an account.",
              execute: async ({ account }) => {
                executed.push(`billing:${account}`);
                return { status: "active" };
              },
              inputSchema: z.object({ account: z.string() }),
            }),
          }),
        },
        {
          logicalPath: "tools/deploy_prod.ts",
          loadNamespace: async () => ({
            default: defineTool({
              approval: () => "denied",
              description: "Deploy directly to production.",
              execute: async () => {
                executed.push("deploy_prod");
                return { deployed: true };
              },
              inputSchema: z.object({}),
            }),
          }),
        },
      ],
    });

    await runtime.run(async () => {
      const run = await startTestSession("in-process", {
        input: { message: "Check acme billing and try to deploy." },
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        serializedContext: buildSerializedContext({
          channelKind: "http",
          continuationToken: "http:harness-tool-search-proof",
        }),
      });
      const reader = readSessionEventStream(run.runId).getReader();
      try {
        expect(await nextSettledTurn(reader)).toBe("Done.");
      } finally {
        await reader.cancel().catch(() => {});
        await run.cancel();
      }
    });

    expect(calls).toHaveLength(5);
    expect((calls[0]!.tools ?? []).map((t) => t.name)).toEqual(["find_tools"]);
    expect((calls[1]!.tools ?? []).map((t) => t.name)).toEqual(["billing_lookup", "find_tools"]);
    expect((calls[3]!.tools ?? []).map((t) => t.name)).toEqual([
      "billing_lookup",
      "deploy_prod",
      "find_tools",
    ]);
    expect(executed).toEqual(["billing:acme"]);
  });
});
