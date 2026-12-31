import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { SessionAuthContext } from "#channel/types.js";

vi.mock("#ai/decide-core.js", () => ({
  decideFor: vi.fn(async () => ({
    answers: { route: { choice: "specialist", type: "choice" } },
  })),
}));
import { createChannelAddress } from "#channel/channel-address.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { ensureEveCoreHostRegistered } from "#hosts/register-eve-host.js";
import {
  sessionAgentFromConfig,
  toServerCoreAgentInput,
} from "#hosts/runtime/lower-agent-config.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { emptySessionView, foldReceivedEvent } from "#protocol/session-projection/fold.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { agent } from "#public/tools/agent.js";
import { agentRouter } from "#public/tools/agent-router.js";
import { defineDynamic } from "#public/tools/index.js";
import { resetTestRealm } from "#testing/reset-test-realm.js";
import { createScriptedModel } from "#testing/scripted-model.js";

ensureEveCoreHostRegistered();

type HostKind = "fenced" | "workflow";
type ConformanceAgentDef = Parameters<typeof sessionAgentFromConfig>[0];

interface ConformanceHandle {
  send(
    message: string,
    options?: {
      readonly auth?: SessionAuthContext | null;
      readonly principalPolicy?: "match" | "retain";
    },
  ): Promise<string>;
  view(): Promise<SessionView>;
  end(): Promise<void>;
}

const ALICE: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "user",
};

const BOB: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "bob",
  principalType: "user",
};

const openHandles: ConformanceHandle[] = [];

const waitTaskCall = (id: string) => ({
  toolCall: { id, input: { timeoutSeconds: 15 }, name: "eve__task_wait" },
});

const createPauseChildTool = (onStart?: () => void) =>
  defineResumableTool({
    description: "Pause the child turn on a timer.",
    inputSchema: z.object({}),
    onSteer: "cancel",
    resume: () => ({ done: "timer-expired" }),
    start: (_input, ctx) => {
      onStart?.();
      return { state: "paused", wait: { wakeAt: ctx.now() + 60_000 } };
    },
  });

function promptText(prompt: readonly { readonly content: unknown }[]): string {
  return prompt
    .flatMap((m) =>
      typeof m.content === "string"
        ? [m.content]
        : Array.isArray(m.content)
          ? m.content.flatMap((part) => {
              if (typeof part !== "object" || part === null) return [];
              const rec = part as Record<string, unknown>;
              if (rec.type === "text" && typeof rec.text === "string") return [rec.text];
              if (rec.type === "tool-result") return [JSON.stringify(rec.output)];
              return [];
            })
          : [],
    )
    .join("\n");
}

function extractTaskResult(text: string): string | undefined {
  const matches = [...text.matchAll(/<task_result [^>]*>([\s\S]*?)<\/task_result>/gu)];
  return matches.at(-1)?.[1];
}

function extractStartedTaskId(text: string): string | undefined {
  return [...text.matchAll(/Started task ([A-Za-z0-9_-]+)\./gu)].at(-1)?.[1];
}

async function openConformanceSession(
  host: HostKind,
  def: ConformanceAgentDef,
  options?: {
    readonly auth?: SessionAuthContext;
    readonly modelMetadata?: Parameters<typeof sessionAgentFromConfig>[1] extends infer T
      ? T extends { readonly modelMetadata?: infer M }
        ? M
        : never
      : never;
  },
): Promise<ConformanceHandle> {
  const normalizedDef = {
    defaultTools: false,
    modelContextWindowTokens: 128_000,
    ...def,
  } as ConformanceAgentDef;
  let handle: ConformanceHandle;
  if (host === "fenced") {
    const coreInput = toServerCoreAgentInput(
      normalizedDef,
      normalizedDef.name ?? "conformance",
      { bindNode: () => ({}) } as never,
      undefined,
      options?.modelMetadata !== undefined ? { modelMetadata: options.modelMetadata } : undefined,
    );
    const session = createCoreSession({
      agent: coreInput,
      sessionId: `fenced-${crypto.randomUUID()}`,
      storage: memory(),
    });
    handle = {
      async send(message, sendOpts) {
        const auth = sendOpts && "auth" in sendOpts ? sendOpts.auth : options?.auth;
        const result = await session.send(message, {
          ...(auth !== undefined && { auth }),
          ...(sendOpts?.principalPolicy !== undefined && {
            principalPolicy: sendOpts.principalPolicy,
          }),
        });
        return String(result.settledTurn?.output ?? "");
      },
      async view() {
        const view = emptySessionView();
        for await (const event of session.stream({ follow: false })) foldReceivedEvent(view, event);
        return view;
      },
      async end() {
        await session.end();
      },
    };
  } else {
    const sessionAgent = sessionAgentFromConfig(
      {
        ...normalizedDef,
        name: normalizedDef.name ?? "conformance",
      },
      options?.modelMetadata !== undefined ? { modelMetadata: options.modelMetadata } : undefined,
    );
    const runtime = createLocalRuntime({ agent: sessionAgent });
    const defaultAuth = options?.auth ?? null;
    const address = createChannelAddress({
      adapter: { kind: "http" },
      channelName: "conformance",
      continuationToken: `conformance-${crypto.randomUUID()}`,
      runtime,
    });
    const { session } = await address.create({ auth: defaultAuth });
    handle = {
      async send(message, sendOpts) {
        const turn = await session.send(message, {
          auth: sendOpts && "auth" in sendOpts ? (sendOpts.auth ?? null) : defaultAuth,
          ...(sendOpts?.principalPolicy !== undefined && {
            turnPolicy: { mode: "steer", principal: sendOpts.principalPolicy },
          }),
        });
        const done = await turn.result();
        return String(done.reply ?? "");
      },
      async view() {
        const view = emptySessionView();
        for await (const event of session.stream({ follow: false })) foldReceivedEvent(view, event);
        return view;
      },
      async end() {
        try {
          const ended = await session.end({ auth: defaultAuth });
          await ended.result().catch(() => {});
        } finally {
          await runtime.dispose();
        }
      },
    };
  }
  openHandles.push(handle);
  return handle;
}

afterEach(async () => {
  while (openHandles.length > 0) {
    await openHandles
      .pop()!
      .end()
      .catch(() => {});
  }
  resetTestRealm();
});

describe.each<HostKind>(["fenced", "workflow"])(
  "ChildSessionsPort conformance (%s host)",
  (host) => {
    it("delegates via agent(), hides root-only agent inside child, and supports multi-turn idle follow-up", async () => {
      const childToolLists: string[][] = [];
      let childMemory = "";
      const model = createScriptedModel(
        (options) => {
          const text = promptText(options.prompt);
          const tools = (options.tools ?? []).map((t) => t.name);
          if (!tools.includes("agent")) {
            childToolLists.push(tools);
            if (text.includes("RECALL_FACT")) return `RECALLED:${childMemory}`;
            if (text.includes("REMEMBER:")) {
              childMemory = text.split("REMEMBER:")[1]!.split("\n")[0]!.trim();
              return `STORED:${childMemory}`;
            }
            return "child-fallback";
          }
          if (text.includes("FOLLOWUP_RECALL")) {
            const taskId = extractStartedTaskId(text);
            const taskResults = [
              ...text.matchAll(/<task_result [^>]*>([\s\S]*?)<\/task_result>/gu),
            ];
            if (taskResults.length >= 2) return `TURN2:${taskResults.at(-1)![1]}`;
            if (
              text.includes("Started task") &&
              text.indexOf("FOLLOWUP_RECALL") < text.lastIndexOf("Started task")
            ) {
              return waitTaskCall("wait-2");
            }
            return {
              toolCall: {
                id: "agent-t2",
                input: { message: "RECALL_FACT", taskId },
                name: "agent",
              },
            };
          }
          if (text.includes("START_REMEMBER")) {
            const taskResult = extractTaskResult(text);
            if (taskResult !== undefined) return `TURN1:${taskResult}`;
            if (text.includes("Started task")) return waitTaskCall("wait-1");
            return {
              toolCall: {
                id: "agent-t1",
                input: { message: "REMEMBER:QUARTZ-77" },
                name: "agent",
              },
            };
          }
          return "root-fallback";
        },
        { chunkDelayInMs: null },
      );

      const handle = await openConformanceSession(host, {
        model: model.model,
        tools: { agent: agent() },
      });
      expect(await handle.send("START_REMEMBER")).toBe("TURN1:STORED:QUARTZ-77");
      expect(await handle.send("FOLLOWUP_RECALL")).toBe("TURN2:RECALLED:QUARTZ-77");
      expect(childToolLists.length).toBeGreaterThanOrEqual(2);
      for (const list of childToolLists) expect(list).not.toContain("agent");
    });

    it("ends failed child tasks in the task table and rejects follow-ups to failed taskIds", async () => {
      const model = createScriptedModel(
        (options) => {
          const text = promptText(options.prompt);
          if (!(options.tools ?? []).some((t) => t.name === "agent")) {
            throw new Error("child exploded");
          }
          if (text.includes("RETRY_CLOSED")) {
            if (text.includes("UNKNOWN_TASK") || text.includes("without taskId")) {
              return "CLOSED_REJECTED";
            }
            return {
              toolCall: {
                id: "retry-call",
                input: { message: "try again", taskId: extractStartedTaskId(text) ?? "missing" },
                name: "agent",
              },
            };
          }
          const taskResult = extractTaskResult(text);
          if (taskResult !== undefined) return `FAIL_SEEN:${taskResult}`;
          if (text.includes("Started task")) return waitTaskCall("wait-fail");
          return { toolCall: { id: "fail-task", input: { message: "boom" }, name: "agent" } };
        },
        { chunkDelayInMs: null },
      );

      const handle = await openConformanceSession(host, {
        model: model.model,
        tools: { agent: agent() },
      });
      const r1 = await handle.send("TRIGGER_FAIL");
      expect(r1).toContain("FAIL_SEEN:");
      expect(r1).toContain("call agent without taskId");
      const view = await handle.view();
      const [taskId] = Object.keys(view.tasks);
      expect(taskId).toBeDefined();
      expect(view.tasks[taskId!]?.status).toBe("ended");
      expect(await handle.send("RETRY_CLOSED")).toBe("CLOSED_REJECTED");
    });

    it("supports dynamic agent({ models }) with live SDK LanguageModel + ctx.memo and enforces locked model on follow-up", async () => {
      const fastModel = createScriptedModel(["FAST_SDK_OK"], { chunkDelayInMs: null });
      const otherModel = createScriptedModel(["OTHER_OK"], { chunkDelayInMs: null });
      let parentMemoCalls = 0;
      let childMemoCalls = 0;
      let rootCalls = 0;
      const rootModel = createScriptedModel(
        (options) => {
          rootCalls += 1;
          const text = promptText(options.prompt);
          if (rootCalls > 8) throw new Error(`unexpected root loop: ${text}`);
          if (text.includes("SWITCH_MODEL")) {
            if (text.includes("keeps the model it started with")) return "LOCKED_MODEL_ENFORCED";
            return {
              toolCall: {
                id: "dyn-m2",
                input: { message: "switch", model: "other", taskId: extractStartedTaskId(text) },
                name: "agent",
              },
            };
          }
          const taskResult = extractTaskResult(text);
          if (taskResult !== undefined) return `MODEL_RES:${taskResult}`;
          if (text.includes("Started task")) return waitTaskCall("wait-m");
          return {
            toolCall: {
              id: "dyn-m1",
              input: { message: "do fast work", model: "fast" },
              name: "agent",
            },
          };
        },
        { chunkDelayInMs: null },
      );

      const handle = await openConformanceSession(host, {
        model: rootModel.model,
        tools: {
          agent: defineDynamic(async (ctx) => {
            const tier = await ctx.memo("tier", () => {
              if (!ctx.session.id.includes("::sub::") && ctx.session.parent === undefined) {
                parentMemoCalls += 1;
              } else {
                childMemoCalls += 1;
              }
              return "fast";
            });
            return agent({
              models: {
                [tier]: {
                  description: "Fast SDK model",
                  model: fastModel.model,
                  modelContextWindowTokens: 128_000,
                },
                other: {
                  description: "Other SDK model",
                  model: otherModel.model,
                  modelContextWindowTokens: 128_000,
                },
              },
            });
          }),
        },
      });
      expect(await handle.send("RUN_DYNAMIC_MODEL")).toBe("MODEL_RES:FAST_SDK_OK");
      expect(fastModel.calls).toHaveLength(1);
      expect(parentMemoCalls).toBe(1);
      expect(childMemoCalls).toBe(1);
      expect(await handle.send("SWITCH_MODEL")).toBe("LOCKED_MODEL_ENFORCED");
      const view = await handle.view();
      const [taskId] = Object.keys(view.tasks);
      expect(view.tasks[taskId!]?.status).toBe("ended");
    });

    it("executes agent({ models: resolverFn }) callbacks and preserves reasoning-only overrides", async () => {
      const resolvedChild = createScriptedModel(["RESOLVER_CHILD_OK"], {
        chunkDelayInMs: null,
        modelId: "resolved-child",
        provider: "eve-test",
      });
      markMockModel(resolvedChild.model);
      const seenSelections: { readonly model: string; readonly reasoning: string }[] = [];
      let childReasoning: unknown;
      let rootCalls = 0;
      const rootModel = createScriptedModel(
        (options) => {
          const text = promptText(options.prompt);
          if (!(options.tools ?? []).some((t) => t.name === "agent")) {
            childReasoning = (options as { readonly reasoning?: unknown }).reasoning;
            return "REASONING_CHILD_OK";
          }
          rootCalls += 1;
          if (rootCalls > 10) throw new Error(`unexpected resolver loop: ${text}`);
          if (text.includes("RUN_REASONING_ONLY")) {
            const taskResults = [
              ...text.matchAll(/<task_result [^>]*>([\s\S]*?)<\/task_result>/gu),
            ];
            if (taskResults.length >= 2) return `REASON:${taskResults.at(-1)![1]}`;
            if (text.lastIndexOf("Started task") > text.indexOf("RUN_REASONING_ONLY")) {
              return waitTaskCall("wait-reason");
            }
            return {
              toolCall: {
                id: "reason-1",
                input: { message: "think hard", reasoning: "high" },
                name: "agent",
              },
            };
          }
          const taskResult = extractTaskResult(text);
          if (taskResult !== undefined) return `RESOLVED:${taskResult}`;
          if (text.includes("Started task")) return waitTaskCall("wait-res");
          return {
            toolCall: {
              id: "res-1",
              input: {
                message: "use resolver",
                model: "openai/gpt-5.4",
                reasoning: "medium",
              },
              name: "agent",
            },
          };
        },
        { chunkDelayInMs: null, modelId: "gpt-5.4", provider: "openai" },
      );

      const handle = await openConformanceSession(
        host,
        {
          model: rootModel.model,
          reasoning: "low",
          tools: {
            agent: agent({
              models: (selection) => {
                seenSelections.push({ model: selection.model, reasoning: selection.reasoning });
                return { model: resolvedChild.model, modelContextWindowTokens: 128_000 };
              },
            }),
          },
        },
        {
          modelMetadata: async () => ({
            fetchedAt: null,
            kind: "eve-model-metadata",
            models: [
              {
                providers: [
                  {
                    contextWindowTokens: 200_000,
                    provider: "openai",
                    providerModelId: "gpt-5.4",
                  },
                ],
                slug: "openai/gpt-5.4",
                tags: ["tool-use", "reasoning"],
              },
            ],
            providerAliases: {},
            version: 1,
          }),
        },
      );
      expect(await handle.send("RUN_RESOLVER")).toBe("RESOLVED:RESOLVER_CHILD_OK");
      expect(seenSelections).toEqual([{ model: "openai/gpt-5.4", reasoning: "medium" }]);
      expect(resolvedChild.calls).toHaveLength(1);
      expect(await handle.send("RUN_REASONING_ONLY")).toBe("REASON:REASONING_CHILD_OK");
      expect(childReasoning).toBe("high");
    });

    it("keeps a running agent({ models }) task alive and returns a truthful error on model mismatch while working", async () => {
      const fastModel = createScriptedModel(
        (options) =>
          promptText(options.prompt).includes("STEER_SAME_MODEL")
            ? "WORKING_MODEL_PRESERVED"
            : { toolCall: { id: "pause-fast", input: {}, name: "pause_child" } },
        { chunkDelayInMs: null },
      );
      const otherModel = createScriptedModel(["OTHER_UNUSED"], { chunkDelayInMs: null });
      let sawTruthfulError = false;
      let sawFalseEnded = false;
      let rootCalls = 0;
      const rootModel = createScriptedModel(
        (options) => {
          rootCalls += 1;
          const text = promptText(options.prompt);
          if (rootCalls > 10) throw new Error(`unexpected working mismatch loop: ${text}`);
          const taskResult = extractTaskResult(text);
          if (taskResult !== undefined) return `RESULT:${taskResult}`;
          if (text.includes("Sent steering message")) return waitTaskCall("wait-w");
          if (
            text.includes("Wait for the task to finish or start a new task to use another model.")
          ) {
            sawTruthfulError = true;
            if (text.includes("This task has ended")) sawFalseEnded = true;
            return {
              toolCall: {
                id: "steer-ok",
                input: { message: "STEER_SAME_MODEL", taskId: extractStartedTaskId(text) },
                name: "agent",
              },
            };
          }
          if (text.includes("Started task")) {
            return {
              toolCall: {
                id: "mismatch-while-working",
                input: {
                  message: "switch now",
                  model: "other",
                  taskId: extractStartedTaskId(text),
                },
                name: "agent",
              },
            };
          }
          return {
            toolCall: {
              id: "work-m1",
              input: { message: "start paused work", model: "fast" },
              name: "agent",
            },
          };
        },
        { chunkDelayInMs: null },
      );

      const handle = await openConformanceSession(host, {
        model: rootModel.model,
        tools: {
          agent: agent({
            models: {
              fast: {
                description: "Fast SDK model",
                model: fastModel.model,
                modelContextWindowTokens: 128_000,
              },
              other: {
                description: "Other SDK model",
                model: otherModel.model,
                modelContextWindowTokens: 128_000,
              },
            },
          }),
          pause_child: createPauseChildTool(),
        },
      });
      expect(await handle.send("RUN_WORKING_MISMATCH")).toBe("RESULT:WORKING_MODEL_PRESERVED");
      expect(sawTruthfulError).toBe(true);
      expect(sawFalseEnded).toBe(false);
      expect(otherModel.calls).toHaveLength(0);
    });

    it("routes via agentRouter() and rejects foreign child taskIds passed to agent()", async () => {
      const specialistModel = createScriptedModel(["SPECIALIST_HANDLED"], { chunkDelayInMs: null });
      const routerModel = createScriptedModel(
        (options) => {
          const text = promptText(options.prompt);
          const taskResult = extractTaskResult(text);
          if (taskResult !== undefined) return `ROUTED:${taskResult}`;
          if (text.includes("Started task")) return waitTaskCall("wait-r");
          return {
            toolCall: { id: "route-1", input: { message: "Analyze metrics" }, name: "router" },
          };
        },
        { chunkDelayInMs: null },
      );

      const routerHandle = await openConformanceSession(host, {
        model: routerModel.model,
        subagents: {
          specialist: {
            defaultTools: false,
            description: "Analyze operational metrics and logs.",
            model: specialistModel.model,
            modelContextWindowTokens: 128_000,
          },
        },
        tools: { router: agentRouter() },
      });
      expect(await routerHandle.send("Route this.")).toBe("ROUTED:SPECIALIST_HANDLED");
      expect(specialistModel.calls).toHaveLength(1);

      const foreignTool = defineResumableTool({
        description: "Open a specialist child session owned by another tool.",
        inputSchema: z.object({}),
        resume: () => ({ done: "unused" }),
        start: async (_input, ctx) => {
          await ctx.sessions!.open("foreign-child", {
            agent: "specialist",
            onSettle: "deliver",
            relayApprovals: "human",
            resumable: true,
            toolName: "open_foreign",
          });
          return { done: "opened:foreign-child" };
        },
      });
      const guardModel = createScriptedModel(
        (options) => {
          const text = promptText(options.prompt);
          if (text.includes("UNKNOWN_TASK") || text.includes("without taskId")) {
            return "FOREIGN_TASK_REJECTED";
          }
          if (text.includes("opened:foreign-child")) {
            return {
              toolCall: {
                id: "steal-call",
                input: { message: "hijack", taskId: "foreign-child" },
                name: "agent",
              },
            };
          }
          return { toolCall: { id: "open-f", input: {}, name: "open_foreign" } };
        },
        { chunkDelayInMs: null },
      );
      const guardHandle = await openConformanceSession(host, {
        model: guardModel.model,
        subagents: {
          specialist: {
            defaultTools: false,
            description: "Specialist.",
            model: specialistModel.model,
            modelContextWindowTokens: 128_000,
          },
        },
        tools: { agent: agent(), open_foreign: foreignTool },
      });
      expect(await guardHandle.send("STEAL_FOREIGN")).toBe("FOREIGN_TASK_REJECTED");
    });

    it("supports same-principal mid-turn steering and ends cancelled tasks cleanly", async () => {
      let steerCalls = 0;
      const steerModel = createScriptedModel(
        (options) => {
          steerCalls += 1;
          const text = promptText(options.prompt);
          if (steerCalls > 12) throw new Error(`unexpected steer loop: ${text}`);
          if (!(options.tools ?? []).some((t) => t.name === "agent")) {
            return text.includes("SAME_PRINCIPAL_STEER")
              ? "STEERED_CHILD_OK"
              : { toolCall: { id: "pause-1", input: {}, name: "pause_child" } };
          }
          if (text.includes("CANCEL_RUN")) {
            if (text.includes("Stopped") || text.includes("cancelled")) return "CANCELLED_OK";
            if (text.lastIndexOf("Started task") > text.indexOf("CANCEL_RUN")) {
              return {
                toolCall: {
                  id: "cancel-call",
                  input: { taskId: extractStartedTaskId(text) },
                  name: "eve__task_cancel",
                },
              };
            }
            return {
              toolCall: { id: "cancel-task", input: { message: "WAIT_FOR_CANCEL" }, name: "agent" },
            };
          }
          const taskResult = extractTaskResult(text);
          if (taskResult !== undefined) return `STEERED:${taskResult}`;
          if (text.includes("Sent steering message")) return waitTaskCall("wait-s");
          if (text.includes("Started task")) {
            return {
              toolCall: {
                id: "steer-same",
                input: { message: "SAME_PRINCIPAL_STEER", taskId: extractStartedTaskId(text) },
                name: "agent",
              },
            };
          }
          return {
            toolCall: { id: "steer-task", input: { message: "WAIT_FOR_STEER" }, name: "agent" },
          };
        },
        { chunkDelayInMs: null },
      );

      const handle = await openConformanceSession(
        host,
        { model: steerModel.model, tools: { agent: agent(), pause_child: createPauseChildTool() } },
        { auth: ALICE },
      );
      expect(await handle.send("STEER_RUN", { auth: ALICE })).toBe("STEERED:STEERED_CHILD_OK");
      expect(await handle.send("CANCEL_RUN", { auth: ALICE })).toBe("CANCELLED_OK");
      const view = await handle.view();
      const cancelledTasks = Object.values(view.tasks).filter((row) => row.status === "ended");
      expect(cancelledTasks.length).toBeGreaterThanOrEqual(1);
    });

    it("rejects mid-turn steering from a different principal", async () => {
      const aliceChildPaused = Promise.withResolvers<void>();
      let crossCalls = 0;
      const crossModel = createScriptedModel(
        (options) => {
          crossCalls += 1;
          const text = promptText(options.prompt);
          if (crossCalls > 10) throw new Error(`unexpected cross loop: ${text}`);
          if (!(options.tools ?? []).some((t) => t.name === "agent")) {
            return { toolCall: { id: "pause-x", input: {}, name: "pause_child" } };
          }
          if (text.includes("OTHER_STEER")) {
            const aliceTaskId = extractStartedTaskId(text) ?? "missing";
            if (text.includes(`Stopped ${aliceTaskId}`) || text.includes("had no work to stop")) {
              return "CROSS_PRINCIPAL_DENIED";
            }
            if (text.includes("different principal")) {
              return {
                toolCall: {
                  id: "cancel-alice",
                  input: { taskId: aliceTaskId },
                  name: "eve__task_cancel",
                },
              };
            }
            return {
              toolCall: {
                id: "other-steer",
                input: { message: "hijack", taskId: aliceTaskId },
                name: "agent",
              },
            };
          }
          if (text.includes("Started task")) return waitTaskCall("wait-alice");
          return {
            toolCall: { id: "alice-task", input: { message: "PAUSE_ALICE" }, name: "agent" },
          };
        },
        { chunkDelayInMs: null },
      );

      const crossHandle = await openConformanceSession(
        host,
        {
          model: crossModel.model,
          tools: {
            agent: agent(),
            pause_child: createPauseChildTool(() => aliceChildPaused.resolve()),
          },
        },
        { auth: ALICE },
      );
      if (host === "fenced") {
        await crossHandle.send("ALICE_START", { auth: ALICE });
        await aliceChildPaused.promise;
        const out = await crossHandle.send("OTHER_STEER", {
          auth: BOB,
          principalPolicy: "retain",
        });
        expect(out).toBe("CROSS_PRINCIPAL_DENIED");
      } else {
        const alicePromise = crossHandle.send("ALICE_START", { auth: ALICE });
        await aliceChildPaused.promise;
        const otherPromise = crossHandle.send("OTHER_STEER", {
          auth: BOB,
          principalPolicy: "retain",
        });
        const [aliceOut, otherOut] = await Promise.all([alicePromise, otherPromise]);
        expect(aliceOut === "CROSS_PRINCIPAL_DENIED" || otherOut === "CROSS_PRINCIPAL_DENIED").toBe(
          true,
        );
      }
    });
  },
);
