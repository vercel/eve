// @linux-only: cross-deployment handoff task retirement on Workflow; compiled from memory
import { afterEach, expect, it, vi } from "vitest";
import { MockLanguageModelV4 } from "ai/test";

import { defineAgent } from "#definitions/authoring/agent.js";
import { defineDynamic } from "#definitions/authoring/model.js";
import {
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#execution/session-inbox/address.js";
import { TASKS_NOTE_LABEL } from "#execution/tasks/render.js";
import { getWorld, resumeHook } from "#hosts/workflow/runtime/runtime.js";
import { workflowToolRunWorkflowReference } from "#hosts/workflow/runtime/workflow-references.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime/workflow-runtime.js";
import { workflowEntry } from "#hosts/workflow/session/entry.js";
import { UNKNOWN_TASK_CODE } from "#protocol/task-tools.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { buildSerializedContext, handoffFollowUp } from "#testing/entry-test-helpers.js";
import { captureTurnEvents } from "#testing/events.js";
import { captureConsoleOutput, workflowSdkNotice } from "#testing/log-records.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallsStreamResult } from "#testing/approval-resume.js";
import { waitForParkedTurnStep } from "#testing/session-test-helpers.js";
import { startSessionOwner, waitForHookOwner } from "#testing/workflow-test-helpers.js";
import { echoServeWorkflow } from "#testing/workflow-tool-fixtures.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

vi.setConfig({ testTimeout: 60_000 });

afterEach(() => vi.restoreAllMocks());

type StreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;
type PromptMessage = Parameters<MockLanguageModelV4["doStream"]>[0]["prompt"][number];

function latestTasksNote(prompt: readonly PromptMessage[]): string | undefined {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const message = prompt[i]!;
    if (message.role !== "user" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "text" && part.text.startsWith(TASKS_NOTE_LABEL)) return part.text;
    }
  }
  return undefined;
}

function scriptedAgent(
  script: (prompt: string, firstUser: string, rawPrompt: readonly PromptMessage[]) => StreamResult,
) {
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async ({ prompt }) =>
        script(
          JSON.stringify(prompt),
          JSON.stringify(prompt.find((message) => message.role === "user")?.content ?? ""),
          prompt,
        ),
      modelId: "scripted",
      provider: "eve-test",
    }),
  );
  return {
    definition: defineAgent({
      model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
    }),
  };
}

function notesServeTool() {
  return defineWorkflowTool({
    description: "Keep session notes across calls.",
    inputSchema: {
      properties: { text: { type: "string" } },
      required: ["text"],
      type: "object",
    },
    serve: echoServeWorkflow,
  });
}

async function workflowToolRunIds(): Promise<string[]> {
  const runs = await (
    await getWorld()
  ).runs.list({
    pagination: { limit: 100 },
    workflowName: workflowToolRunWorkflowReference.workflowId,
  });
  return runs.data.map((run) => run.runId);
}

it("retires idle agent and serve tasks on a cross-deployment delivery handoff", async () => {
  const output = captureConsoleOutput();
  let turn1FinalTasksNote: string | undefined;
  let turn2FirstTasksNote: string | undefined;
  let agentTaskId = "";
  let notesTaskId = "";
  const runtime = await createTestRuntime({
    agent: {
      ...scriptedAgent((prompt, firstUser, rawPrompt) => {
        if (firstUser.includes("CHILD:")) return textStreamResult("Brief ready.");
        if (prompt.includes("Bob asks to continue.")) {
          if (!prompt.includes("call_agent_followup")) {
            turn2FirstTasksNote = latestTasksNote(rawPrompt);
            return toolCallsStreamResult([
              {
                input: JSON.stringify({ message: "CHILD: second pass", taskId: agentTaskId }),
                toolCallId: "call_agent_followup",
                toolName: "agent",
              },
              {
                input: JSON.stringify({ taskId: notesTaskId, text: "second" }),
                toolCallId: "call_notes_followup",
                toolName: "notes",
              },
            ]);
          }
          return textStreamResult("Both old tasks were unavailable.");
        }
        if (!prompt.includes("call_agent_1")) {
          return toolCallsStreamResult([
            {
              input: JSON.stringify({ message: "CHILD: prepare brief" }),
              toolCallId: "call_agent_1",
              toolName: "agent",
            },
            {
              input: JSON.stringify({ text: "initial" }),
              toolCallId: "call_notes_1",
              toolName: "notes",
            },
          ]);
        }
        turn1FinalTasksNote = latestTasksNote(rawPrompt);
        return textStreamResult("Turn 1 done.");
      }),
      name: "handoff-retire-delivery",
    },
    tools: { notes: notesServeTool() },
  });

  await runtime.run(async () => {
    const earlierRuns = await workflowToolRunIds();
    const world = await getWorld();
    const anchor = await startSessionOwner(workflowEntry, [
      {
        input: { message: "Alice starts background helpers." },
        kind: "initial",
        ownerDeploymentId: "dpl_a",
        serializedContext: buildSerializedContext({
          acceptedDeploymentId: "dpl_a",
          channelKind: "http",
        }),
        sessionTimeoutMs: false,
      },
    ]);
    const stream = captureTurnEvents(anchor);
    const workflowRuntime = createWorkflowRuntime({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    try {
      const turn1 = await stream.nextTurn();
      await waitForParkedTurnStep(anchor.runId);
      const started = turn1.filter((event) => event.type === "task.started");
      agentTaskId = started.find((event) => event.data.name === "agent")!.data.taskId;
      notesTaskId = started.find((event) => event.data.name === "notes")!.data.taskId;
      const childSessionId = turn1.find((event) => event.type === "child.opened")!.data.sessionId;
      const taskRuns = (await workflowToolRunIds()).filter((id) => !earlierRuns.includes(id));
      expect(taskRuns).toHaveLength(2);
      expect(turn1.filter((event) => event.type === "task.ended")).toEqual([]);

      await workflowRuntime.dispatchSession({
        command: handoffFollowUp("dpl_b", "Bob asks to continue.", "delivery-b"),
        sessionId: anchor.runId,
      });
      const turn2 = await stream.nextTurn();

      const inboxToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
      expect((await waitForHookOwner(inboxToken)).runId).not.toBe(anchor.runId);

      const ended = turn2.filter((event) => event.type === "task.ended");
      expect(ended).toHaveLength(2);
      expect(ended.map((event) => event.data)).toEqual(
        expect.arrayContaining([
          { outcome: "cancelled", reason: "deployment-handoff", taskId: agentTaskId },
          { outcome: "cancelled", reason: "deployment-handoff", taskId: notesTaskId },
        ]),
      );

      expect(turn1FinalTasksNote).toContain(`<task id="${agentTaskId}" tool="agent"/>`);
      expect(turn1FinalTasksNote).toContain(`<task id="${notesTaskId}" tool="notes"/>`);
      expect(turn2FirstTasksNote).toBe("[Tasks]\n<tasks>\n</tasks>");

      const followUpSettlements = turn2.filter(
        (event) =>
          event.type === "call.settled" &&
          (event.data.callId === "call_agent_followup" ||
            event.data.callId === "call_notes_followup"),
      );
      expect(followUpSettlements).toHaveLength(2);
      for (const settled of followUpSettlements) {
        expect(settled.data).toMatchObject({
          error: expect.objectContaining({ code: UNKNOWN_TASK_CODE }),
          outcome: "rejected",
        });
      }

      await vi.waitFor(async () => {
        for (const runId of [...taskRuns, childSessionId]) {
          expect((await world.runs.get(runId)).status).not.toBe("running");
        }
      });
    } finally {
      stream.dispose();
      await anchor.cancel().catch(() => {});
    }
  });
  expect(output.unexpected(workflowSdkNotice.unpinnedDelivery)).toEqual([]);
});

it("retires idle resumable tasks on a cross-deployment prewarm handoff", async () => {
  const output = captureConsoleOutput();
  const runtime = await createTestRuntime({
    agent: {
      ...scriptedAgent((prompt, firstUser) => {
        if (firstUser.includes("CHILD:")) return textStreamResult("Research complete.");
        if (!prompt.includes("call_agent_1")) {
          return toolCallsStreamResult([
            {
              input: JSON.stringify({ message: "CHILD: gather notes" }),
              toolCallId: "call_agent_1",
              toolName: "agent",
            },
          ]);
        }
        return textStreamResult("Notes gathered.");
      }),
      name: "handoff-retire-prewarm",
    },
  });

  await runtime.run(async () => {
    const earlierRuns = await workflowToolRunIds();
    const world = await getWorld();
    const anchor = await startSessionOwner(workflowEntry, [
      {
        input: { message: "Alice starts a research helper." },
        kind: "initial",
        ownerDeploymentId: "dpl_a",
        serializedContext: buildSerializedContext({
          acceptedDeploymentId: "dpl_a",
          channelKind: "http",
        }),
        sessionTimeoutMs: false,
      },
    ]);
    const stream = captureTurnEvents(anchor);
    const inboxToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
    try {
      const turn1 = await stream.nextTurn();
      await waitForParkedTurnStep(anchor.runId);
      const taskId = turn1.find((event) => event.type === "task.started")!.data.taskId;
      const childSessionId = turn1.find((event) => event.type === "child.opened")!.data.sessionId;
      const taskRuns = (await workflowToolRunIds()).filter((id) => !earlierRuns.includes(id));
      expect(taskRuns).toHaveLength(1);

      await resumeHook(inboxToken, {
        expectedOwnerRunId: anchor.runId,
        kind: "session-prewarm",
        targetDeploymentId: "dpl_b",
      });

      const prewarmEvents = await stream.nextUntil((event) => event.type === "task.ended");
      expect((await waitForHookOwner(inboxToken)).runId).not.toBe(anchor.runId);
      expect(prewarmEvents.find((event) => event.type === "task.ended")?.data).toEqual({
        outcome: "cancelled",
        reason: "deployment-handoff",
        taskId,
      });

      await vi.waitFor(async () => {
        for (const runId of [...taskRuns, childSessionId]) {
          expect((await world.runs.get(runId)).status).not.toBe("running");
        }
      });
    } finally {
      stream.dispose();
      await anchor.cancel().catch(() => {});
    }
  });
  expect(output.unexpected(workflowSdkNotice.unpinnedDelivery)).toEqual([]);
});

it("keeps idle resumable tasks alive across a same-deployment compaction handoff", async () => {
  const output = captureConsoleOutput();
  let agentTaskId = "";
  let notesTaskId = "";
  const runtime = await createTestRuntime({
    agent: {
      ...scriptedAgent((prompt, firstUser) => {
        if (firstUser.includes("CHILD:")) {
          return textStreamResult(
            prompt.includes("CHILD: second pass") ? "Child remembered pass 1." : "Pass 1 ready.",
          );
        }
        if (prompt.includes("Bob continues after compaction.")) {
          if (!prompt.includes("call_agent_2")) {
            return toolCallsStreamResult([
              {
                input: JSON.stringify({ message: "CHILD: second pass", taskId: agentTaskId }),
                toolCallId: "call_agent_2",
                toolName: "agent",
              },
              {
                input: JSON.stringify({ taskId: notesTaskId, text: "second" }),
                toolCallId: "call_notes_2",
                toolName: "notes",
              },
            ]);
          }
          return textStreamResult("Continued both tasks after compaction.");
        }
        if (!prompt.includes("call_agent_1")) {
          return toolCallsStreamResult([
            {
              input: JSON.stringify({ message: "CHILD: first pass" }),
              toolCallId: "call_agent_1",
              toolName: "agent",
            },
            {
              input: JSON.stringify({ text: "first" }),
              toolCallId: "call_notes_1",
              toolName: "notes",
            },
          ]);
        }
        return textStreamResult("Turn 1 done.");
      }),
      name: "handoff-compaction-keep-idle",
    },
    tools: { notes: notesServeTool() },
  });

  await runtime.run(async () => {
    const anchor = await startSessionOwner(workflowEntry, [
      {
        input: { message: "Alice starts helpers before compaction." },
        kind: "initial",
        ownerDeploymentId: "dpl_a",
        serializedContext: buildSerializedContext({
          acceptedDeploymentId: "dpl_a",
          channelKind: "http",
        }),
        sessionTimeoutMs: false,
      },
    ]);
    const stream = captureTurnEvents(anchor);
    const workflowRuntime = createWorkflowRuntime({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    try {
      const turn1 = await stream.nextTurn();
      await waitForParkedTurnStep(anchor.runId);
      const started = turn1.filter((event) => event.type === "task.started");
      agentTaskId = started.find((event) => event.data.name === "agent")!.data.taskId;
      notesTaskId = started.find((event) => event.data.name === "notes")!.data.taskId;

      await workflowRuntime.dispatchSession({
        command: { deliveryId: "compact-delivery", kind: "compact" },
        sessionId: anchor.runId,
      });
      const compactionEvents = await stream.nextUntil((event) => event.type === "context.settled");
      const inboxToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
      await vi.waitFor(async () => {
        expect((await waitForHookOwner(inboxToken)).runId).not.toBe(anchor.runId);
      });
      expect(compactionEvents.filter((event) => event.type === "task.ended")).toEqual([]);

      await workflowRuntime.dispatchSession({
        command: handoffFollowUp("dpl_a", "Bob continues after compaction.", "delivery-after"),
        sessionId: anchor.runId,
      });
      const turn2 = await stream.nextTurn();
      expect(turn2.filter((event) => event.type === "task.ended")).toEqual([]);
      expect(turn2.filter((event) => event.type === "child.opened")).toEqual([]);
      expect(
        turn2.find((event) => event.type === "call.settled" && event.data.callId === "call_agent_2")
          ?.data,
      ).toMatchObject({ outcome: "completed", output: "Child remembered pass 1." });
      expect(
        turn2.find((event) => event.type === "call.settled" && event.data.callId === "call_notes_2")
          ?.data,
      ).toMatchObject({ outcome: "completed", output: { count: 2, text: "second" } });
    } finally {
      stream.dispose();
      await anchor.cancel().catch(() => {});
    }
  });
  expect(output.unexpected(workflowSdkNotice.unpinnedDelivery)).toEqual([]);
});
