import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import type { CoreAgentInput } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { codeModeContinuationDriver } from "#execution/code-mode/continuation-driver.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { installWorkflowSandboxRuntime } from "#internal/nitro/host/workflow-sandbox-runtime.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { workflow } from "#public/tools/workflow.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { never } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

installWorkflowSandboxRuntime();

const CODE_WORD = "ORCHID-42";
const CODE_WORD_QUESTION = "What is Alice's project code word?";
const HITL_REQUEST = "GENERATED-PROGRAM-CHILD-HITL";
const SLEEPER_FOLLOW_UP = "SLEEPER-FOLLOW-UP";

async function collectEvents(
  stream: AsyncIterable<SessionStreamEvent>,
): Promise<SessionStreamEvent[]> {
  const events: SessionStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function toolResultValue(options: LanguageModelV4CallOptions, callId?: string): unknown {
  const part = options.prompt
    .flatMap((m) => (m.role === "tool" ? m.content : []))
    .find((p) => p.type === "tool-result" && (callId === undefined || p.toolCallId === callId));
  return part?.type === "tool-result" && "value" in part.output ? part.output.value : undefined;
}

function settledTurns(events: readonly SessionStreamEvent[], outcome: string) {
  return events.filter((e) => e.type === "turn.settled" && e.data.outcome === outcome);
}

function openSession(
  agent: Omit<CoreAgentInput, "modelContextWindowTokens">,
  continuations?: readonly ContinuationDriver[],
) {
  return createCoreSession({
    agent: { ...agent, modelContextWindowTokens: 128_000 },
    ...(continuations !== undefined && { continuations }),
    storage: memory(),
  });
}

function createWaitForCancellationTool(onEnter?: () => void) {
  return defineTool({
    approval: never(),
    description: "Waits until the current turn is cancelled.",
    execute(_input, ctx) {
      onEnter?.();
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => resolve("fallback-timeout"), 30_000);
        timer.unref();
        const abort = () => {
          clearTimeout(timer);
          reject(ctx.abortSignal.reason);
        };
        if (ctx.abortSignal.aborted) abort();
        else ctx.abortSignal.addEventListener("abort", abort, { once: true });
      });
    },
    inputSchema: z.object({}),
  });
}

describe("core cancellation, clear, compact, steering, and subagent/program controls", () => {
  it("clears context without replacing the session or starting a synthetic turn", async () => {
    const scripted = createScriptedModel((options) => {
      if (!JSON.stringify(options.prompt).includes(CODE_WORD_QUESTION)) return "CLEAR-INITIAL-OK";
      const remembered = options.prompt.some((m) => {
        const s = JSON.stringify(m);
        return !s.includes(CODE_WORD_QUESTION) && s.includes(CODE_WORD);
      });
      return remembered ? CODE_WORD : "CLEAR-FORGOT-CODE-WORD";
    });
    const session = openSession({ model: scripted.model, name: "clear-core" });

    expect(
      (await session.send(`Alice's project code word is ${CODE_WORD}.`)).settledTurn?.output,
    ).toBe("CLEAR-INITIAL-OK");
    const beforeClear = (await collectEvents(session.stream({ follow: false }))).length;

    expect((await session.clear()).status).toBe("idle");
    const delta = (await collectEvents(session.stream({ follow: false }))).slice(beforeClear);
    expect(
      delta.filter(
        (e) =>
          e.type === "context.settled" && e.data.kind === "clear" && e.data.outcome === "completed",
      ),
    ).toHaveLength(1);
    expect(delta.some((e) => e.type === "turn.started" || e.type === "session.ended")).toBe(false);

    expect((await session.send(CODE_WORD_QUESTION)).settledTurn?.output).toBe(
      "CLEAR-FORGOT-CODE-WORD",
    );
    session.close();
  });

  it("compacts without starting a synthetic turn and preserves facts across repeated compactions", async () => {
    const scripted = createScriptedModel((options) => {
      const serialized = JSON.stringify(options.prompt);
      if (
        options.prompt.some(
          (m) => m.role === "system" && JSON.stringify(m).includes("CONTEXT CHECKPOINT COMPACTION"),
        )
      ) {
        return serialized.includes(CODE_WORD)
          ? `Summary: Alice's project code word is ${CODE_WORD}.`
          : "Summary of prior conversation.";
      }
      if (serialized.includes(CODE_WORD_QUESTION)) {
        const remembered = options.prompt.some((m) => {
          const s = JSON.stringify(m);
          return !s.includes(CODE_WORD_QUESTION) && s.includes(CODE_WORD);
        });
        return remembered ? CODE_WORD : "Missing code word.";
      }
      return serialized.includes("STATUS-AFTER-COMPACTION-OK")
        ? "STATUS-AFTER-COMPACTION-OK"
        : "Opening noted.";
    });
    const session = openSession({ model: scripted.model, name: "compact-core" });

    const compactAndCheck = async () => {
      const start = (await collectEvents(session.stream({ follow: false }))).length;
      await session.compact();
      const delta = (await collectEvents(session.stream({ follow: false }))).slice(start);
      const startedIdx = delta.findIndex(
        (e) => e.type === "context.started" && e.data.kind === "compaction",
      );
      const settledIdx = delta.findIndex(
        (e) =>
          e.type === "context.settled" &&
          e.data.kind === "compaction" &&
          e.data.outcome === "completed",
      );
      expect(startedIdx).toBeGreaterThanOrEqual(0);
      expect(settledIdx).toBeGreaterThan(startedIdx);
      expect(delta.some((e) => e.type === "turn.started")).toBe(false);
      expect(delta.some((e) => e.type === "session.ended" && e.data.outcome === "failed")).toBe(
        false,
      );
    };

    expect((await session.send(`Alice is starting a project with ${CODE_WORD}.`)).status).toBe(
      "idle",
    );
    await compactAndCheck();
    expect(
      (await session.send("Reply with exactly STATUS-AFTER-COMPACTION-OK.")).settledTurn?.output,
    ).toBe("STATUS-AFTER-COMPACTION-OK");
    await compactAndCheck();
    expect((await session.send(CODE_WORD_QUESTION)).settledTurn?.output).toBe(CODE_WORD);

    const allEvents = await collectEvents(session.stream({ follow: false }));
    expect(allEvents.filter((e) => e.type === "session.started")).toHaveLength(1);
    expect(allEvents.filter((e) => e.type === "session.ended")).toHaveLength(0);
    expect(allEvents.filter((e) => e.type === "turn.started")).toHaveLength(3);
    session.close();
  });

  it("steers pending model generation into one corrected answer in the same turn without leaking original text", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const scripted = createScriptedModel(async (options) => {
      if (JSON.stringify(options.prompt).includes("Alice corrected the report year to 2025.")) {
        return "Corrected 2025 report";
      }
      entered.resolve();
      await new Promise<void>((resolve, reject) => {
        if (options.abortSignal?.aborted) reject(options.abortSignal.reason);
        else {
          options.abortSignal?.addEventListener(
            "abort",
            () => reject(options.abortSignal!.reason),
            {
              once: true,
            },
          );
          void release.promise.then(resolve);
        }
      });
      return "Original 2026 report";
    });
    const session = openSession({ model: scripted.model, name: "steer-pending-core" });

    try {
      const live = session.send("Alice is preparing the 2026 report.");
      await entered.promise;
      const correction = session.send("Alice corrected the report year to 2025.", {
        turnPolicy: "steer",
      });
      const [first, second] = await Promise.all([live, correction]);
      expect(first.settledTurn?.output ?? second.settledTurn?.output).toBe("Corrected 2025 report");

      const events = await collectEvents(session.stream({ follow: false }));
      expect(events.filter((e) => e.type === "turn.started")).toHaveLength(1);
      expect(settledTurns(events, "completed")).toHaveLength(1);
      expect(events.filter((e) => e.type === "delivery.consumed")).toHaveLength(2);
      expect(
        events.some(
          (e) =>
            (e.type === "turn.settled" && e.data.outcome !== "completed") ||
            (e.type === "model.settled" && e.data.outcome === "failed") ||
            (e.type === "content.delta" && e.data.delta.includes("Original")) ||
            (e.type === "content.completed" && String(e.data.value).includes("Original")),
        ),
      ).toBe(false);
    } finally {
      release.resolve();
      session.close();
    }
  });

  it("cancels a background subagent task and starts a fresh isolated conversation on restart", async () => {
    const firstChildEntered = Promise.withResolvers<void>();
    const sleeperModel = createScriptedModel((options) => {
      const prompt = JSON.stringify(options.prompt);
      if (prompt.includes(SLEEPER_FOLLOW_UP)) {
        return `SLEEPER-REMEMBERS=${String(prompt.includes("Please wait for cancellation."))}`;
      }
      return { toolCall: { id: "wait-1", input: {}, name: "wait-for-cancellation" } };
    });
    const parentModel = createScriptedModel(async (options) => {
      const started = toolResultValue(options, "start-sleeper");
      if (started === undefined) {
        return {
          toolCall: {
            id: "start-sleeper",
            input: {
              background: true,
              prompt: "Please wait for cancellation.",
              target: "sleeper",
            },
            name: "agent",
          },
        };
      }
      if (toolResultValue(options, "cancel-sleeper") === undefined) {
        await firstChildEntered.promise;
        const taskId = /Task (\S+) started\./u.exec(String(started))?.[1];
        if (taskId === undefined) throw new Error(`Missing taskId: ${String(started)}`);
        return { toolCall: { id: "cancel-sleeper", input: { taskId }, name: "task_cancel" } };
      }
      const restarted = toolResultValue(options, "restart-sleeper");
      if (restarted === undefined) {
        return {
          toolCall: {
            id: "restart-sleeper",
            input: { prompt: SLEEPER_FOLLOW_UP, target: "sleeper" },
            name: "agent",
          },
        };
      }
      return String(restarted);
    });

    const session = openSession({
      model: parentModel.model,
      name: "cancel-agent-task-core",
      subagents: {
        sleeper: {
          description: "Waits until cancelled.",
          model: sleeperModel.model,
          modelContextWindowTokens: 128_000,
          tools: {
            "wait-for-cancellation": createWaitForCancellationTool(() =>
              firstChildEntered.resolve(),
            ),
          },
        },
      },
    });

    const turn = await session.send("Stop the paused sleeper and restart fresh.");
    expect(turn.status).toBe("idle");
    expect(turn.settledTurn?.output).toBe("SLEEPER-REMEMBERS=false");

    const parentEvents = await collectEvents(session.stream({ follow: false }));
    const opened = parentEvents.flatMap((e) =>
      e.type === "child.opened" && e.data.name === "sleeper" ? [e.data.sessionId] : [],
    );
    expect(opened).toHaveLength(2);
    expect(new Set(opened).size).toBe(2);

    const firstChildEvents = await collectEvents(
      session.agent(opened[0]!).stream({ follow: false }),
    );
    expect(settledTurns(firstChildEvents, "cancelled")).toHaveLength(1);
    expect(settledTurns(parentEvents, "failed")).toHaveLength(0);
    session.close();
  });

  it("cascades parent turn cancellation to a local subagent opened by a code-mode program", async () => {
    const childWaiting = Promise.withResolvers<void>();
    const sleeperModel = createScriptedModel([
      { toolCall: { id: "child-wait", input: {}, name: "wait-for-cancellation" } },
      "Should not reach.",
    ]);
    const parentModel = createScriptedModel((options) => {
      if (JSON.stringify(options.prompt).includes("CANCELLATION-SUBAGENT-FOLLOW-UP-OK")) {
        return toolResultValue(options, "cancel-sleeper") !== undefined
          ? "CANCELLATION-SUBAGENT-FOLLOW-UP-OK"
          : "MISSING-CANCELLED-CALL";
      }
      return {
        toolCall: {
          id: "cancel-sleeper",
          input: {
            js: 'return await tools.agent({ target: "sleeper", prompt: "Wait until cancelled." });',
          },
          name: "workflow",
        },
      };
    });

    const session = openSession(
      {
        model: parentModel.model,
        name: "cancel-program-subagent-core",
        subagents: {
          sleeper: {
            description: "Waits until its delegated turn is cancelled.",
            model: sleeperModel.model,
            modelContextWindowTokens: 128_000,
            tools: {
              "wait-for-cancellation": createWaitForCancellationTool(() => childWaiting.resolve()),
            },
          },
        },
        tools: { workflow: workflow({ mode: "execute", tools: true }) },
      },
      [codeModeContinuationDriver],
    );

    const inFlight = session.send("Run workflow calling sleeper.");
    await childWaiting.promise;
    await session.cancel();
    const cancelledResult = await inFlight;
    expect(cancelledResult.cancelled).toBe(true);
    expect(cancelledResult.status).toBe("idle");

    const parentEvents = await collectEvents(session.stream({ follow: false }));
    const childOpened = parentEvents.find(
      (e): e is Extract<SessionStreamEvent, { readonly type: "child.opened" }> =>
        e.type === "child.opened" && e.data.name === "sleeper",
    );
    expect(childOpened).toBeDefined();
    const childEvents = await collectEvents(
      session.agent(childOpened!.data.sessionId).stream({ follow: false }),
    );
    expect(settledTurns(childEvents, "cancelled")).toHaveLength(1);
    expect(
      childEvents.some(
        (e) =>
          (e.type === "turn.settled" || e.type === "session.ended") && e.data.outcome === "failed",
      ),
    ).toBe(false);
    expect(settledTurns(parentEvents, "cancelled")).toHaveLength(1);

    const followUp = await session.send("Reply with exactly CANCELLATION-SUBAGENT-FOLLOW-UP-OK.");
    expect(followUp.settledTurn?.output).toBe("CANCELLATION-SUBAGENT-FOLLOW-UP-OK");
    session.close();
  });

  it("relays a child ask_question opened by a code-mode program through parent pending() and resumes to completion", async () => {
    const sleeperModel = createScriptedModel((options) => {
      const answered = toolResultValue(options, "child-question");
      return answered !== undefined
        ? `CHILD_HITL_RESULT=${JSON.stringify(answered)}`
        : {
            toolCall: {
              id: "child-question",
              input: { question: "What marker should the child return?" },
              name: "ask_question",
            },
          };
    });
    const parentModel = createScriptedModel([
      {
        toolCall: {
          id: "hitl-sleeper",
          input: {
            js: `return await tools.agent({ target: "sleeper", prompt: ${JSON.stringify(HITL_REQUEST)} });`,
          },
          name: "workflow",
        },
      },
      (options) => JSON.stringify(toolResultValue(options, "hitl-sleeper") ?? null),
    ]);

    const session = openSession(
      {
        model: parentModel.model,
        name: "program-child-hitl-core",
        subagents: {
          sleeper: {
            description: "Asks a question when delegated.",
            model: sleeperModel.model,
            modelContextWindowTokens: 128_000,
          },
        },
        tools: { workflow: workflow({ mode: "execute", tools: true }) },
      },
      [codeModeContinuationDriver],
    );

    expect((await session.send(`Call sleeper with ${HITL_REQUEST}.`)).status).toBe("parked");
    const pending = await session.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.request.kind).toBe("question");
    expect(pending[0]!.request.prompt).toBe("What marker should the child return?");

    const resumed = await session.answer(pending[0]!.interactionId, {
      text: "GENERATED-HITL-MARKER",
    });
    expect(resumed.status).toBe("idle");
    expect(resumed.settledTurn?.output).toContain("CHILD_HITL_RESULT=");
    expect(resumed.settledTurn?.output).toContain("GENERATED-HITL-MARKER");
    expect(await session.pending()).toEqual([]);

    const events = await collectEvents(session.stream({ follow: false }));
    expect(
      events.filter((e) => e.type === "child.opened" && e.data.name === "sleeper"),
    ).toHaveLength(1);
    expect(settledTurns(events, "completed")).toHaveLength(1);
    expect(events.some((e) => e.type === "call.settled" && e.data.outcome === "failed")).toBe(
      false,
    );
    session.close();
  });

  it("exposes the agent delegation tool only to sessions with subagents, not to leaf child subagents", async () => {
    const childModel = createScriptedModel((options) =>
      (options.tools ?? []).some((t) => t.name === "agent")
        ? "UNEXPECTED_RECURSIVE_AGENT_TOOL"
        : "ROOT_ONLY_VERIFIED",
    );
    const rootModel = createScriptedModel([
      {
        toolCall: {
          id: "delegate-root-copy",
          input: { prompt: "CHECK_ROOT_ONLY_CHILD", target: "leaf" },
          name: "agent",
        },
      },
      (options) => String(toolResultValue(options, "delegate-root-copy") ?? ""),
    ]);

    const session = openSession({
      model: rootModel.model,
      name: "root-only-check",
      subagents: {
        leaf: {
          description: "Checks offered tools.",
          model: childModel.model,
          modelContextWindowTokens: 128_000,
        },
      },
    });

    expect((await session.send("Check root-only agent tool.")).settledTurn?.output).toBe(
      "ROOT_ONLY_VERIFIED",
    );
    session.close();
  });

  it("relays a descendant subagent sessionUsage budget prompt to root, resuming on approve and leaving root reusable on deny", async () => {
    const createLimitedSession = () => {
      const workerModel = createScriptedModel((options) =>
        toolResultValue(options, "step-1") !== undefined
          ? { text: "LIMITED_WORKER_DONE", usage: { inputTokens: 10, outputTokens: 5 } }
          : {
              toolCall: { id: "step-1", input: {}, name: "complete-step" },
              usage: { inputTokens: 10, outputTokens: 5 },
            },
      );
      const rootModel = createScriptedModel((options) => {
        if (JSON.stringify(options.prompt).includes("Root still works.")) {
          return "ROOT_OK:Root still works.";
        }
        const out = toolResultValue(options, "call-limited");
        return out !== undefined
          ? String(out)
          : {
              toolCall: {
                id: "call-limited",
                input: { prompt: "Do two steps.", target: "limited-worker" },
                name: "agent",
              },
            };
      });
      return openSession({
        model: rootModel.model,
        name: "descendant-budget-root",
        subagents: {
          "limited-worker": {
            description: "Worker with a low session usage limit.",
            limits: { sessionUsage: ({ window }) => window.inputTokens >= 1 },
            model: workerModel.model,
            modelContextWindowTokens: 128_000,
            tools: {
              "complete-step": defineTool({
                description: "Completes one step.",
                execute: async () => ({ step: 1 }),
                inputSchema: z.object({}),
              }),
            },
          },
        },
      });
    };

    const approvedSession = createLimitedSession();
    expect((await approvedSession.send("Run limited worker.")).status).toBe("parked");
    const pending1 = await approvedSession.pending();
    expect(pending1).toHaveLength(1);
    expect(pending1[0]!.request.kind).toBe("budget");
    const resumed = await approvedSession.answer(pending1[0]!.interactionId, {
      optionId: "approve",
    });
    expect(resumed.status).toBe("idle");
    expect(resumed.settledTurn?.output).toContain("LIMITED_WORKER_DONE");
    approvedSession.close();

    const deniedSession = createLimitedSession();
    expect((await deniedSession.send("Run limited worker.")).status).toBe("parked");
    const pending2 = await deniedSession.pending();
    expect(pending2).toHaveLength(1);
    expect(pending2[0]!.request.kind).toBe("budget");
    await deniedSession.answer(pending2[0]!.interactionId, { optionId: "deny" });
    const afterStop = await deniedSession.send("Root still works.");
    expect(afterStop.status).toBe("idle");
    expect(afterStop.settledTurn?.output).toBe("ROOT_OK:Root still works.");
    deniedSession.close();
  });
});
