import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { wrapLanguageModel } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { z } from "#compiled/zod/index.js";

const STORAGE_GLOBAL_KEY = Symbol.for("eve.context-storage");

const USAGE = {
  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 10, total: 10 },
  outputTokens: { reasoning: 0, text: 5, total: 5 },
};

function textChunks(id: string, parts: readonly string[]): LanguageModelV3StreamPart[] {
  return [
    { id, type: "text-start" },
    ...parts.map((delta) => ({ delta, id, type: "text-delta" as const })),
    { id, type: "text-end" },
    { finishReason: { raw: "stop", unified: "stop" }, type: "finish", usage: USAGE },
  ];
}

function streamFromChunks(chunks: readonly LanguageModelV3StreamPart[]) {
  return new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

describe("browser fallback async-context isolation (!hasNativeAsyncContext)", () => {
  let restoreAsyncContext!: () => void;

  let containerMod!: typeof import("#context/container.js");
  let sessionMod!: typeof import("#embed/core-session.js");
  let agentMod!: typeof import("#embed/core-agent.js");
  let stateMod!: typeof import("#definitions/authoring/state.js");
  let harnessMod!: typeof import("#shared/harness-definition.js");
  let defSessionMod!: typeof import("#testing/definition-session.js");
  let toolMod!: typeof import("#tools/definition.js");
  let instructionsMod!: typeof import("#definitions/authoring/instructions.js");

  beforeAll(async () => {
    const globalRecord = globalThis as Record<PropertyKey, unknown>;
    const prevStorage = globalRecord[STORAGE_GLOBAL_KEY];
    const prevAls = Object.getOwnPropertyDescriptor(globalThis, "AsyncLocalStorage");
    const prevAsyncContext = Object.getOwnPropertyDescriptor(globalThis, "AsyncContext");
    const originalGetBuiltinModule = process.getBuiltinModule;

    delete globalRecord[STORAGE_GLOBAL_KEY];
    delete globalRecord.AsyncLocalStorage;
    delete globalRecord.AsyncContext;
    process.getBuiltinModule = ((id: string) =>
      id === "node:async_hooks"
        ? undefined
        : originalGetBuiltinModule?.call(process, id)) as typeof process.getBuiltinModule;
    vi.resetModules();

    restoreAsyncContext = () => {
      process.getBuiltinModule = originalGetBuiltinModule;
      if (prevAls === undefined) delete globalRecord.AsyncLocalStorage;
      else Object.defineProperty(globalThis, "AsyncLocalStorage", prevAls);
      if (prevAsyncContext === undefined) delete globalRecord.AsyncContext;
      else Object.defineProperty(globalThis, "AsyncContext", prevAsyncContext);
      if (prevStorage === undefined) delete globalRecord[STORAGE_GLOBAL_KEY];
      else globalRecord[STORAGE_GLOBAL_KEY] = prevStorage;
      vi.resetModules();
    };

    [
      containerMod,
      sessionMod,
      agentMod,
      stateMod,
      harnessMod,
      defSessionMod,
      toolMod,
      instructionsMod,
    ] = await Promise.all([
      import("#context/container.js"),
      import("#embed/core-session.js"),
      import("#embed/core-agent.js"),
      import("#definitions/authoring/state.js"),
      import("#shared/harness-definition.js"),
      import("#testing/definition-session.js"),
      import("#tools/definition.js"),
      import("#definitions/authoring/instructions.js"),
    ]);
    expect(containerMod.hasNativeAsyncContext).toBe(false);
  });

  afterAll(() => {
    restoreAsyncContext();
  });

  it("isolates custom doStream and ReadableStream.pull after await across concurrent sessions", async () => {
    const owner = stateMod.defineState("browser.isolation.producer", () => "unset");
    const observed: Record<string, string[]> = { A: [], B: [] };

    const makeSession = (label: "A" | "B") => {
      const model = new MockLanguageModelV3({
        doStream: async () => {
          observed[label]!.push(`before:${owner.get()}`);
          await tick();
          observed[label]!.push(`after:${owner.get()}`);
          let index = 0;
          const chunks = textChunks(`t-${label}`, [`hello-${label}`]);
          return {
            stream: new ReadableStream<LanguageModelV3StreamPart>({
              async pull(controller) {
                if (index === 1) {
                  await tick();
                  observed[label]!.push(`pull:${owner.get()}`);
                }
                const next = chunks[index++];
                if (next === undefined) controller.close();
                else controller.enqueue(next);
              },
            }),
          };
        },
      });
      return sessionMod.createCoreSession({
        agent: {
          harness: harnessMod.defineHarness({
            call: async (_ctx, below) => {
              owner.update(() => label);
              return below();
            },
          }),
          model,
        },
        sessionId: `iso-producer-${label}`,
        storage: sessionMod.memory(),
      });
    };

    const sessionA = makeSession("A");
    const sessionB = makeSession("B");
    try {
      const [resA, resB] = await Promise.all([sessionA.send("go A"), sessionB.send("go B")]);
      expect(resA.status).toBe("idle");
      expect(resB.status).toBe("idle");
      expect(observed.A).toEqual(["before:A", "after:A", "pull:A"]);
      expect(observed.B).toEqual(["before:B", "after:B", "pull:B"]);
    } finally {
      sessionA.close();
      sessionB.close();
    }
  });

  it("isolates wrapLanguageModel middleware and harness work scheduled in parallel with below()", async () => {
    const owner = stateMod.defineState("browser.isolation.middleware-harness", () => "unset");
    const observed: Record<string, string[]> = { A: [], B: [] };

    const makeSession = (label: "A" | "B") => {
      const baseModel = new MockLanguageModelV3({
        doStream: async () => {
          await tick();
          return { stream: streamFromChunks(textChunks(`mw-${label}`, [`ok-${label}`])) };
        },
      });
      const wrappedModel = wrapLanguageModel({
        middleware: {
          specificationVersion: "v3",
          transformParams: async ({ params }) => {
            await tick();
            observed[label]!.push(`mw-params:${owner.get()}`);
            return params;
          },
          wrapStream: async ({ doStream }) => {
            observed[label]!.push(`mw-before:${owner.get()}`);
            const out = await doStream();
            await tick();
            observed[label]!.push(`mw-after:${owner.get()}`);
            return out;
          },
        },
        model: baseModel,
      });
      return sessionMod.createCoreSession({
        agent: {
          harness: harnessMod.defineHarness({
            call: async (_ctx, below) => {
              owner.update(() => label);
              const [result, parallelSeen] = await Promise.all([
                below(),
                (async () => {
                  await tick();
                  const first = owner.get();
                  await tick();
                  return `${first}->${owner.get()}`;
                })(),
              ]);
              observed[label]!.push(`parallel:${parallelSeen}`);
              return result;
            },
          }),
          model: wrappedModel,
        },
        sessionId: `iso-mw-${label}`,
        storage: sessionMod.memory(),
      });
    };

    const sessionA = makeSession("A");
    const sessionB = makeSession("B");
    try {
      const [resA, resB] = await Promise.all([sessionA.send("go A"), sessionB.send("go B")]);
      expect(resA.status).toBe("idle");
      expect(resB.status).toBe("idle");
      expect(observed.A).toEqual(["mw-params:A", "mw-before:A", "mw-after:A", "parallel:A->A"]);
      expect(observed.B).toEqual(["mw-params:B", "mw-before:B", "mw-after:B", "parallel:B->B"]);
    } finally {
      sessionA.close();
      sessionB.close();
    }
  });

  it("isolates tool defineState reads/updates across await in concurrent sessions", async () => {
    const counter = stateMod.defineState("browser.isolation.tool-counter", () => ({
      owner: "unset",
      ticks: 0,
    }));
    const observed: Record<string, string[]> = { A: [], B: [] };

    const makeSession = (label: "A" | "B") => {
      let step = 0;
      const model = new MockLanguageModelV3({
        doStream: async () => {
          step += 1;
          if (step === 1) {
            return {
              stream: streamFromChunks([
                {
                  input: JSON.stringify({ label }),
                  toolCallId: `call-${label}`,
                  toolName: "bump",
                  type: "tool-call",
                },
                {
                  finishReason: { raw: "tool-calls", unified: "tool-calls" },
                  type: "finish",
                  usage: USAGE,
                },
              ]),
            };
          }
          return { stream: streamFromChunks(textChunks(`done-${label}`, [`done-${label}`])) };
        },
      });
      return sessionMod.createCoreSession({
        agent: {
          model,
          tools: {
            bump: agentMod.defineTool({
              description: "Bump per-session counter across an await.",
              execute: async ({ label: expected }) => {
                counter.update((s) => ({ owner: expected, ticks: s.ticks + 1 }));
                await tick();
                const mid = counter.get();
                observed[label]!.push(`mid:${mid.owner}:${mid.ticks}`);
                counter.update((s) => ({ ...s, ticks: s.ticks + 1 }));
                await tick();
                const end = counter.get();
                observed[label]!.push(`end:${end.owner}:${end.ticks}`);
                return end;
              },
              inputSchema: z.object({ label: z.string() }),
            }),
          },
        },
        sessionId: `iso-tool-${label}`,
        storage: sessionMod.memory(),
      });
    };

    const sessionA = makeSession("A");
    const sessionB = makeSession("B");
    try {
      const [resA, resB] = await Promise.all([sessionA.send("go A"), sessionB.send("go B")]);
      expect(resA.status).toBe("idle");
      expect(resB.status).toBe("idle");
      expect(observed.A).toEqual(["mid:A:1", "end:A:2"]);
      expect(observed.B).toEqual(["mid:B:1", "end:B:2"]);
    } finally {
      sessionA.close();
      sessionB.close();
    }
  });

  it("preserves parent context and harness state below background subagent continuations", async () => {
    const role = stateMod.defineState("browser.isolation.subagent-role", () => "unset");
    const parentNextSeen: string[] = [];
    const parentRequestSeen: string[] = [];
    const childSeen: string[] = [];

    const childModel = new MockLanguageModelV3({
      doStream: async () => {
        role.update(() => "child");
        await tick();
        childSeen.push(role.get());
        return { stream: streamFromChunks(textChunks("child-1", ["child-result"])) };
      },
    });

    let parentStep = 0;
    const parentModel = new MockLanguageModelV3({
      doStream: async () => {
        parentStep += 1;
        if (parentStep === 1) {
          return {
            stream: streamFromChunks([
              {
                input: JSON.stringify({
                  background: true,
                  prompt: "do background work",
                  target: "worker",
                }),
                toolCallId: "sub-1",
                toolName: "agent",
                type: "tool-call",
              },
              {
                finishReason: { raw: "tool-calls", unified: "tool-calls" },
                type: "finish",
                usage: USAGE,
              },
            ]),
          };
        }
        if (parentStep === 2) {
          return {
            stream: streamFromChunks([
              {
                input: JSON.stringify({ taskId: "sub-1" }),
                toolCallId: "wait-1",
                toolName: "task_wait",
                type: "tool-call",
              },
              {
                finishReason: { raw: "tool-calls", unified: "tool-calls" },
                type: "finish",
                usage: USAGE,
              },
            ]),
          };
        }
        return { stream: streamFromChunks(textChunks("parent-final", ["parent-done"])) };
      },
    });

    const parent = sessionMod.createCoreSession({
      agent: {
        harness: harnessMod.defineHarness({
          next: async (_ctx, below) => {
            parentNextSeen.push(role.get());
            return below();
          },
          call: async (_ctx, below) => {
            const current = role.get();
            parentRequestSeen.push(current);
            if (current === "unset") role.update(() => "parent");
            return below();
          },
        }),
        model: parentModel,
        subagents: {
          worker: {
            description: "Background worker",
            model: childModel,
          },
        },
      },
      sessionId: "iso-parent",
      storage: sessionMod.memory(),
    });

    try {
      const result = await parent.send("run background worker");
      expect(result.status).toBe("idle");
      expect(childSeen).toEqual(["child"]);
      expect(parentRequestSeen).toEqual(["unset", "parent", "parent"]);
      expect(parentNextSeen).toEqual(["unset", "parent"]);
    } finally {
      parent.close();
    }
  });

  it("evaluates multiple dynamic definitions using async ctx.memo without scope conflicts", async () => {
    const { ctx } = defSessionMod.definitionSession({
      instructions: [
        {
          evaluate: async (dynCtx) => {
            const note = await dynCtx.memo("inst-1", async () => {
              await tick();
              return "note-1";
            });
            return instructionsMod.defineInstructions({ content: note });
          },
          slug: "first_inst",
        },
        {
          evaluate: async (dynCtx) => {
            const note = await dynCtx.memo("inst-2", async () => {
              await tick();
              return "note-2";
            });
            return instructionsMod.defineInstructions({ content: note });
          },
          slug: "second_inst",
        },
      ],
      tools: [
        {
          evaluate: async (dynCtx) => {
            const desc = await dynCtx.memo("tool-1", async () => {
              await tick();
              return "first tool";
            });
            return toolMod.defineTool({
              description: desc,
              execute: async () => "1",
              inputSchema: z.object({}),
            });
          },
          slug: "first",
        },
        {
          evaluate: async (dynCtx) => {
            const desc = await dynCtx.memo("tool-2", async () => {
              await tick();
              return "second tool";
            });
            return toolMod.defineTool({
              description: desc,
              execute: async () => "2",
              inputSchema: z.object({}),
            });
          },
          slug: "second",
        },
      ],
    });

    await defSessionMod.beforeModelCall(ctx);
    expect((await defSessionMod.dynamicTools(ctx)).map((t) => t.name)).toEqual(["first", "second"]);
  });
});
