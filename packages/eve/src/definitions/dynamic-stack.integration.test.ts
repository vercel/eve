// @linux-only: kernel reactions/memos; in-process + workflow
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { calls, deliveries } from "#protocol/session-projection/public-view.js";
import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";

import { defineDynamic } from "#dynamic/definition.js";
import { defineDynamic as defineDynamicModel } from "#definitions/authoring/model.js";
import { sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { attachClientContext } from "#shared/client-context.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult, toolCallStreamResult } from "#testing/approval-resume.js";
import { buildSerializedContext, withTimeout } from "#testing/entry-test-helpers.js";
import { captureTurnEvents } from "#testing/events.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import { startTestSession, type TestHostKind } from "#testing/test-session-hosts.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { defineMemory } from "#public/memory/index.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

setFlagsFromString("--expose_gc");
const gc = runInNewContext("gc") as () => void;

async function collected(ref: WeakRef<object>): Promise<boolean> {
  for (let attempt = 0; attempt < 200 && ref.deref() !== undefined; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    gc();
  }
  return ref.deref() === undefined;
}

const ALICE = {
  attributes: {},
  authenticator: "test",
  issuer: "test",
  principalId: "alice",
  principalType: "user" as const,
};
const RECALLED = "Recalled: Alice prefers short answers.";
const POLICY = "Answer in one sentence.";

function isSummaryRequest(prompt: LanguageModelV4Prompt): boolean {
  return JSON.stringify(prompt).includes("CONTEXT CHECKPOINT COMPACTION");
}

function textOf(message: { readonly content: unknown }): string {
  if (typeof message.content === "string") return message.content;
  return (message.content as readonly { type: string; text?: string }[])
    .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
    .join("");
}

function lastUserText(prompt: LanguageModelV4Prompt): string {
  for (const message of [...prompt].reverse()) {
    if (message.role !== "user") continue;
    return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  }
  return "";
}

function scriptedModel(log: string[], prompts: LanguageModelV4Prompt[]) {
  const summary = () => {
    log.push("call:summary");
    return textStreamResult("Alice asked for lookups.");
  };
  return markMockModel(
    new MockLanguageModelV4({
      doGenerate: async () => {
        log.push("call:summary");
        return {
          content: [{ text: "Alice asked for lookups.", type: "text" }],
          finishReason: { raw: undefined, unified: "stop" },
          usage: {
            inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 1, total: 1 },
            outputTokens: { reasoning: 0, text: 1, total: 1 },
          },
          warnings: [],
        };
      },
      doStream: async ({ prompt }) => {
        if (isSummaryRequest(prompt)) return summary();
        log.push("call:turn");
        prompts.push(prompt);
        return prompt.at(-1)?.role === "tool"
          ? textStreamResult("Done.")
          : toolCallStreamResult({
              input: "{}",
              toolCallId: `call-${log.length}`,
              toolName: "lookup",
            });
      },
      modelId: "scripted-model",
      provider: "eve-test",
    }),
  );
}

async function until(log: readonly string[], entry: string, count: number): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (log.filter((value) => value === entry).length < count) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${count}× "${entry}". Log: ${log.join(", ")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("reactions", () => {
  it("evaluates each surface before model calls, runs memos once per key, and acts on hook commands", async () => {
    const log: string[] = [];
    const prompts: LanguageModelV4Prompt[] = [];
    const model = scriptedModel(log, prompts);
    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamicModel(async (ctx) => {
            await ctx.memo(ctx.session.id, () => {
              log.push("memo:model");
              return "scripted";
            });
            return { model, modelContextWindowTokens: 200_000 };
          }),
        }),
        name: "reactions",
      },
      memory: {
        notes: defineMemory({
          provider: {
            capture: {
              "compaction.requested": ({ compaction, messages, turn }) => {
                log.push("capture:compaction");
                log.push(`capture:compaction:turn:${String(turn?.id)}`);
                log.push(`capture:compaction:model:${compaction.modelId}`);
                log.push(`capture:compaction:history:${JSON.stringify(messages.map(textOf))}`);
              },
              "turn.completed": ({ turn }) => {
                log.push("capture:turn");
                log.push(`capture:input:${JSON.stringify(turn.input.map(textOf))}`);
              },
            },
            recall: {
              "turn.started": ({ turn }) => {
                log.push("resolve:recall");
                log.push(`recall:input:${JSON.stringify(turn.input.map(textOf))}`);
                const content = `${RECALLED} (turn ${turn.sequence + 1})`;
                return { messages: [{ content, id: "preference" }] };
              },
            },
          },
          scope: "test",
        }),
      },
      tools: {
        lookup: defineDynamic(() => {
          log.push("evaluate:tools");
          return {
            lookup: defineTool({
              description: "Look something up.",
              execute: async () => ({ found: log.length > 0 }),
              inputSchema: {},
            }),
          };
        }),
      },
      instructions: {
        policy: defineDynamic(() => {
          log.push("evaluate:instructions");
          return defineInstructions({ content: POLICY });
        }),
      },
      hooks: {
        gate: defineHook({
          events: {
            "turn.started": (_fact, ctx) => {
              log.push("hook:turn");
              const text = JSON.stringify(deliveries(ctx.view));
              if (text.includes("[cancel]")) ctx.cancel("Asked to stop.");
            },
            "turn.settled": (fact) => {
              log.push(`turn:${fact.data.outcome}`);
            },
          },
        }),
        compactor: defineHook({
          events: {
            "context.settled": (fact) => {
              log.push(`context:${fact.data.kind}:${fact.data.outcome}`);
            },
          },
        }),
      },
    });
    const continuationToken = "http:reactions";

    await runtime.run(async () => {
      const run = await startTestSession("in-process", {
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        input: { message: "Look up the first thing." },
        serializedContext: buildSerializedContext({
          auth: ALICE,
          channelKind: "http",
          continuationToken,
        }),
      });
      const inbox = sessionInboxHookToken(continuationToken);
      try {
        await until(log, "capture:turn", 1);
        await resumeRoutedHook(inbox, { kind: "compact", deliveryId: "compact-second-turn" });
        await until(log, "context:compaction:completed", 1);
        await resumeRoutedHook(inbox, {
          auth: ALICE,
          delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
          kind: "send",
          payload: { message: "Look up the second thing." },
        });
        await until(log, "capture:turn", 2);
        await resumeRoutedHook(inbox, {
          auth: ALICE,
          delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
          kind: "send",
          payload: { message: "[cancel] Look up a third thing." },
        });
        await until(log, "hook:turn", 3);
        await until(log, "turn:cancelled", 1);
      } finally {
        await run.cancel().catch(() => {});
      }
    });

    expect(log.filter((entry) => entry === "memo:model")).toHaveLength(1);
    expect(log.filter((entry) => entry === "evaluate:instructions").length).toBeGreaterThanOrEqual(
      4,
    );
    expect(log.filter((entry) => entry === "evaluate:tools").length).toBeGreaterThanOrEqual(4);
    expect(log.indexOf("evaluate:tools")).toBeLessThan(log.indexOf("call:turn"));
    expect(log.filter((entry) => entry === "resolve:recall")).toHaveLength(2);
    expect(log).toContain(`recall:input:${JSON.stringify(["Look up the first thing."])}`);
    expect(log).toContain(`capture:input:${JSON.stringify(["Look up the first thing."])}`);
    for (const prompt of prompts) {
      expect(JSON.stringify(prompt)).toContain(RECALLED);
      expect(JSON.stringify(prompt)).toContain(POLICY);
    }
    const texts = (prompt: LanguageModelV4Prompt) =>
      prompt.flatMap((message) =>
        message.role === "user"
          ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
          : [],
      );
    expect(texts(prompts[0]!).slice(-2)).toEqual([
      `<recalled_memory slot="notes">\n${RECALLED} (turn 1)\n</recalled_memory>`,
      "Look up the first thing.",
    ]);
    expect(prompts[1]!.slice(0, prompts[0]!.length)).toEqual(prompts[0]);
    expect(texts(prompts[2]!).slice(-2)).toEqual([
      `<recalled_memory slot="notes">\n${RECALLED} (turn 2)\n</recalled_memory>`,
      "Look up the second thing.",
    ]);
    expect(JSON.stringify(prompts[2])).not.toContain("(turn 1)");
    expect(JSON.stringify(prompts[1])).toContain('"found":true');

    const secondTurn = log.slice(log.indexOf("capture:turn") + 1, log.lastIndexOf("capture:turn"));
    expect(log.filter((entry) => entry === "call:summary")).toHaveLength(1);
    expect(secondTurn.indexOf("call:summary")).toBeLessThan(secondTurn.indexOf("call:turn"));

    expect(log.filter((entry) => entry === "capture:compaction")).toHaveLength(1);
    expect(log.indexOf("capture:compaction")).toBeLessThan(log.indexOf("call:summary"));
    expect(log).toContain("capture:compaction:model:eve-test/scripted-model");
    const captured = log.find((entry) => entry.startsWith("capture:compaction:history:"))!;
    expect(captured).toContain("Look up the first thing.");

    expect(prompts.map(lastUserText).some((text) => text.includes("[cancel]"))).toBe(false);
  }, 90_000);

  it("fails a compaction whose memory capture throws, and keeps the history", async () => {
    const log: string[] = [];
    const prompts: LanguageModelV4Prompt[] = [];
    const model = scriptedModel(log, prompts);
    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({ model, modelContextWindowTokens: 200_000 } as never),
        name: "capture-fails",
      },
      memory: {
        notes: defineMemory({
          provider: {
            capture: {
              "compaction.requested": () => {
                log.push("capture:compaction");
                throw new Error("The store is down.");
              },
            },
            recall: { "turn.started": () => null },
          },
          scope: "test",
        }),
      },
      tools: {
        lookup: defineDynamic(() => ({
          lookup: defineTool({
            description: "Look something up.",
            execute: async () => ({ found: true }),
            inputSchema: {},
          }),
        })),
      },
      hooks: {
        observe: defineHook({
          events: {
            "context.settled": (fact) => {
              log.push(`context:${fact.data.kind}:${fact.data.outcome}`);
            },
            "turn.settled": (fact) => {
              log.push(`turn:${fact.data.outcome}`);
            },
          },
        }),
      },
    });
    const continuationToken = "http:capture-fails";

    await runtime.run(async () => {
      const run = await startTestSession("in-process", {
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        input: { message: "Look up the first thing." },
        serializedContext: buildSerializedContext({
          auth: ALICE,
          channelKind: "http",
          continuationToken,
        }),
      });
      const inbox = sessionInboxHookToken(continuationToken);
      try {
        await until(log, "turn:completed", 1);
        await resumeRoutedHook(inbox, { kind: "compact", deliveryId: "compact-fails" });
        await until(log, "context:compaction:failed", 1);
      } finally {
        await run.cancel().catch(() => {});
      }
    });

    expect(log.filter((entry) => entry === "capture:compaction")).toHaveLength(1);
    expect(log).not.toContain("call:summary");
    expect(log).not.toContain("context:compaction:completed");
  }, 90_000);

  it("finishes a compaction that a cancel arrives during, and ignores the cancel", async () => {
    const log: string[] = [];
    const prompts: LanguageModelV4Prompt[] = [];
    const model = scriptedModel(log, prompts);
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({ model, modelContextWindowTokens: 200_000 } as never),
        name: "cancel-during-compaction",
      },
      memory: {
        notes: defineMemory({
          provider: {
            capture: {
              "compaction.requested": async () => {
                log.push("capture:compaction");
                await released;
              },
            },
            recall: { "turn.started": () => null },
          },
          scope: "test",
        }),
      },
      tools: {
        lookup: defineDynamic(() => ({
          lookup: defineTool({
            description: "Look something up.",
            execute: async () => ({ found: true }),
            inputSchema: {},
          }),
        })),
      },
      hooks: {
        observe: defineHook({
          events: {
            "context.settled": (fact) => {
              log.push(`context:${fact.data.kind}:${fact.data.outcome}`);
            },
            "delivery.settled": (fact) => {
              log.push(`settled:${fact.data.deliveryId}:${fact.data.outcome}`);
            },
            "turn.settled": (fact) => {
              log.push(`turn:${fact.data.outcome}`);
            },
          },
        }),
      },
    });
    const continuationToken = "http:cancel-during-compaction";

    await runtime.run(async () => {
      const run = await startTestSession("in-process", {
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        input: { message: "Look up the first thing." },
        serializedContext: buildSerializedContext({
          auth: ALICE,
          channelKind: "http",
          continuationToken,
        }),
      });
      const inbox = sessionInboxHookToken(continuationToken);
      try {
        await until(log, "turn:completed", 1);
        await resumeRoutedHook(inbox, { kind: "compact", deliveryId: "compact" });
        await until(log, "capture:compaction", 1);
        await resumeRoutedHook(inbox, { kind: "cancel", deliveryId: "cancel" });
        await new Promise((resolve) => setTimeout(resolve, 200));
        release();
        await until(log, "settled:cancel:ignored", 1);
        await until(log, "settled:compact:applied", 1);
      } finally {
        release();
        await run.cancel().catch(() => {});
      }
    });

    expect(log).toContain("context:compaction:completed");
  }, 90_000);

  it("gives memory tools the scope recall resolved for the same turn", async () => {
    const log: string[] = [];
    const prompts: LanguageModelV4Prompt[] = [];
    const model = scriptedModel(log, prompts);
    let thread = "thread-1";
    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({ model, modelContextWindowTokens: 200_000 } as never),
        name: "memory-scope",
      },
      memory: {
        notes: defineMemory({
          provider: {
            recall: {
              "turn.started": ({ memory }) => {
                log.push(`recall:${JSON.stringify(memory.scope)}`);
                return null;
              },
            },
            tools: async ({ memory }) => {
              log.push(`tools:${JSON.stringify(memory.scope)}`);
              return {
                lookup: defineTool({
                  description: "Look something up.",
                  execute: async () => ({ found: true }),
                  inputSchema: {},
                }),
              };
            },
          },
          scope: () => thread,
        }),
      },
      hooks: {
        observe: defineHook({
          events: {
            "turn.settled": () => {
              log.push("turn:settled");
            },
          },
        }),
      },
    });
    const continuationToken = "http:memory-scope";

    await runtime.run(async () => {
      const run = await startTestSession("in-process", {
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        input: { message: "Look up the first thing." },
        serializedContext: buildSerializedContext({
          auth: ALICE,
          channelKind: "http",
          continuationToken,
        }),
      });
      const inbox = sessionInboxHookToken(continuationToken);
      try {
        await until(log, "turn:settled", 1);
        thread = "thread-2";
        await resumeRoutedHook(inbox, {
          auth: ALICE,
          delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
          kind: "send",
          payload: { message: "Look up the second thing." },
        });
        await until(log, "turn:settled", 2);
      } finally {
        await run.cancel().catch(() => {});
      }
    });

    const turns = [
      log.slice(0, log.indexOf("turn:settled")),
      log.slice(log.indexOf("turn:settled")),
    ];
    for (const [index, entries] of turns.entries()) {
      const recalled = entries.filter((entry) => entry.startsWith("recall:"));
      expect(recalled).toHaveLength(1);
      expect(recalled[0]).toContain(`thread-${index + 1}`);
      const tools = entries.filter((entry) => entry.startsWith("tools:"));
      expect(tools.length).toBeGreaterThan(0);
      expect(tools.map((entry) => entry.slice("tools:".length))).toEqual(
        tools.map(() => recalled[0]!.slice("recall:".length)),
      );
    }
  }, 90_000);

  it("runs a ctx.agent model override instead of the agent's dynamic model", async () => {
    const log: string[] = [];
    const started: string[] = [];
    const model = scriptedModel(log, []);
    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamicModel(() => {
            log.push("model:selected");
            return { model, modelContextWindowTokens: 200_000 };
          }),
        } as never),
        name: "overridden",
      },
      hooks: {
        observe: defineHook({
          events: {
            "model.started": (event: { readonly data: { readonly modelId: string } }) => {
              started.push(event.data.modelId);
            },
            "turn.settled": () => {
              log.push("turn:settled");
            },
          },
        } as never),
      },
    });

    await runtime.run(async () => {
      const run = await startTestSession("in-process", {
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        input: { message: "Alice asks Bob's researcher for a summary." },
        serializedContext: {
          ...buildSerializedContext({
            auth: ALICE,
            channelKind: "http",
            continuationToken: "http:overridden",
          }),
          "eve.agentSessionRuntimeOverrides": {
            model: { contextWindowTokens: 200_000, id: "openai/gpt-6.1-sol" },
          },
        },
      });
      try {
        await until(log, "turn:settled", 1);
      } finally {
        await run.cancel().catch(() => {});
      }
    });

    expect(started).toEqual(["openai/gpt-6.1-sol"]);
    expect(log).not.toContain("model:selected");
    expect(log).not.toContain("call:turn");
  }, 90_000);

  it("resolves a dynamic model's context window from the build without calling AI Gateway", async () => {
    const log: string[] = [];
    const started: string[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => {
          log.push("call:turn");
          return textStreamResult("Done.");
        },
        modelId: "gpt-5.4",
        provider: "openai.responses",
      }),
    );
    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({ model: defineDynamicModel(() => model) } as never),
        name: "build-metadata",
      },
      hooks: {
        observe: defineHook({
          events: {
            "model.started": (event: { readonly data: { readonly modelId: string } }) => {
              started.push(event.data.modelId);
            },
            "turn.settled": () => {
              log.push("turn:settled");
            },
          },
        } as never),
      },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      await runtime.run(async () => {
        const run = await startTestSession("in-process", {
          kind: "initial",
          ownerDeploymentId: "dpl_inline",
          input: { message: "Alice asks for a short status update." },
          serializedContext: buildSerializedContext({
            auth: ALICE,
            channelKind: "http",
            continuationToken: "http:build-metadata",
          }),
        });
        try {
          await until(log, "turn:settled", 1);
        } finally {
          await run.cancel().catch(() => {});
        }
      });

      expect(started).toEqual(["openai/gpt-5.4"]);
      expect(fetchSpy.mock.calls.map(([input]) => String(input))).not.toContainEqual(
        expect.stringContaining("ai-gateway.vercel.sh"),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  }, 90_000);

  it("reads the session's sandbox from a dynamic value once per memo key, across turns", async () => {
    const log: string[] = [];
    const prompts: LanguageModelV4Prompt[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          prompts.push(prompt);
          return prompt.some((message) => message.role === "tool")
            ? textStreamResult("Checked out.")
            : toolCallStreamResult({
                input: "{}",
                toolCallId: "call-checkout",
                toolName: "checkout",
              });
        },
        modelId: "scripted-model",
        provider: "eve-test",
      }),
    );
    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamicModel(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "repo-guidelines",
      },
      tools: {
        checkout: defineTool({
          description: "Check out the repository.",
          execute: async (_input, ctx) => {
            const sandbox = await ctx.getSandbox();
            await sandbox.writeTextFile({ content: "Run pnpm test.", path: "AGENTS.md" });
            return { checkedOut: true };
          },
          inputSchema: {},
        }),
      },
      instructions: {
        guidelines: defineDynamic(async (ctx) => {
          const checkout = calls(ctx.view, { name: "checkout" })
            .filter((call) => call.state === "completed")
            .at(-1);
          if (checkout === undefined) return null;
          const text = await ctx.memo(["agents-md", checkout.callId], async () => {
            log.push("read:AGENTS.md");
            return (await ctx.getSandbox()).readTextFile({ path: "AGENTS.md" });
          });
          return text === null ? null : defineInstructions({ content: text, role: "user" });
        }),
      },
      hooks: {
        observe: defineHook({
          events: {
            "turn.settled": () => {
              log.push("turn:settled");
            },
          },
        }),
      },
    });

    const continuationToken = "http:repo-guidelines";

    await runtime.run(async () => {
      const run = await startTestSession("in-process", {
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        input: { message: "Check out the repository." },
        serializedContext: buildSerializedContext({
          auth: ALICE,
          channelKind: "http",
          continuationToken,
        }),
      });
      try {
        await until(log, "turn:settled", 1);
        await resumeRoutedHook(sessionInboxHookToken(continuationToken), {
          auth: ALICE,
          delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
          kind: "send",
          payload: { message: "What do the guidelines say?" },
        });
        await until(log, "turn:settled", 2);
      } finally {
        await run.cancel().catch(() => {});
      }
    });

    expect(prompts).toHaveLength(3);
    expect(JSON.stringify(prompts[0])).not.toContain("Run pnpm test.");
    expect(JSON.stringify(prompts[1])).toContain("Run pnpm test.");
    expect(JSON.stringify(prompts[2])).toContain("Run pnpm test.");
    expect(log.filter((entry) => entry === "read:AGENTS.md")).toEqual(["read:AGENTS.md"]);
  }, 60_000);

  it("places a turn's client context after the user-role instruction that turn announces", async () => {
    const log: string[] = [];
    const prompts: LanguageModelV4Prompt[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          prompts.push(prompt);
          return textStreamResult("Done.");
        },
        modelId: "scripted-model",
        provider: "eve-test",
      }),
    );
    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamicModel(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "client-context-order",
      },
      instructions: {
        policy: defineInstructions({ content: POLICY, role: "user" }),
      },
      hooks: {
        observe: defineHook({
          events: {
            "turn.settled": () => {
              log.push("turn:settled");
            },
          },
        }),
      },
    });

    await runtime.run(async () => {
      const run = await startTestSession("in-process", {
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        input: attachClientContext({ message: "Hello." }, ["Client page: /settings"]),
        serializedContext: buildSerializedContext({
          auth: ALICE,
          channelKind: "http",
          continuationToken: "http:client-context-order",
        }),
      });
      try {
        await until(log, "turn:settled", 1);
      } finally {
        await run.cancel().catch(() => {});
      }
    });

    expect(prompts).toHaveLength(1);
    const users = prompts[0]!.filter((message) => message.role === "user").map(textOf);
    expect(users.slice(-3)).toEqual([
      expect.stringContaining(POLICY),
      expect.stringContaining("Client page: /settings"),
      "Hello.",
    ]);
  }, 60_000);

  describe("across deployments", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("runs memos again on a new deployment", async () => {
      const log: string[] = [];
      const prompts: LanguageModelV4Prompt[] = [];
      const model = scriptedModel(log, prompts);
      vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_first");
      const runtime = await createTestRuntime({
        agent: {
          definition: defineAgent({ model, modelContextWindowTokens: 200_000 } as never),
          name: "deployments",
        },
        instructions: {
          policy: defineDynamic(async (ctx) => {
            const content = await ctx.memo(ctx.session.id, () => {
              log.push(`memo:policy:${process.env.VERCEL_DEPLOYMENT_ID}`);
              return POLICY;
            });
            return defineInstructions({ content });
          }),
        },
        tools: {
          lookup: defineDynamic(() => ({
            lookup: defineTool({
              description: "Look something up.",
              execute: async () => ({ found: true }),
              inputSchema: {},
            }),
          })),
        },
        hooks: {
          observe: defineHook({
            events: {
              "turn.settled": () => {
                log.push("turn:settled");
              },
            },
          }),
        },
      });
      const continuationToken = "http:deployments";

      await runtime.run(async () => {
        const run = await startTestSession("in-process", {
          kind: "initial",
          ownerDeploymentId: "dpl_inline",
          input: { message: "Look up the first thing." },
          serializedContext: buildSerializedContext({
            auth: ALICE,
            channelKind: "http",
            continuationToken,
          }),
        });
        const inbox = sessionInboxHookToken(continuationToken);
        try {
          await until(log, "turn:settled", 1);
          vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_second");
          await resumeRoutedHook(inbox, {
            auth: ALICE,
            delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
            kind: "send",
            payload: { message: "Look up the second thing." },
          });
          await until(log, "turn:settled", 2);
        } finally {
          await run.cancel().catch(() => {});
        }
      });

      expect(log.filter((entry) => entry.startsWith("memo:policy:"))).toEqual([
        "memo:policy:dpl_first",
        "memo:policy:dpl_second",
      ]);
      for (const prompt of prompts) expect(JSON.stringify(prompt)).toContain(POLICY);
    }, 90_000);
  });

  describe("live definition release", () => {
    async function withLiveReleaseSession(
      options: {
        readonly approval?: ReturnType<typeof always>;
        readonly capabilities?: Record<string, unknown>;
        readonly doStream: () => Promise<ReturnType<typeof textStreamResult>>;
        readonly host: TestHostKind;
        readonly name: string;
      },
      body: (session: {
        readonly continuationToken: string;
        readonly getBuilt: () => WeakRef<object> | undefined;
        readonly stream: ReturnType<typeof captureTurnEvents>;
      }) => Promise<void>,
    ): Promise<void> {
      let built: WeakRef<object> | undefined;
      const model = markMockModel(
        new MockLanguageModelV4({
          doStream: options.doStream,
          modelId: options.name,
          provider: "eve-test",
        }),
      );
      const runtime = await createTestRuntime({
        agent: {
          definition: defineAgent({
            model: defineDynamicModel(() => ({ model, modelContextWindowTokens: 200_000 })),
          }),
          name: options.name,
        },
        tools: {
          lookup: defineDynamic((ctx) => {
            const tool = defineTool({
              ...(options.approval !== undefined && { approval: options.approval }),
              description: "Look something up.",
              execute: async () => ({ found: true, session: ctx.session.id }),
              inputSchema: {},
            });
            built = new WeakRef(tool);
            return tool;
          }),
        },
      });
      const continuationToken = `http:${options.name}`;
      await runtime.run(async () => {
        const run = await startTestSession(options.host, {
          input: { message: "Alice asks for a summary." },
          kind: "initial",
          ownerDeploymentId: "dpl_inline",
          serializedContext: {
            ...buildSerializedContext({
              auth: ALICE,
              channelKind: "http",
              continuationToken,
            }),
            ...(options.capabilities !== undefined && {
              "eve.capabilities": options.capabilities,
            }),
          },
        });
        const stream = captureTurnEvents(run);
        try {
          await body({ continuationToken, getBuilt: () => built, stream });
        } finally {
          stream.dispose();
          await run.cancel().catch(() => {});
        }
      });
    }

    it("releases live definition results when a turn settles", async () => {
      await withLiveReleaseSession(
        {
          doStream: async () => textStreamResult("Done."),
          host: "workflow",
          name: "live-release-workflow",
        },
        async ({ continuationToken, getBuilt, stream }) => {
          await withTimeout(stream.nextTurn(), "first turn");
          const first = getBuilt();
          expect(first).toBeDefined();
          expect(await collected(first!)).toBe(true);
          await resumeRoutedHook(sessionInboxHookToken(continuationToken), {
            auth: ALICE,
            delivery: createChannelDeliveryMetadata({
              channelKind: "http",
              channelName: "test",
            }),
            kind: "send",
            payload: { message: "Alice asks for another one." },
          });
          await withTimeout(stream.nextTurn(), "second turn");
          const second = getBuilt();
          expect(second).toBeDefined();
          expect(second).not.toBe(first);
          expect(await collected(second!)).toBe(true);
        },
      );
    }, 60_000);

    it("retains live definition results while paused and releases them on cancel", async () => {
      await withLiveReleaseSession(
        {
          approval: always(),
          capabilities: { requestInput: true },
          doStream: async () =>
            toolCallStreamResult({
              input: "{}",
              toolCallId: "call-approval",
              toolName: "lookup",
            }),
          host: "in-process",
          name: "live-release-paused-cancel",
        },
        async ({ continuationToken, getBuilt, stream }) => {
          await withTimeout(
            stream.nextUntil((event) => event.type === "turn.paused"),
            "turn paused",
          );
          gc();
          expect(getBuilt()?.deref()).toBeDefined();
          await resumeRoutedHook(sessionInboxHookToken(continuationToken), {
            deliveryId: "cancel-paused",
            kind: "cancel",
          });
          const events = await withTimeout(
            stream.nextUntil((event) => event.type === "turn.settled"),
            "cancelled turn settled",
          );
          expect(events.at(-1)).toMatchObject({
            data: { outcome: "cancelled" },
            type: "turn.settled",
          });
          expect(await collected(getBuilt()!)).toBe(true);
        },
      );
    }, 60_000);
  });

  it("evaluates gated tools concurrently and reuses lifetime: turn tools across steps of one turn", async () => {
    const log: string[] = [];
    const prompts: LanguageModelV4Prompt[] = [];
    const model = scriptedModel(log, prompts);
    let stepToolRuns = 0;
    let enabledTurnRuns = 0;
    let gatedOffTurnRuns = 0;
    const gateFirstTurn = Promise.withResolvers<void>();
    const startedFirstTurn: string[] = [];

    const waitConcurrentOnFirstRun = async (label: string) => {
      if (startedFirstTurn.length < 2) {
        startedFirstTurn.push(label);
        if (startedFirstTurn.length === 2) gateFirstTurn.resolve();
        await gateFirstTurn.promise;
      }
    };

    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({ model, modelContextWindowTokens: 200_000 } as never),
        name: "concurrent-turn-lifetime",
      },
      tools: {
        lookup: defineDynamic(
          async () => {
            enabledTurnRuns += 1;
            await waitConcurrentOnFirstRun("lookup");
            return {
              lookup: defineTool({
                description: `Look up (${enabledTurnRuns}).`,
                execute: async () => ({ found: true }),
                inputSchema: {},
              }),
            };
          },
          { lifetime: "turn" },
        ),
        gated_off: defineDynamic(
          async () => {
            gatedOffTurnRuns += 1;
            await waitConcurrentOnFirstRun("gated_off");
            return null;
          },
          { lifetime: "turn" },
        ),
        per_step: defineDynamic(() => {
          stepToolRuns += 1;
          return {
            per_step: defineTool({
              description: `Step (${stepToolRuns}).`,
              execute: async () => null,
              inputSchema: {},
            }),
          };
        }),
      },
      hooks: {
        observe: defineHook({
          events: {
            "turn.settled": (fact) => {
              log.push(`turn:${fact.data.outcome}`);
            },
          },
        }),
      },
    });
    const continuationToken = "http:concurrent-turn-lifetime";

    await runtime.run(async () => {
      const run = await startTestSession("in-process", {
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        input: { message: "First turn." },
        serializedContext: buildSerializedContext({
          auth: ALICE,
          channelKind: "http",
          continuationToken,
        }),
      });
      const inbox = sessionInboxHookToken(continuationToken);
      try {
        await until(log, "turn:completed", 1);
        expect(startedFirstTurn).toEqual(["lookup", "gated_off"]);
        expect(enabledTurnRuns).toBe(1);
        expect(gatedOffTurnRuns).toBe(1);
        expect(stepToolRuns).toBe(2);

        await resumeRoutedHook(inbox, {
          auth: ALICE,
          delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
          kind: "send",
          payload: { message: "Second turn." },
        });
        await until(log, "turn:completed", 2);
        expect(enabledTurnRuns).toBe(2);
        expect(gatedOffTurnRuns).toBe(2);
        expect(stepToolRuns).toBe(4);
      } finally {
        await run.cancel().catch(() => {});
      }
    });
  }, 60_000);
});
