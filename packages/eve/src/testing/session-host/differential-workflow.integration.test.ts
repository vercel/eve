// @linux-only: 5-way core trajectory oracle and 2-way local === workflow host-feature oracle
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import type { Runtime } from "#channel/types.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineDynamic } from "#dynamic/definition.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import {
  emptySessionView,
  foldEvents,
  openInteractions,
} from "#protocol/session-projection/public-view.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";
import { askQuestion } from "#tools/provided/ask-question.js";

import {
  checkRuntimeLines,
  decideScriptedAction,
  DIFF_SESSION_USAGE_LIMIT,
  generateTrajectory,
  readAllEvents,
  runOnEmbeddedHost,
  runOnFencedHost,
  runOnRuntimeHost,
  type TrajectoryCommand,
} from "./differential-trajectory.js";
import { inProcessHost, workflowHost, type SessionHostKind } from "./host-under-test.js";

async function runOnWorkflowHost(name: string, commands: readonly TrajectoryCommand[]) {
  const toolRuns = { deploy: 0, ping: 0 };
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async (options: LanguageModelV4CallOptions) => {
        const action = decideScriptedAction(options.prompt);
        return action.kind === "text"
          ? textStreamResult(action.text, action.usage)
          : toolCallStreamResult(
              {
                input: JSON.stringify(action.input),
                toolCallId: action.id,
                toolName: action.name,
              },
              action.usage,
            );
      },
      modelId: `diff-wf-${name}`,
      provider: "eve-test",
    }),
  );

  const testRuntime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        experimental: { workflow: { retention: "default" } },
        limits: { sessionUsage: DIFF_SESSION_USAGE_LIMIT },
        model: defineDynamic(() => ({ model, modelContextWindowTokens: 128_000 })),
      }),
      name: `diff-wf-${name}`,
    },
    instructions: "Follow commands.",
    tools: {
      deploy: defineTool({
        approval: always(),
        description: "Deploy release.",
        execute: async ({ id }: { readonly id: string }) => {
          toolRuns.deploy += 1;
          return { deployed: id, ok: true };
        },
        inputSchema: {
          properties: { id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
      }),
      ping: defineTool({
        description: "Ping target.",
        execute: async ({ id }: { readonly id: string }) => {
          toolRuns.ping += 1;
          return { ok: true, pinged: id };
        },
        inputSchema: {
          properties: { id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
      }),
    },
  });

  return await testRuntime.run(async () => {
    const host = await workflowHost.make();
    try {
      return await runOnRuntimeHost(host.runtime, `diff-wf:${name}`, commands, toolRuns, () =>
        host.settled(),
      );
    } finally {
      await host.dispose();
    }
  });
}

interface HostFeatureSummary {
  readonly completedTurns: number;
  readonly failedTurns: number;
  readonly interactionKinds: readonly string[];
  readonly interactionOutcomes: readonly string[];
  readonly openInteractions: number;
  readonly replies: readonly string[];
  readonly shipRuns: number;
  readonly streamViolations: readonly string[];
  readonly workerRuns: number;
}

async function waitForOpenInteraction(
  runtime: Runtime,
  sessionId: string,
  settle: () => Promise<void>,
) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const events = await readAllEvents(runtime, sessionId);
    const open = openInteractions(foldEvents(emptySessionView(), events));
    if (open.length > 0) return open[0]!;
    if (Date.now() >= deadline) {
      throw new Error(`Expected an open interaction on session ${sessionId}.`);
    }
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function runHostFeatureTrajectory(
  hostKind: SessionHostKind,
  label: string,
): Promise<HostFeatureSummary> {
  let shipRuns = 0;
  let workerRuns = 0;
  let releaseBgWorker!: () => void;
  const bgWorkerGate = new Promise<void>((resolve) => {
    releaseBgWorker = resolve;
  });

  const parentModel = markMockModel(
    new MockLanguageModelV4({
      doStream: async (options: LanguageModelV4CallOptions) => {
        const promptText = JSON.stringify(options.prompt);
        let latestUserIndex = -1;
        for (let i = options.prompt.length - 1; i >= 0; i -= 1) {
          if (options.prompt[i]!.role === "user") {
            latestUserIndex = i;
            break;
          }
        }
        const latestUser =
          latestUserIndex >= 0 ? JSON.stringify(options.prompt[latestUserIndex]!.content) : "";
        const tail = options.prompt.slice(latestUserIndex + 1);
        const tailText = JSON.stringify(tail);

        const workerTool = (options.tools ?? []).find((t) => t.name === "worker");
        const usesPromptSchema =
          workerTool !== undefined &&
          "inputSchema" in workerTool &&
          JSON.stringify(workerTool.inputSchema).includes('"prompt"');
        const subagentInput = (text: string, background?: boolean) =>
          usesPromptSchema
            ? background
              ? { background: true, prompt: text }
              : { prompt: text }
            : { message: text };

        if (
          promptText.includes("shipped-relayed-ok") &&
          !promptText.includes("relayed-hitl-done:")
        ) {
          return textStreamResult("relayed-hitl-done:shipped-relayed-ok");
        }
        if (promptText.includes("worker-bg-ok") && !promptText.includes("bg-sub-collected:")) {
          return textStreamResult("bg-sub-collected:worker-bg-ok");
        }
        if (promptText.includes("worker-sync-ok") && !promptText.includes("sync-sub-done:")) {
          return textStreamResult("sync-sub-done:worker-sync-ok");
        }
        if (promptText.includes("worker-call-bg") && !promptText.includes("bg-sub-launched")) {
          releaseBgWorker();
          return textStreamResult("bg-sub-launched");
        }
        if (
          !usesPromptSchema &&
          promptText.includes("worker-call-sync") &&
          !promptText.includes("wait-sync-1")
        ) {
          return toolCallStreamResult({
            input: JSON.stringify({}),
            toolCallId: "wait-sync-1",
            toolName: "eve__task_wait",
          });
        }
        if (
          !usesPromptSchema &&
          promptText.includes("gated-call-1") &&
          !promptText.includes("wait-gated-1")
        ) {
          return toolCallStreamResult({
            input: JSON.stringify({}),
            toolCallId: "wait-gated-1",
            toolName: "eve__task_wait",
          });
        }

        if (latestUser.includes("feat:ask")) {
          if (tailText.includes("Staging")) {
            return textStreamResult("ask-done:Staging");
          }
          return toolCallStreamResult({
            input: JSON.stringify({
              options: [
                { description: "Deploy to staging.", label: "Staging" },
                { description: "Deploy to production.", label: "Production" },
              ],
              question: "Which environment?",
            }),
            toolCallId: "ask-1",
            toolName: "ask_question",
          });
        }

        if (latestUser.includes("feat:sync-sub")) {
          return toolCallStreamResult({
            input: JSON.stringify(subagentInput("run-sync")),
            toolCallId: "worker-call-sync",
            toolName: "worker",
          });
        }

        if (latestUser.includes("feat:bg-sub")) {
          return toolCallStreamResult({
            input: JSON.stringify(subagentInput("run-bg", true)),
            toolCallId: "worker-call-bg",
            toolName: "worker",
          });
        }

        if (latestUser.includes("feat:collect-bg")) {
          return toolCallStreamResult({
            input: JSON.stringify({}),
            toolCallId: "wait-bg-1",
            toolName: "eve__task_wait",
          });
        }

        if (latestUser.includes("feat:relayed-hitl")) {
          return toolCallStreamResult({
            input: JSON.stringify(subagentInput("ship-now")),
            toolCallId: "gated-call-1",
            toolName: "gated_worker",
          });
        }

        return textStreamResult("parent-fallback");
      },
      modelId: `diff-feat-parent-${label}`,
      provider: "eve-test",
    }),
  );

  const workerModel = markMockModel(
    new MockLanguageModelV4({
      doStream: async (options: LanguageModelV4CallOptions) => {
        const text = JSON.stringify(options.prompt);
        const mode = text.includes("run-bg") ? "bg" : "sync";
        const callId = `report-${mode}`;
        if (text.includes(`"reported":"${mode}"`)) {
          return textStreamResult(`worker-${mode}-ok`);
        }
        return toolCallStreamResult({
          input: JSON.stringify({ tag: mode }),
          toolCallId: callId,
          toolName: "report",
        });
      },
      modelId: `diff-feat-worker-${label}`,
      provider: "eve-test",
    }),
  );

  const gatedWorkerModel = markMockModel(
    new MockLanguageModelV4({
      doStream: async (options: LanguageModelV4CallOptions) => {
        const text = JSON.stringify(options.prompt);
        if (text.includes('"shipped":true')) {
          return textStreamResult("shipped-relayed-ok");
        }
        return toolCallStreamResult({
          input: JSON.stringify({ release: "v1" }),
          toolCallId: "ship-1",
          toolName: "ship",
        });
      },
      modelId: `diff-feat-gated-${label}`,
      provider: "eve-test",
    }),
  );

  const testRuntime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        experimental: { workflow: { retention: "default" } },
        model: defineDynamic(() => ({ model: parentModel, modelContextWindowTokens: 128_000 })),
      }),
      name: `diff-feat-${label}`,
    },
    instructions: "Coordinate questions and subagents.",
    subagents: {
      gated_worker: {
        kind: "local",
        spec: {
          description: "Ships a release with approval.",
          instructions: "Ship the release.",
          model: defineDynamic(() => ({
            model: gatedWorkerModel,
            modelContextWindowTokens: 128_000,
          })),
          tools: {
            ship: defineTool({
              approval: always(),
              description: "Ship release.",
              execute: async ({ release }: { readonly release: string }) => {
                shipRuns += 1;
                return { release, shipped: true };
              },
              inputSchema: {
                properties: { release: { type: "string" } },
                required: ["release"],
                type: "object",
              },
            }),
          },
        },
      },
      worker: {
        kind: "local",
        spec: {
          description: "Runs a quick report.",
          instructions: "Report status.",
          model: defineDynamic(() => ({ model: workerModel, modelContextWindowTokens: 128_000 })),
          tools: {
            report: defineTool({
              description: "Record report.",
              execute: async ({ tag }: { readonly tag: string }) => {
                if (tag === "bg") await bgWorkerGate;
                workerRuns += 1;
                return { reported: tag };
              },
              inputSchema: {
                properties: { tag: { type: "string" } },
                required: ["tag"],
                type: "object",
              },
            }),
          },
        },
      },
    },
    tools: {
      ask_question: askQuestion,
    },
  });

  return await testRuntime.run(async () => {
    const host = await hostKind.make();
    try {
      const address = createChannelAddress({
        adapter: { kind: "http" },
        channelName: "diff-feat",
        continuationToken: `diff-feat:${label}`,
        runtime: host.runtime,
      });

      const askTurn = await (await address.send("feat:ask", { auth: null })).result();
      const sessionId = askTurn.sessionId;
      const askInteraction = await waitForOpenInteraction(host.runtime, sessionId, () =>
        host.settled(),
      );
      await (
        await address.respond(
          [{ interactionId: askInteraction.interactionId, optionId: "Staging" }],
          { auth: null },
        )
      ).result();

      await (await address.send("feat:sync-sub", { auth: null })).result();
      await host.settled();

      await (await address.send("feat:bg-sub", { auth: null })).result();
      await host.settled();
      if (host.name === "in-process") {
        await (await address.send("feat:collect-bg", { auth: null })).result();
        await host.settled();
      }

      await (await address.send("feat:relayed-hitl", { auth: null })).result();
      const relayedInteraction = await waitForOpenInteraction(host.runtime, sessionId, () =>
        host.settled(),
      );
      await (
        await address.respond(
          [{ interactionId: relayedInteraction.interactionId, optionId: "approve" }],
          { auth: null },
        )
      ).result();
      await host.settled();

      await address.end({ auth: null });
      await host.settled();

      const [events, streamViolations] = await Promise.all([
        readAllEvents(host.runtime, sessionId),
        checkRuntimeLines(host.runtime, sessionId),
      ]);
      const view = foldEvents(emptySessionView(), events);
      let completedTurns = 0;
      let failedTurns = 0;
      const interactionKinds: string[] = [];
      const interactionOutcomes: string[] = [];
      const replies: string[] = [];
      for (const event of events) {
        if (event.type === "turn.settled") {
          if (event.data.outcome === "completed") completedTurns += 1;
          else if (event.data.outcome === "failed") failedTurns += 1;
        } else if (event.type === "interaction.opened") {
          interactionKinds.push(event.data.request.kind);
        } else if (event.type === "interaction.settled") {
          interactionOutcomes.push(event.data.outcome);
        } else if (
          event.type === "content.completed" &&
          event.data.kind === "text" &&
          event.data.phase === "reply" &&
          typeof event.data.value === "string"
        ) {
          replies.push(event.data.value);
        }
      }

      return {
        completedTurns,
        failedTurns,
        interactionKinds,
        interactionOutcomes,
        openInteractions: openInteractions(view).length,
        replies,
        shipRuns,
        streamViolations,
        workerRuns,
      };
    } finally {
      await host.dispose();
    }
  });
}

describe("4-way differential trajectory oracle: fenced(memory) === fenced(sqlite) === embedded === workflow", () => {
  it("produces identical projected outcomes across all four hosts on cancel, follow-up while held, compact, budget, clear, and end trajectories", async () => {
    const trajectories: ReadonlyArray<readonly [string, readonly TrajectoryCommand[]]> = [
      [
        "cancel-withdraw-compact-budget-end",
        [
          { kind: "send", mode: "tool" },
          { kind: "send", mode: "approval" },
          { kind: "cancel" },
          { kind: "send", mode: "approval" },
          { kind: "withdraw-approval" },
          { kind: "compact" },
          { kind: "send", mode: "budget" },
          { kind: "send", mode: "text" },
          { decision: "approve", kind: "answer" },
          { kind: "send", mode: "budget" },
          { kind: "send", mode: "text" },
          { decision: "deny", kind: "answer" },
          { kind: "end" },
        ],
      ],
      ["seeded-1", generateTrajectory(20_262_001, 6)],
      ["seeded-2", generateTrajectory(20_262_002, 6)],
    ];

    for (const [label, commands] of trajectories) {
      const [fencedMem, fencedSqlite, embedded, workflow] = await Promise.all([
        runOnFencedHost(commands, { storage: "memory" }),
        runOnFencedHost(commands, { storage: "sqlite" }),
        runOnEmbeddedHost(commands),
        runOnWorkflowHost(label, commands),
      ]);
      expect(fencedSqlite, `fenced(sqlite) vs fenced(memory) (${label})`).toEqual(fencedMem);
      expect(embedded, `embedded vs fenced(memory) (${label})`).toEqual(fencedMem);
      expect(workflow, `workflow vs fenced(memory) (${label})`).toEqual(fencedMem);
      expect(workflow.streamViolations).toEqual([]);
    }
  }, 120_000);
});

describe("2-way host-feature differential oracle: embedded === workflow", () => {
  it("matches across askQuestion, sync subagent, background subagent, and relayed subagent HITL", async () => {
    const local = await runHostFeatureTrajectory(inProcessHost, "local");
    const workflow = await runHostFeatureTrajectory(workflowHost, "workflow");

    expect(local.streamViolations).toEqual([]);
    expect(workflow.streamViolations).toEqual([]);
    expect(local.openInteractions).toBe(0);
    expect(local.shipRuns).toBe(1);
    expect(local.workerRuns).toBe(2);
    expect(local.interactionKinds).toEqual(["question", "approval"]);
    expect(local.interactionOutcomes).toEqual(["accepted", "accepted"]);
    expect(local.replies).toContain("ask-done:Staging");
    expect(local.replies).toContain("sync-sub-done:worker-sync-ok");
    expect(local.replies).toContain("bg-sub-launched");
    expect(local.replies).toContain("bg-sub-collected:worker-bg-ok");
    expect(local.replies).toContain("relayed-hitl-done:shipped-relayed-ok");
    expect(local.completedTurns).toBe(5);
    expect(workflow.completedTurns).toBe(4);
    expect({ ...workflow, completedTurns: local.completedTurns }).toEqual(local);
  }, 120_000);
});
