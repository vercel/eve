import { describe, expect, it } from "vitest";
import { z } from "zod";

import { buildAgentStack } from "#compiler/stack/agent-plan.js";
import { createStructuredOutputHarness } from "#execution/core/structured-output-harness.js";
import { createBackgroundTasksHarness } from "#execution/tasks/harness.js";
import { TASKS_NOTE_LABEL } from "#execution/tasks/render.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { createResumableToolDriver } from "#hosts/fenced/durable-tools.js";
import { saveTransition, sessionView } from "#harness/session-machine/commit.js";
import { endContinuation, saveContinuations } from "#harness/session-machine/transitions.js";
import { storedProjection } from "#harness/session-machine/view.js";
import {
  createInitialSessionRecord,
  parseSessionRecord,
  sessionStorageKey,
} from "#hosts/fenced/session-record.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import {
  defineHarness,
  type HarnessMount,
  type HarnessTasksSnapshot,
} from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

async function seedSessionRecord(store: SessionStorage, sessionId: string, toolName: string) {
  const taskId = `${toolName}-task-1`;
  const base = createInitialSessionRecord(sessionId, 0);
  const initial = saveTransition(
    base as never,
    saveContinuations(sessionView(storedProjection(base.state), base.state), [
      {
        callId: taskId,
        detached: true,
        kind: "builtin-durable",
        onSteer: "keep",
        state: { toolName },
        task: {
          holdsTurn: true,
          status: "working",
          taskId,
          taskKind: "tool",
          toolName,
          waitingOn: "hook",
        },
        version: 1,
        waiting: { hookTokens: [`eve:task:${sessionId}:${taskId}`] },
      },
    ]),
  );
  await store.cas(sessionStorageKey(sessionId), null, JSON.stringify(initial));
  return { taskId };
}

function createAgentPlanStack(harness?: HarnessMount) {
  return buildAgentStack({
    connections: { dynamic: [] },
    ...(harness !== undefined && { harness }),
    hooks: [],
    instructions: { dynamic: [] },
    memory: [],
    model: { layers: [] },
    sandboxProvider: "default",
    schedules: [],
    skills: { dynamic: [] },
    subagents: [],
    tools: { dynamic: [] },
    workspaceSpec: { rootEntries: ["README.md"] },
  });
}

function defaultTasksHarnessStack() {
  return createAgentPlanStack();
}

function promptText(prompt: readonly { readonly content?: unknown }[]): string {
  return JSON.stringify(prompt);
}

describe("ctx.tasks & backgroundTasksHarness", () => {
  it("populates read-only ctx.tasks in instructions, request, and next, and guards createStructuredOutputHarness while tasks are working", async () => {
    const store = memory();
    const sessionId = "tasks-snapshot-1";
    const created = await seedSessionRecord(store, sessionId, "research");

    const seenInInstructions: (HarnessTasksSnapshot | undefined)[] = [];
    const seenInRequest: (HarnessTasksSnapshot | undefined)[] = [];
    const seenInCall: (HarnessTasksSnapshot | undefined)[] = [];
    const seenInNext: (HarnessTasksSnapshot | undefined)[] = [];

    const schema = {
      additionalProperties: false,
      properties: { summary: { type: "string" } },
      required: ["summary"],
      type: "object",
    } as const;

    const observer = defineHarness({
      async call(ctx, below) {
        seenInCall.push(await ctx.getTasks());
        return below();
      },
      async instructions(ctx, below) {
        seenInInstructions.push(await ctx.getTasks());
        return below();
      },
      async next(ctx, below) {
        seenInNext.push(await ctx.getTasks());
        return below();
      },
      async request(ctx, below) {
        seenInRequest.push(await ctx.getTasks());
        return below();
      },
    });

    const scripted = createScriptedModel(["Working on it..."]);
    const session = createCoreSession({
      agent: {
        harness: defineHarness({ use: [observer, createStructuredOutputHarness(schema)] }),
        model: scripted.model,
        name: "tasks-observer",
      },
      continuations: [createResumableToolDriver({})],
      sessionId,
      storage: store,
    });

    try {
      const result = await session.send("Summarize findings");
      expect(result.exit).toMatchObject({
        hold: { kind: "tasks", taskIds: [created.taskId] },
        kind: "waiting",
      });
      expect(seenInInstructions[0]?.working).toEqual([
        { id: created.taskId, status: "working", tool: "research" },
      ]);
      expect(seenInRequest[0]?.working).toEqual([
        { id: created.taskId, status: "working", tool: "research" },
      ]);
      expect(seenInCall[0]?.working).toEqual([
        { id: created.taskId, status: "working", tool: "research" },
      ]);
      expect(seenInNext[0]?.working).toEqual([
        { id: created.taskId, status: "working", tool: "research" },
      ]);
      expect(seenInRequest[0]?.pendingResults).toBe(0);
    } finally {
      session.close();
    }
  });

  it("offers sticky eve__task_wait/eve__task_cancel via call() defineState and lets a custom narrator replace [Tasks]", async () => {
    const store = memory();
    const sessionId = "tasks-sticky-narrator";
    const created = await seedSessionRecord(store, sessionId, "research");

    const tasksHarness = createBackgroundTasksHarness({
      stickyStateKey: "tasks-test/sticky-narrator",
    });
    const customNarrator = defineHarness({
      async request(ctx, below) {
        const req = await below();
        const tasks = ctx.purpose === "turn" ? await ctx.getTasks() : undefined;
        if (tasks !== undefined) {
          const line =
            tasks.working.length === 0
              ? "CUSTOM_STATUS: all jobs done"
              : `CUSTOM_STATUS: ${tasks.working.map((t) => `${t.tool}#${t.id}`).join(",")}`;
          ctx.announce({
            initial: "",
            key: "eve.tasks.status",
            kind: "context.state",
            render: () => line,
            value: line,
          });
        }
        return req;
      },
    });

    const scripted = createScriptedModel(["Still running.", "All done now."]);
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({ use: [customNarrator, tasksHarness] }),
        model: scripted.model,
        name: "narrator-agent",
      },
      continuations: [createResumableToolDriver({})],
      sessionId,
      storage: store,
    });

    try {
      const turn1 = await session.send("Check status");
      expect(turn1.exit).toMatchObject({ kind: "waiting" });
      const call1Tools = (scripted.calls[0]?.tools ?? []).map((t) => t.name);
      expect(call1Tools).toContain(TASK_WAIT_TOOL_NAME);
      expect(call1Tools).toContain(TASK_CANCEL_TOOL_NAME);

      const call1Prompt = promptText(scripted.calls[0]?.prompt ?? []);
      expect(call1Prompt).toContain(`CUSTOM_STATUS: research#${created.taskId}`);
      expect(call1Prompt).not.toContain(TASKS_NOTE_LABEL);

      const saved = await store.get(sessionStorageKey(sessionId));
      const record = parseSessionRecord(saved!.value);
      const settled = saveTransition(
        record as never,
        endContinuation(
          sessionView(storedProjection(record.state), record.state),
          created.taskId,
          "completed",
        ),
      );
      await store.cas(sessionStorageKey(sessionId), saved!.version, JSON.stringify(settled));

      const turn2 = await session.send("Finish up");
      expect(turn2.exit).toMatchObject({ kind: "settled" });
      const call2Tools = (scripted.calls[1]?.tools ?? []).map((t) => t.name);
      expect(call2Tools).toContain(TASK_WAIT_TOOL_NAME);
      expect(call2Tools).toContain(TASK_CANCEL_TOOL_NAME);

      const call2Prompt = promptText(scripted.calls[1]?.prompt ?? []);
      expect(call2Prompt).toContain("CUSTOM_STATUS: all jobs done");
    } finally {
      session.close();
    }
  });

  it("drops backgroundTasksHarness and workspaceHarness under extends: false", async () => {
    const store = memory();
    const sessionId = "tasks-naked-floor";
    const defaultStack = defaultTasksHarnessStack();
    const nakedStack = createAgentPlanStack(false);
    expect(defaultStack.layers.length).toBeGreaterThan(nakedStack.layers.length);
    expect(nakedStack.naked).toBe(true);

    const scripted = createScriptedModel(["Got 42."]);
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: false,
        model: scripted.model,
        name: "naked-task-floor",
        tools: {
          lookup: defineTool({
            description: "Look up answer.",
            execute: () => ({ answer: 42 }),
            inputSchema: z.object({}),
          }),
        },
      },
      sessionId,
      storage: store,
    });

    try {
      const result = await session.send("What was the result?");
      expect(result.exit).toMatchObject({ kind: "settled" });
      const tools = (scripted.calls[0]?.tools ?? []).map((t) => t.name);
      expect(tools).toEqual(["lookup"]);
      expect(tools).not.toContain(TASK_WAIT_TOOL_NAME);
      expect(tools).not.toContain(TASK_CANCEL_TOOL_NAME);
      const sentPrompt = promptText(scripted.calls[0]?.prompt ?? []);
      expect(sentPrompt).not.toContain(TASKS_NOTE_LABEL);
    } finally {
      session.close();
    }
  });
});
