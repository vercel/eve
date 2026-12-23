import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { contextStorage } from "#context/container.js";
import { AgentSessionRuntimeOverridesKey } from "#context/keys.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { defineDynamic as defineDynamicModel } from "#definitions/authoring/model.js";
import { defineDynamic } from "#dynamic/definition.js";
import { resolveSessionAgentFromSource } from "#execution/session/runtime-artifacts-source.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import type { RuntimeSessionHandle } from "#hosts/runtime/types.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { calls, deliveries } from "#protocol/session-projection/public-view.js";
import { defineMemory } from "#public/memory/index.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { ALICE } from "#testing/core-session.js";
import { withTimeout } from "#testing/entry-test-helpers.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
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

const RECALLED = "Recalled: Alice prefers short answers.";
const POLICY = "Answer in one sentence.";

const textOf = (message: { readonly content: unknown }): string =>
  typeof message.content === "string"
    ? message.content
    : (message.content as readonly { type: string; text?: string }[])
        .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
        .join("");

const lastUserText = (prompt: LanguageModelV4Prompt): string => {
  const last = [...prompt].reverse().find((message) => message.role === "user");
  return last === undefined
    ? ""
    : last.content.map((part) => (part.type === "text" ? part.text : "")).join("");
};

const lookupTool = (execute: () => Promise<unknown> = async () => ({ found: true })) =>
  defineTool({ description: "Look something up.", execute, inputSchema: {} });

const observeTurns = (log: string[], extra: Record<string, unknown> = {}) => ({
  observe: defineHook({
    events: {
      "turn.settled": () => void log.push("turn:settled"),
      ...extra,
    },
  } as never),
});

function scriptedModel(log: string[], prompts: LanguageModelV4Prompt[]) {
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
        if (JSON.stringify(prompt).includes("CONTEXT CHECKPOINT COMPACTION")) {
          log.push("call:summary");
          return textStreamResult("Alice asked for lookups.");
        }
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
  const deadline = Date.now() + 10_000;
  while (log.filter((value) => value === entry).length < count) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${count}× "${entry}". Log: ${log.join(", ")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function withLocalDynamicSession(
  descriptor: Parameters<typeof createTestRuntime>[0],
  options: {
    readonly beforeStart?: () => void;
    readonly compiled?: boolean;
    readonly continuationToken: string;
    readonly extraContext?: Readonly<Record<string, unknown>>;
    readonly input: Record<string, unknown>;
  },
  body: (session: {
    readonly cancel: () => Promise<void>;
    readonly compact: () => Promise<void>;
    readonly handle: RuntimeSessionHandle;
    readonly send: (message: string) => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const runWith = async (config: unknown) => {
    const agent = createAgent(config as never);
    try {
      const handle = agent.session(options.continuationToken);
      const initialMessage = options.input.message as string;
      const clientContext = readClientContext(options.input);
      const initialDelivery = await handle.send(initialMessage, {
        auth: ALICE,
        ...(clientContext !== undefined && { clientContext }),
        ...(options.input.metadata !== undefined && {
          metadata: options.input.metadata as never,
        }),
      });
      void initialDelivery.result().catch(() => undefined);
      await body({
        cancel: async () => {
          const d = await handle.cancel();
          void d.result().catch(() => undefined);
        },
        compact: async () => {
          const d = await handle.compact();
          void d.result().catch(() => undefined);
        },
        handle,
        send: async (message) => {
          const d = await handle.send(message, { auth: ALICE });
          void d.result().catch(() => undefined);
        },
      });
    } finally {
      await agent.close().catch(() => {});
    }
  };

  if (options.compiled === true) {
    const test = await createTestRuntime(descriptor);
    options.beforeStart?.();
    await test.run(async () => {
      const resolved = await resolveSessionAgentFromSource({
        compiledArtifactsSource: { kind: "bundled" },
      });
      await runWith(resolved.config!);
    });
    return;
  }

  const def = (descriptor.agent?.definition ?? {}) as Record<string, unknown>;
  options.beforeStart?.();
  await runWith({
    defaultTools: false,
    ...def,
    ...(descriptor.hooks !== undefined && { hooks: descriptor.hooks }),
    ...(descriptor.instructions !== undefined && { instructions: descriptor.instructions }),
    ...(descriptor.memory !== undefined && { memory: descriptor.memory }),
    ...(descriptor.sandbox !== undefined && { sandbox: descriptor.sandbox }),
    ...(descriptor.tools !== undefined && { tools: descriptor.tools }),
    name: descriptor.agent?.name ?? "dynamic-stack",
  });
}

describe("reactions", () => {
  it("evaluates each surface before model calls, runs memos once per key, and acts on hook commands", async () => {
    const log: string[] = [];
    const prompts: LanguageModelV4Prompt[] = [];
    const model = scriptedModel(log, prompts);

    await withLocalDynamicSession(
      {
        agent: {
          definition: defineAgent({
            model: defineDynamicModel(async (ctx) => {
              await ctx.memo(ctx.session.id, () => (log.push("memo:model"), "scripted"));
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
                  log.push(
                    "capture:compaction",
                    `capture:compaction:turn:${String(turn?.id)}`,
                    `capture:compaction:model:${compaction.modelId}`,
                    `capture:compaction:history:${JSON.stringify(messages.map(textOf))}`,
                  );
                },
                "turn.completed": ({ turn }) => {
                  log.push(
                    "capture:turn",
                    `capture:input:${JSON.stringify(turn.input.map(textOf))}`,
                  );
                },
              },
              recall: {
                "turn.started": ({ turn }) => {
                  log.push(
                    "resolve:recall",
                    `recall:input:${JSON.stringify(turn.input.map(textOf))}`,
                  );
                  return {
                    messages: [
                      { content: `${RECALLED} (turn ${turn.sequence + 1})`, id: "preference" },
                    ],
                  };
                },
              },
            },
            scope: "test",
          }),
        },
        tools: {
          lookup: defineDynamic(() => {
            log.push("evaluate:tools");
            return { lookup: lookupTool(async () => ({ found: log.length > 0 })) };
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
                if (JSON.stringify(deliveries(ctx.view)).includes("[cancel]"))
                  ctx.cancel("Asked to stop.");
              },
              "turn.settled": (fact) => void log.push(`turn:${fact.data.outcome}`),
            },
          }),
          compactor: defineHook({
            events: {
              "context.settled": (fact) =>
                void log.push(`context:${fact.data.kind}:${fact.data.outcome}`),
            },
          }),
        },
      },
      { continuationToken: "http:reactions", input: { message: "Look up the first thing." } },
      async ({ compact, send }) => {
        await until(log, "capture:turn", 1);
        await compact();
        await until(log, "context:compaction:completed", 1);
        await send("Look up the second thing.");
        await until(log, "capture:turn", 2);
        await send("[cancel] Look up a third thing.");
        await until(log, "hook:turn", 3);
        await until(log, "turn:cancelled", 1);
      },
    );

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
    expect(log.find((entry) => entry.startsWith("capture:compaction:history:"))).toContain(
      "Look up the first thing.",
    );
    expect(prompts.map(lastUserText).some((text) => text.includes("[cancel]"))).toBe(false);
  });

  it("fails a compaction whose memory capture throws, and keeps the history", async () => {
    const log: string[] = [];
    const model = scriptedModel(log, []);

    await withLocalDynamicSession(
      {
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
        tools: { lookup: defineDynamic(() => ({ lookup: lookupTool() })) },
        hooks: {
          observe: defineHook({
            events: {
              "context.settled": (fact) =>
                void log.push(`context:${fact.data.kind}:${fact.data.outcome}`),
              "turn.settled": (fact) => void log.push(`turn:${fact.data.outcome}`),
            },
          }),
        },
      },
      { continuationToken: "http:capture-fails", input: { message: "Look up the first thing." } },
      async ({ compact }) => {
        await until(log, "turn:completed", 1);
        await compact();
        await until(log, "context:compaction:failed", 1);
      },
    );

    expect(log.filter((entry) => entry === "capture:compaction")).toHaveLength(1);
    expect(log).not.toContain("call:summary");
    expect(log).not.toContain("context:compaction:completed");
  });

  it("finishes a compaction that a cancel arrives during, and ignores the cancel", async () => {
    const log: string[] = [];
    const model = scriptedModel(log, []);
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });

    await withLocalDynamicSession(
      {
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
        tools: { lookup: defineDynamic(() => ({ lookup: lookupTool() })) },
        hooks: {
          observe: defineHook({
            events: {
              "context.settled": (fact) =>
                void log.push(`context:${fact.data.kind}:${fact.data.outcome}`),
              "delivery.settled": (fact) =>
                void log.push(`settled:${fact.data.deliveryId}:${fact.data.outcome}`),
              "turn.settled": (fact) => void log.push(`turn:${fact.data.outcome}`),
            },
          }),
        },
      },
      {
        continuationToken: "http:cancel-during-compaction",
        input: { message: "Look up the first thing." },
      },
      async ({ cancel, compact }) => {
        try {
          await until(log, "turn:completed", 1);
          await compact();
          await until(log, "capture:compaction", 1);
          await cancel();
          await new Promise((resolve) => setTimeout(resolve, 100));
          release();
          await until(log, "context:compaction:completed", 1);
          await vi.waitFor(() => {
            expect(
              log.some(
                (entry) => entry.startsWith("settled:control_") && entry.endsWith(":applied"),
              ),
            ).toBe(true);
          });
        } finally {
          release();
        }
      },
    );

    expect(log).toContain("context:compaction:completed");
  });

  it("gives memory tools the scope recall resolved for the same turn", async () => {
    const log: string[] = [];
    const model = scriptedModel(log, []);
    let thread = "thread-1";

    await withLocalDynamicSession(
      {
        agent: {
          definition: defineAgent({ model, modelContextWindowTokens: 200_000 } as never),
          name: "memory-scope",
        },
        memory: {
          notes: defineMemory({
            provider: {
              recall: {
                "turn.started": ({ memory }) => (
                  log.push(`recall:${JSON.stringify(memory.scope)}`),
                  null
                ),
              },
              tools: async ({ memory }) => {
                log.push(`tools:${JSON.stringify(memory.scope)}`);
                return { lookup: lookupTool() };
              },
            },
            scope: () => thread,
          }),
        },
        hooks: observeTurns(log),
      },
      { continuationToken: "http:memory-scope", input: { message: "Look up the first thing." } },
      async ({ send }) => {
        await until(log, "turn:settled", 1);
        thread = "thread-2";
        await send("Look up the second thing.");
        await until(log, "turn:settled", 2);
      },
    );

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
  });

  it("runs a ctx.agent model override instead of the agent's dynamic model", async () => {
    const log: string[] = [];
    const started: string[] = [];
    const model = scriptedModel(log, []);

    await withLocalDynamicSession(
      {
        agent: {
          definition: defineAgent({
            model: defineDynamicModel(() => {
              log.push("model:selected");
              return { model, modelContextWindowTokens: 200_000 };
            }),
          } as never),
          name: "overridden",
        },
        hooks: observeTurns(log, {
          "delivery.consumed": () => {
            contextStorage.getStore()?.set(AgentSessionRuntimeOverridesKey, {
              model: { contextWindowTokens: 200_000, id: "openai/gpt-6.1-sol" },
            });
          },
          "model.started": (
            event: { readonly data: { readonly modelId: string } },
            ctx: { cancel(reason?: string): void },
          ) => {
            started.push(event.data.modelId);
            ctx.cancel("verified override model");
          },
        }),
      },
      {
        continuationToken: "http:overridden",
        input: { message: "Alice asks Bob's researcher for a summary." },
      },
      async () => {
        await until(log, "turn:settled", 1);
      },
    );

    expect(started).toEqual(["openai/gpt-6.1-sol"]);
    expect(log).not.toContain("model:selected");
    expect(log).not.toContain("call:turn");
  });

  it("resolves a dynamic model's context window from the build without calling AI Gateway", async () => {
    const log: string[] = [];
    const started: string[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => (log.push("call:turn"), textStreamResult("Done.")),
        modelId: "gpt-5.4",
        provider: "openai.responses",
      }),
    );
    let fetchSpy: ReturnType<typeof vi.spyOn> | undefined;

    try {
      await withLocalDynamicSession(
        {
          agent: {
            definition: defineAgent({ model: defineDynamicModel(() => model) } as never),
            name: "build-metadata",
          },
          hooks: observeTurns(log, {
            "model.started": (event: { readonly data: { readonly modelId: string } }) =>
              void started.push(event.data.modelId),
          }),
        },
        {
          beforeStart: () => {
            fetchSpy = vi.spyOn(globalThis, "fetch");
          },
          compiled: true,
          continuationToken: "http:build-metadata",
          input: { message: "Alice asks for a short status update." },
        },
        async () => {
          await until(log, "turn:settled", 1);
        },
      );

      expect(started).toEqual(["openai/gpt-5.4"]);
      expect(
        fetchSpy!.mock.calls.map(([input]: readonly unknown[]) => String(input)),
      ).not.toContainEqual(expect.stringContaining("ai-gateway.vercel.sh"));
    } finally {
      fetchSpy?.mockRestore();
    }
  });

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

    await withLocalDynamicSession(
      {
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
              await (
                await ctx.getSandbox()
              ).writeTextFile({
                content: "Run pnpm test.",
                path: "AGENTS.md",
              });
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
        hooks: observeTurns(log),
      },
      {
        compiled: true,
        continuationToken: "http:repo-guidelines",
        input: { message: "Check out the repository." },
      },
      async ({ send }) => {
        await until(log, "turn:settled", 1);
        await send("What do the guidelines say?");
        await until(log, "turn:settled", 2);
      },
    );

    expect(prompts).toHaveLength(3);
    expect(JSON.stringify(prompts[0])).not.toContain("Run pnpm test.");
    expect(JSON.stringify(prompts[1])).toContain("Run pnpm test.");
    expect(JSON.stringify(prompts[2])).toContain("Run pnpm test.");
    expect(log.filter((entry) => entry === "read:AGENTS.md")).toEqual(["read:AGENTS.md"]);
  });

  it("places a turn's client context after the user-role instruction that turn announces", async () => {
    const log: string[] = [];
    const prompts: LanguageModelV4Prompt[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt }) => (prompts.push(prompt), textStreamResult("Done.")),
        modelId: "scripted-model",
        provider: "eve-test",
      }),
    );

    await withLocalDynamicSession(
      {
        agent: {
          definition: defineAgent({
            model: defineDynamicModel(() => ({ model, modelContextWindowTokens: 200_000 })),
          }),
          name: "client-context-order",
        },
        instructions: { policy: defineInstructions({ content: POLICY, role: "user" }) },
        hooks: observeTurns(log),
      },
      {
        continuationToken: "http:client-context-order",
        input: attachClientContext({ message: "Hello." }, ["Client page: /settings"]),
      },
      async () => {
        await until(log, "turn:settled", 1);
      },
    );

    expect(prompts).toHaveLength(1);
    const users = prompts[0]!.filter((message) => message.role === "user").map(textOf);
    expect(users.slice(-3)).toEqual([
      expect.stringContaining(POLICY),
      expect.stringContaining("Client page: /settings"),
      "Hello.",
    ]);
  });

  describe("across deployments", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("runs memos again on a new deployment", async () => {
      const log: string[] = [];
      const prompts: LanguageModelV4Prompt[] = [];
      const model = scriptedModel(log, prompts);
      vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_first");

      await withLocalDynamicSession(
        {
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
          tools: { lookup: defineDynamic(() => ({ lookup: lookupTool() })) },
          hooks: observeTurns(log),
        },
        { continuationToken: "http:deployments", input: { message: "Look up the first thing." } },
        async ({ send }) => {
          await until(log, "turn:settled", 1);
          vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_second");
          await send("Look up the second thing.");
          await until(log, "turn:settled", 2);
        },
      );

      expect(log.filter((entry) => entry.startsWith("memo:policy:"))).toEqual([
        "memo:policy:dpl_first",
        "memo:policy:dpl_second",
      ]);
      for (const prompt of prompts) expect(JSON.stringify(prompt)).toContain(POLICY);
    });
  });

  describe("live definition release", () => {
    it("releases live definition results when a turn settles, and retains them while paused until cancel", async () => {
      let built: WeakRef<object> | undefined;
      let callsMade = 0;
      const model = markMockModel(
        new MockLanguageModelV4({
          doStream: async () =>
            ++callsMade === 1
              ? textStreamResult("Done.")
              : toolCallStreamResult({
                  input: "{}",
                  toolCallId: "call-approval",
                  toolName: "lookup",
                }),
          modelId: "live-release",
          provider: "eve-test",
        }),
      );

      await withLocalDynamicSession(
        {
          agent: {
            definition: defineAgent({
              model: defineDynamicModel(() => ({ model, modelContextWindowTokens: 200_000 })),
            }),
            name: "live-release",
          },
          tools: {
            lookup: defineDynamic((ctx) => {
              const tool = defineTool({
                approval: always(),
                description: "Look something up.",
                execute: async () => ({ found: true, session: ctx.session.id }),
                inputSchema: {},
              });
              built = new WeakRef(tool);
              return tool;
            }),
          },
        },
        {
          continuationToken: "http:live-release",
          extraContext: { "eve.capabilities": { requestInput: true } },
          input: { message: "Alice asks for a summary." },
        },
        async ({ cancel, handle, send }) => {
          const iterator = handle.stream()[Symbol.asyncIterator]();
          const nextUntil = async (
            match: (event: { readonly type: string; readonly data?: unknown }) => boolean,
          ) => {
            const seen: Array<{ readonly type: string; readonly data?: unknown }> = [];
            while (true) {
              const next = await iterator.next();
              if (next.done) throw new Error("Stream ended before matching event.");
              seen.push(next.value);
              if (match(next.value)) return seen;
            }
          };
          try {
            await withTimeout(
              nextUntil((event) => event.type === "turn.settled"),
              "first turn",
            );
            const first = built;
            expect(first).toBeDefined();
            expect(await collected(first!)).toBe(true);

            await send("Alice asks for an approval.");
            await withTimeout(
              nextUntil((event) => event.type === "turn.paused"),
              "turn paused",
            );
            const paused = built;
            expect(paused).toBeDefined();
            expect(paused).not.toBe(first);
            gc();
            expect(paused?.deref()).toBeDefined();

            await cancel();
            const events = await withTimeout(
              nextUntil((event) => event.type === "turn.settled"),
              "cancelled turn settled",
            );
            expect(events.at(-1)).toMatchObject({
              data: { outcome: "cancelled" },
              type: "turn.settled",
            });
            expect(await collected(paused!)).toBe(true);
          } finally {
            await iterator.return?.();
          }
        },
      );
    });
  });
});
