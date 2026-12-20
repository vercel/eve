import { describe, expect, it } from "vitest";
import { z } from "zod";

import { buildAgentStack } from "#compiler/stack/agent-plan.js";
import {
  createTask,
  defaultBackgroundTasksPort,
  readTaskTable,
  writeTaskTable,
} from "#execution/core/background-tasks.js";
import { structuredOutputHarness } from "#execution/core/structured-output-harness.js";
import { createBackgroundTasksHarness } from "#execution/tasks/harness.js";
import { TASKS_NOTE_LABEL } from "#execution/tasks/render.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import {
  createInitialSessionRecord,
  parseSessionRecord,
  sessionStorageKey,
} from "#hosts/fenced/session-record.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import {
  defineHarness,
  type Harness,
  type HarnessTasksSnapshot,
} from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

async function seedSessionRecord(store: SessionStorage, sessionId: string, toolName: string) {
  const created = createTask(readTaskTable(undefined), {
    callId: "call_bg_1",
    kind: "tool",
    name: toolName,
    resumable: false,
    turnId: "turn_0",
  });
  const initial = writeTaskTable(createInitialSessionRecord(sessionId, 0), created.table);
  await store.cas(sessionStorageKey(sessionId), null, JSON.stringify(initial));
  return created;
}

function createAgentPlanStack(harness?: Harness) {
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
  it("populates read-only ctx.tasks in instructions, request, and next, and guards structuredOutputHarness while tasks are working", async () => {
    const store = memory();
    const sessionId = "tasks-snapshot-1";
    const created = createTask(readTaskTable(undefined), {
      callId: "call_bg_1",
      kind: "tool",
      name: "research",
      resumable: false,
      turnId: "turn_0",
    });
    const initial = writeTaskTable(createInitialSessionRecord(sessionId, 0), created.table);
    await store.cas(sessionStorageKey(sessionId), null, JSON.stringify(initial));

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
      call(ctx, below) {
        seenInCall.push(ctx.tasks);
        return below();
      },
      instructions(ctx, below) {
        seenInInstructions.push(ctx.tasks);
        return below();
      },
      next(ctx, below) {
        seenInNext.push(ctx.tasks);
        return below();
      },
      request(ctx, below) {
        seenInRequest.push(ctx.tasks);
        return below();
      },
    });

    const scripted = createScriptedModel(["Working on it..."]);
    const session = createCoreSession({
      agent: {
        harness: defineHarness({ use: [observer, structuredOutputHarness(schema)] }),
        model: scripted.model,
        name: "tasks-observer",
      },
      hostPorts: { host: { backgroundTasks: defaultBackgroundTasksPort } },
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
        if (ctx.purpose === "turn" && ctx.tasks !== undefined) {
          const line =
            ctx.tasks.working.length === 0
              ? "CUSTOM_STATUS: all jobs done"
              : `CUSTOM_STATUS: ${ctx.tasks.working.map((t) => `${t.tool}#${t.id}`).join(",")}`;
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
      hostPorts: { host: { backgroundTasks: defaultBackgroundTasksPort } },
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
      const settled = writeTaskTable(record, {
        tasks: readTaskTable(record.state).tasks.map((task) => ({
          ...task,
          calls: [],
          results: [{ output: { ok: true }, status: "completed" as const }],
        })),
      });
      await store.cas(sessionStorageKey(sessionId), saved!.version, JSON.stringify(settled));

      const turn2 = await session.send("Finish up");
      expect(turn2.exit).toMatchObject({ kind: "settled" });
      const call2Tools = (scripted.calls[1]?.tools ?? []).map((t) => t.name);
      expect(call2Tools).toContain(TASK_WAIT_TOOL_NAME);
      expect(call2Tools).toContain(TASK_CANCEL_TOOL_NAME);

      const call2Prompt = promptText(scripted.calls[1]?.prompt ?? []);
      expect(call2Prompt).toContain("CUSTOM_STATUS: all jobs done");
      expect(call2Prompt).toContain("<task_result");
    } finally {
      session.close();
    }
  });

  it("drops backgroundTasksHarness and workspaceHarness under extends: false while keeping durable takeTaskResults intact", async () => {
    const store = memory();
    const sessionId = "tasks-naked-floor";
    const created = createTask(readTaskTable(undefined), {
      callId: "call_done_1",
      kind: "tool",
      name: "lookup",
      resumable: false,
      turnId: "turn_0",
    });
    const completedTable = {
      tasks: created.table.tasks.map((t) => ({
        ...t,
        calls: [],
        results: [{ output: { answer: 42 }, status: "completed" as const }],
      })),
    };
    const initial = writeTaskTable(createInitialSessionRecord(sessionId, 0), completedTable);
    await store.cas(sessionStorageKey(sessionId), null, JSON.stringify(initial));

    const defaultStack = defaultTasksHarnessStack();
    const nakedStack = createAgentPlanStack(defineHarness({ extends: false }));
    expect(defaultStack.layers.length).toBeGreaterThan(nakedStack.layers.length);
    expect(nakedStack.naked).toBe(true);

    const scripted = createScriptedModel(["Got 42."]);
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({ extends: false }),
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
      hostPorts: { host: { backgroundTasks: defaultBackgroundTasksPort } },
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
      expect(sentPrompt).toContain("<task_result");
      expect(sentPrompt).toContain("42");
      expect(sentPrompt).not.toContain(TASKS_NOTE_LABEL);
    } finally {
      session.close();
    }
  });
});
