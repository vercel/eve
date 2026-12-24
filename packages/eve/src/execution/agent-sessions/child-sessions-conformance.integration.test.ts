import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { SessionAuthContext } from "#channel/types.js";

vi.mock("#ai/decide.js", () => ({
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
      readonly auth?: SessionAuthContext;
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
  const match = /Started task (\S+)\./u.exec(text);
  return match?.[1];
}

async function openConformanceSession(
  host: HostKind,
  def: ConformanceAgentDef,
  options?: { readonly auth?: SessionAuthContext },
): Promise<ConformanceHandle> {
  if (host === "fenced") {
    const coreInput = toServerCoreAgentInput(def, def.name ?? "conformance", {
      bindNode: () => ({}),
    } as never);
    const session = createCoreSession({
      agent: coreInput,
      sessionId: `fenced-${crypto.randomUUID()}`,
      storage: memory(),
    });
    return {
      async send(message, sendOpts) {
        const auth = sendOpts?.auth ?? options?.auth;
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
  }

  const sessionAgent = sessionAgentFromConfig({ ...def, name: def.name ?? "conformance" });
  const runtime = createLocalRuntime({ agent: sessionAgent });
  const defaultAuth = options?.auth ?? null;
  const address = createChannelAddress({
    adapter: { kind: "http" },
    channelName: "conformance",
    continuationToken: `conformance-${crypto.randomUUID()}`,
    runtime,
  });
  const { session } = await address.create({ auth: defaultAuth });
  return {
    async send(message, sendOpts) {
      const turn = await session.send(message, {
        auth: sendOpts?.auth ?? defaultAuth,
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

afterEach(() => {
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
            if (text.includes("RECALL_FACT")) {
              return `RECALLED:${childMemory}`;
            }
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
            if (taskResults.length >= 2) {
              return `TURN2:${taskResults.at(-1)![1]}`;
            }
            if (
              text.includes("Started task") &&
              text.indexOf("FOLLOWUP_RECALL") < text.lastIndexOf("Started task")
            ) {
              return {
                toolCall: { id: "wait-2", input: { timeoutSeconds: 15 }, name: "eve__task_wait" },
              };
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
            if (taskResult !== undefined) {
              return `TURN1:${taskResult}`;
            }
            if (text.includes("Started task")) {
              return {
                toolCall: { id: "wait-1", input: { timeoutSeconds: 15 }, name: "eve__task_wait" },
              };
            }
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
        defaultTools: false,
        model: model.model,
        modelContextWindowTokens: 128_000,
        tools: { agent: agent() },
      });
      try {
        const turn1 = await handle.send("START_REMEMBER");
        expect(turn1).toBe("TURN1:STORED:QUARTZ-77");
        const turn2 = await handle.send("FOLLOWUP_RECALL");
        expect(turn2).toBe("TURN2:RECALLED:QUARTZ-77");
        expect(childToolLists.length).toBeGreaterThanOrEqual(2);
        for (const list of childToolLists) {
          expect(list).not.toContain("agent");
        }
      } finally {
        await handle.end();
      }
    });

    it("closes failed child tasks and rejects follow-ups to closed/failed taskIds", async () => {
      const model = createScriptedModel(
        (options) => {
          const text = promptText(options.prompt);
          const tools = (options.tools ?? []).map((t) => t.name);
          if (!tools.includes("agent")) {
            throw new Error("child exploded");
          }
          if (text.includes("RETRY_CLOSED")) {
            if (text.includes("Unknown task") || text.includes("without taskId")) {
              return "CLOSED_REJECTED";
            }
            const taskId = extractStartedTaskId(text) ?? "agent-fail-task";
            return {
              toolCall: {
                id: "retry-call",
                input: { message: "try again", taskId },
                name: "agent",
              },
            };
          }
          if (text.includes("TRIGGER_FAIL")) {
            const taskResult = extractTaskResult(text);
            if (taskResult !== undefined) return `FAIL_SEEN:${taskResult}`;
            if (text.includes("Started task")) {
              return {
                toolCall: {
                  id: "wait-fail",
                  input: { timeoutSeconds: 15 },
                  name: "eve__task_wait",
                },
              };
            }
            return {
              toolCall: { id: "fail-task", input: { message: "boom" }, name: "agent" },
            };
          }
          return "done";
        },
        { chunkDelayInMs: null },
      );

      const handle = await openConformanceSession(host, {
        defaultTools: false,
        model: model.model,
        modelContextWindowTokens: 128_000,
        tools: { agent: agent() },
      });
      try {
        const r1 = await handle.send("TRIGGER_FAIL");
        expect(r1).toContain("FAIL_SEEN:");
        expect(r1).toContain("call agent without taskId");
        const r2 = await handle.send("RETRY_CLOSED");
        expect(r2).toBe("CLOSED_REJECTED");
      } finally {
        await handle.end();
      }
    });

    it("supports dynamic agent({ models }) with live SDK LanguageModel + ctx.memo and enforces locked model on follow-up", async () => {
      const fastModel = createScriptedModel(["FAST_SDK_OK"], { chunkDelayInMs: null });
      let parentMemoCalls = 0;
      let restoreMemoCalls = 0;
      let rootCalls = 0;
      const rootModel = createScriptedModel(
        (options) => {
          rootCalls += 1;
          const text = promptText(options.prompt);
          if (rootCalls > 8) throw new Error(`unexpected root loop: ${text}`);
          if (text.includes("SWITCH_MODEL")) {
            const taskId = extractStartedTaskId(text);
            if (text.includes("keeps the model it started with")) {
              return "LOCKED_MODEL_ENFORCED";
            }
            return {
              toolCall: {
                id: "dyn-m2",
                input: { message: "switch", model: "other", taskId },
                name: "agent",
              },
            };
          }
          if (text.includes("RUN_DYNAMIC_MODEL")) {
            const taskResult = extractTaskResult(text);
            if (taskResult !== undefined) return `MODEL_RES:${taskResult}`;
            if (text.includes("Started task")) {
              return {
                toolCall: { id: "wait-m", input: { timeoutSeconds: 15 }, name: "eve__task_wait" },
              };
            }
            return {
              toolCall: {
                id: "dyn-m1",
                input: { message: "do fast work", model: "fast" },
                name: "agent",
              },
            };
          }
          return "done";
        },
        { chunkDelayInMs: null },
      );

      const otherModel = createScriptedModel(["OTHER_OK"], { chunkDelayInMs: null });
      const handle = await openConformanceSession(host, {
        defaultTools: false,
        model: rootModel.model,
        modelContextWindowTokens: 128_000,
        tools: {
          agent: defineDynamic(async (ctx) => {
            const tier = await ctx.memo("tier", () => {
              if (!ctx.session.id.includes("::sub::") && ctx.session.parent === undefined) {
                parentMemoCalls += 1;
              } else {
                restoreMemoCalls += 1;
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
      try {
        const r1 = await handle.send("RUN_DYNAMIC_MODEL");
        expect(r1).toBe("MODEL_RES:FAST_SDK_OK");
        expect(fastModel.calls).toHaveLength(1);
        expect(parentMemoCalls).toBe(1);
        expect(restoreMemoCalls).toBeLessThanOrEqual(1);
        const r2 = await handle.send("SWITCH_MODEL");
        expect(r2).toBe("LOCKED_MODEL_ENFORCED");
        const viewAfterClose = await handle.view();
        expect(viewAfterClose.tasks["agent-dyn-m1"]?.status).toBe("ended");
      } finally {
        await handle.end();
      }
    });

    it("keeps a running agent({ models }) task alive and returns a truthful error on model mismatch while working", async () => {
      const pauseChild = defineResumableTool({
        description: "Pause the child turn on a timer while the parent tries switching model.",
        inputSchema: z.object({}),
        onSteer: "cancel",
        resume: () => ({ done: "timer-expired" }),
        start: (_input, ctx) => ({ state: "paused", wait: { wakeAt: ctx.now() + 60_000 } }),
      });

      const fastModel = createScriptedModel(
        (options) => {
          const text = promptText(options.prompt);
          if (text.includes("STEER_SAME_MODEL")) return "WORKING_MODEL_PRESERVED";
          return { toolCall: { id: "pause-fast", input: {}, name: "pause_child" } };
        },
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
          if (text.includes("Sent steering message")) {
            return {
              toolCall: { id: "wait-w", input: { timeoutSeconds: 15 }, name: "eve__task_wait" },
            };
          }
          if (
            text.includes("Wait for the task to finish or start a new task to use another model.")
          ) {
            sawTruthfulError = true;
            if (text.includes("This task has ended")) sawFalseEnded = true;
            const taskId = extractStartedTaskId(text) ?? "agent-work-m1";
            return {
              toolCall: {
                id: "steer-ok",
                input: { message: "STEER_SAME_MODEL", taskId },
                name: "agent",
              },
            };
          }
          if (text.includes("Started task")) {
            const taskId = extractStartedTaskId(text) ?? "agent-work-m1";
            return {
              toolCall: {
                id: "mismatch-while-working",
                input: { message: "switch now", model: "other", taskId },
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
        defaultTools: false,
        model: rootModel.model,
        modelContextWindowTokens: 128_000,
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
          pause_child: pauseChild,
        },
      });
      try {
        const out = await handle.send("RUN_WORKING_MISMATCH");
        expect(sawTruthfulError).toBe(true);
        expect(sawFalseEnded).toBe(false);
        expect(out).toBe("RESULT:WORKING_MODEL_PRESERVED");
        expect(otherModel.calls).toHaveLength(0);
      } finally {
        await handle.end();
      }
    });

    it("routes via agentRouter() using targets() across single described subagent", async () => {
      const specialistModel = createScriptedModel(["SPECIALIST_HANDLED"], { chunkDelayInMs: null });
      const rootModel = createScriptedModel(
        (options) => {
          const text = promptText(options.prompt);
          const taskResult = extractTaskResult(text);
          if (taskResult !== undefined) return `ROUTED:${taskResult}`;
          if (text.includes("Started task")) {
            return {
              toolCall: { id: "wait-r", input: { timeoutSeconds: 15 }, name: "eve__task_wait" },
            };
          }
          return {
            toolCall: { id: "route-1", input: { message: "Analyze metrics" }, name: "router" },
          };
        },
        { chunkDelayInMs: null },
      );

      const handle = await openConformanceSession(host, {
        defaultTools: false,
        model: rootModel.model,
        modelContextWindowTokens: 128_000,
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
      try {
        const reply = await handle.send("Route this.");
        expect(reply).toBe("ROUTED:SPECIALIST_HANDLED");
        expect(specialistModel.calls).toHaveLength(1);
      } finally {
        await handle.end();
      }
    });

    it("supports mid-turn steering from the same principal, rejects cross-principal steering, and cancels running tasks", async () => {
      const pauseChild = defineResumableTool({
        description: "Pause the child turn on a timer so the parent can steer or cancel it.",
        inputSchema: z.object({}),
        onSteer: "cancel",
        resume: () => ({ done: "timer-expired" }),
        start: (_input, ctx) => ({ state: "paused", wait: { wakeAt: ctx.now() + 60_000 } }),
      });

      let steerCalls = 0;
      const steerModel = createScriptedModel(
        (options) => {
          steerCalls += 1;
          const text = promptText(options.prompt);
          if (steerCalls > 12) throw new Error(`unexpected steer loop: ${text}`);
          const tools = (options.tools ?? []).map((t) => t.name);
          if (!tools.includes("agent")) {
            if (text.includes("SAME_PRINCIPAL_STEER")) {
              return "STEERED_CHILD_OK";
            }
            return { toolCall: { id: "pause-1", input: {}, name: "pause_child" } };
          }
          if (text.includes("CANCEL_RUN")) {
            if (
              text.includes("Stopped agent-cancel-task") ||
              text.includes("Stopped cancel-task") ||
              text.includes("Cancelled task") ||
              text.includes("cancelled")
            ) {
              return "CANCELLED_OK";
            }
            if (
              text.includes("Started task") &&
              text.lastIndexOf("Started task") > text.indexOf("CANCEL_RUN")
            ) {
              const started = [...text.matchAll(/Started task ([A-Za-z0-9_-]+)/gu)].at(-1)?.[1];
              return {
                toolCall: {
                  id: "cancel-call",
                  input: { taskId: started ?? "agent-cancel-task" },
                  name: "eve__task_cancel",
                },
              };
            }
            return {
              toolCall: {
                id: "cancel-task",
                input: { message: "WAIT_FOR_CANCEL" },
                name: "agent",
              },
            };
          }
          if (text.includes("STEER_RUN")) {
            const taskResult = extractTaskResult(text);
            if (taskResult !== undefined) return `STEERED:${taskResult}`;
            if (text.includes("Sent steering message")) {
              return {
                toolCall: { id: "wait-s", input: { timeoutSeconds: 15 }, name: "eve__task_wait" },
              };
            }
            if (text.includes("Started task")) {
              const taskId = extractStartedTaskId(text) ?? "agent-steer-task";
              return {
                toolCall: {
                  id: "steer-same",
                  input: { message: "SAME_PRINCIPAL_STEER", taskId },
                  name: "agent",
                },
              };
            }
            return {
              toolCall: {
                id: "steer-task",
                input: { message: "WAIT_FOR_STEER" },
                name: "agent",
              },
            };
          }
          return "done";
        },
        { chunkDelayInMs: null },
      );

      const handle = await openConformanceSession(
        host,
        {
          defaultTools: false,
          model: steerModel.model,
          modelContextWindowTokens: 128_000,
          tools: { agent: agent(), pause_child: pauseChild },
        },
        { auth: ALICE },
      );
      try {
        const steered = await handle.send("STEER_RUN", { auth: ALICE });
        expect(steered).toBe("STEERED:STEERED_CHILD_OK");
        const cancelled = await handle.send("CANCEL_RUN", { auth: ALICE });
        expect(cancelled).toBe("CANCELLED_OK");
      } finally {
        await handle.end();
      }

      let markAliceChildPaused: (() => void) | undefined;
      const aliceChildPaused = new Promise<void>((resolve) => {
        markAliceChildPaused = resolve;
      });
      const pauseCrossChild = defineResumableTool({
        description:
          "Pause the child turn on a timer so another principal can attempt to steer it.",
        inputSchema: z.object({}),
        onSteer: "cancel",
        resume: () => ({ done: "timer-expired" }),
        start: (_input, ctx) => {
          markAliceChildPaused?.();
          return { state: "paused", wait: { wakeAt: ctx.now() + 60_000 } };
        },
      });

      let crossCalls = 0;
      const crossModel = createScriptedModel(
        (options) => {
          crossCalls += 1;
          const text = promptText(options.prompt);
          if (crossCalls > 10) throw new Error(`unexpected cross loop: ${text}`);
          const tools = (options.tools ?? []).map((t) => t.name);
          if (!tools.includes("agent")) {
            return { toolCall: { id: "pause-x", input: {}, name: "pause_child" } };
          }
          if (text.includes("BOB_STEER")) {
            const aliceTaskId = extractStartedTaskId(text) ?? "agent-alice-task";
            if (
              text.includes(`Stopped ${aliceTaskId}`) ||
              text.includes("Stopped alice-task") ||
              text.includes("had no work to stop")
            ) {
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
                id: "bob-steer",
                input: { message: "hijack", taskId: aliceTaskId },
                name: "agent",
              },
            };
          }
          if (text.includes("Started task")) {
            return {
              toolCall: { id: "wait-alice", input: { timeoutSeconds: 15 }, name: "eve__task_wait" },
            };
          }
          return {
            toolCall: { id: "alice-task", input: { message: "PAUSE_ALICE" }, name: "agent" },
          };
        },
        { chunkDelayInMs: null },
      );
      const crossHandle = await openConformanceSession(
        host,
        {
          defaultTools: false,
          model: crossModel.model,
          modelContextWindowTokens: 128_000,
          tools: { agent: agent(), pause_child: pauseCrossChild },
        },
        { auth: ALICE },
      );
      try {
        if (host === "fenced") {
          await crossHandle.send("ALICE_START", { auth: ALICE });
          await aliceChildPaused;
          const bobOut = await crossHandle.send("BOB_STEER", {
            auth: BOB,
            principalPolicy: "retain",
          });
          expect(bobOut).toBe("CROSS_PRINCIPAL_DENIED");
        } else {
          const alicePromise = crossHandle.send("ALICE_START", { auth: ALICE });
          await aliceChildPaused;
          const bobPromise = crossHandle.send("BOB_STEER", {
            auth: BOB,
            principalPolicy: "retain",
          });
          const [aliceOut, bobOut] = await Promise.all([alicePromise, bobPromise]);
          expect(aliceOut === "CROSS_PRINCIPAL_DENIED" || bobOut === "CROSS_PRINCIPAL_DENIED").toBe(
            true,
          );
        }
      } finally {
        await crossHandle.end();
      }
    });
  },
);
