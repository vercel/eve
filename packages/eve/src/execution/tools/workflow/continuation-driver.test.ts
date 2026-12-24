import { jsonSchema, type ModelMessage, type ToolResultPart } from "ai";
import { describe, expect, it, vi } from "vitest";

import { staticToolsLayerFor } from "#compiler/stack/tools.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import type {
  WorkflowRunAddress,
  WorkflowRunsPort,
  WorkflowRunStartRequest,
} from "#context/core-host.js";
import { coreHost } from "#context/core-host.js";
import {
  AuthKey,
  InitiatorAuthKey,
  SessionIdKey,
  SessionKey,
  SteeredByKey,
} from "#context/keys.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { defaultHitlHandlers } from "#execution/hitl/intake.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { createBackgroundTasksHarness } from "#execution/tasks/harness.js";
import {
  MAX_WORKING_TASKS,
  packJsonRecord,
  readWorkflowToolContinuations,
  WORKFLOW_TOOL_CONTINUATION_KIND,
} from "#execution/tools/workflow/continuation-state.js";
import { workflowToolContinuationDriver } from "#execution/tools/workflow/continuation-driver.js";
import type { WorkflowToolRunMessage } from "#execution/tools/workflow/messages.js";
import { saveTransition, sessionView } from "#harness/session-machine/commit.js";
import { writeHitlState } from "#harness/hitl/requests.js";
import { enterSessionProjection, foldPublication } from "#harness/session-machine/current.js";
import { readTurnState, writeTurnState } from "#harness/session-machine/state.js";
import { saveContinuations } from "#harness/session-machine/transitions.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { createFencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { parseSessionRecord, sessionStorageKey } from "#hosts/fenced/session-record.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessSession, HarnessStepInput, StepResult } from "#harness/types.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import {
  defineHarness,
  type HarnessSteerWorkContext,
  type SteerWorkDecision,
} from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { createBareStepRunner } from "#testing/bare-core-session.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { withOpenTurn, withPublished } from "#testing/session-machine.js";
import { defineTool } from "#tools/definition.js";
import { toolOutput } from "#tools/model-output-builders.js";
import { sleep } from "#tools/provided/sleep.js";
import { defineJsonSchema } from "#tools/schema.js";

function createMockWorkflowRunsPort() {
  const started: WorkflowRunStartRequest[] = [];
  const sent: { address: WorkflowRunAddress; command: JsonObject }[] = [];
  const interrupted: WorkflowRunAddress[] = [];
  const stopped: {
    targets: readonly { readonly address: WorkflowRunAddress; readonly ends: boolean }[];
    stop: { readonly kind: "cancel" | "end"; readonly reason: string };
  }[] = [];
  let seq = 0;

  const port: WorkflowRunsPort = {
    async interrupt(address) {
      interrupted.push(address);
    },
    async send(address, command) {
      sent.push({ address, command });
      return true;
    },
    async start(request) {
      started.push(request);
      seq += 1;
      return { hookToken: request.hookToken, runId: `wrun_test_${seq}` };
    },
    async stop(targets, stop) {
      stopped.push({ stop, targets });
    },
  };

  return { interrupted, port, sent, started, stopped };
}

function makeWorkflowTool(
  name: string,
  entryPoint: "execute" | "task" | "serve",
  extra: Partial<HarnessToolDefinition> = {},
): HarnessToolDefinition {
  const workflowId = `workflow//test//${name}`;
  return {
    ...(entryPoint !== "execute" && {
      behavior: {
        availability: [],
        handling: {
          kind: "dispatch",
          target: {
            entryPoint,
            kind: "workflow-tool-call",
            workflowId,
          },
        },
      },
    }),
    description: `${name} tool`,
    inputSchema: jsonSchema({ type: "object" }),
    name,
    workflowId,
    ...extra,
  };
}

function makeAgentServeTool(name: string): HarnessToolDefinition {
  return {
    behavior: {
      availability: [],
      handling: {
        kind: "dispatch",
        target: {
          kind: "subagent-call",
          nodeId: `${name}-node`,
          subagentName: name,
        },
      },
    },
    description: `${name} subagent`,
    inputSchema: jsonSchema({ type: "object" }),
    name,
    workflowId: `workflow//eve//subagent//${name}`,
  };
}

function setupRunner(options: {
  readonly harness?: Parameters<typeof createBareStepRunner>[0]["harness"];
  readonly now?: () => number;
  readonly port: WorkflowRunsPort;
  readonly sessionId?: string;
  readonly tools: readonly HarnessToolDefinition[];
  readonly turns: Parameters<typeof createScriptedModel>[0];
}) {
  const sessionId = options.sessionId ?? "wf-driver-test";
  const scripted = createScriptedModel(options.turns);
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, sessionId);
  ctx.set(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId,
    turn: { id: "turn_0", sequence: 0 },
  });
  const base: HarnessSession = {
    compaction: {},
    continuationToken: `http:${sessionId}`,
    history: [],
    sessionId,
  };
  enterSessionProjection(ctx, base.state);
  const runner = createBareStepRunner({
    agent: { model: { id: scripted.model.modelId } },
    ctx,
    handleEvent: async (pub) => void foldPublication(ctx, pub),
    harness: options.harness ?? [createBackgroundTasksHarness()],
    hostPorts: { host: { workflowRuns: options.port } },
    ...(options.now !== undefined && { now: options.now }),
    resolveModel: async () => scripted.model,
    tools: new Map(options.tools.map((tool) => [tool.name, tool])),
  });
  const step = (session: HarnessSession, input?: HarnessStepInput) =>
    contextStorage.run(ctx, () => {
      enterSessionProjection(ctx, session.state);
      return runner(session, input);
    });
  const drain = async (session: HarnessSession, input?: HarnessStepInput): Promise<StepResult> => {
    let result = await step(session, input);
    while (result.outcome.kind === "continue") result = await step(result.session);
    return result;
  };
  return { base, ctx, drain, scripted, sessionId, step };
}

function wakeInput(hookToken: string, payload: WorkflowToolRunMessage): HarnessStepInput {
  return { continuationWakes: [{ hookToken, payload: packJsonRecord(payload) }] };
}

describe("workflowToolContinuationDriver", () => {
  it("persists starting intent before launching parallel execute calls and deduplicates outcomes", async () => {
    const mock = createMockWorkflowRunsPort();
    const { base, drain, scripted, sessionId, step } = setupRunner({
      port: mock.port,
      tools: [makeWorkflowTool("deploy_a", "execute"), makeWorkflowTool("deploy_b", "execute")],
      turns: [
        {
          toolCalls: [
            { id: "c1", input: { region: "us" }, name: "deploy_a" },
            { id: "c2", input: { region: "eu" }, name: "deploy_b" },
          ],
        },
        "Both regions deployed.",
      ],
    });

    const firstSlice = await step(base, { message: "Deploy both regions." });
    expect(firstSlice.outcome.kind).toBe("continue");
    expect(mock.started).toHaveLength(0);
    expect(
      readWorkflowToolContinuations(firstSlice.session.state).foreground.map((f) => f.state.phase),
    ).toEqual(["starting", "starting"]);

    const launched = await drain(firstSlice.session);
    expect(launched.outcome.kind).toBe("waiting");
    expect(mock.started.map((r) => [r.callId, r.hookToken])).toEqual([
      ["c1", `eve:wf-call:${sessionId}:turn_0:c1`],
      ["c2", `eve:wf-call:${sessionId}:turn_0:c2`],
    ]);

    const outcomeA: WorkflowToolRunMessage = {
      from: {
        callId: "c1",
        input: { region: "us" },
        runId: "wrun_test_1",
        sequence: 0,
        stepIndex: 0,
        toolName: "deploy_a",
        turnId: "turn_0",
      },
      kind: "outcome",
      result: { output: { ok: "us" }, status: "completed" },
      usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 120, outputTokens: 20 },
    };
    const outcomeB: WorkflowToolRunMessage = {
      from: {
        callId: "c2",
        input: { region: "eu" },
        runId: "wrun_test_2",
        sequence: 0,
        stepIndex: 0,
        toolName: "deploy_b",
        turnId: "turn_0",
      },
      kind: "outcome",
      result: { output: { ok: "eu" }, status: "completed" },
      usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 80, outputTokens: 10 },
    };

    const settled = await drain(launched.session, {
      continuationWakes: [
        { hookToken: mock.started[0]!.hookToken, payload: packJsonRecord(outcomeA) },
        { hookToken: mock.started[0]!.hookToken, payload: packJsonRecord(outcomeA) },
        { hookToken: mock.started[1]!.hookToken, payload: packJsonRecord(outcomeB) },
      ],
    });

    expect(settled.outcome).toMatchObject({
      kind: "settled",
      turn: { output: "Both regions deployed." },
    });
    expect(readWorkflowToolContinuations(settled.session.state).foreground).toEqual([]);
    expect(JSON.stringify(scripted.calls[1]!.prompt)).toContain('"ok":"us"');
    expect(JSON.stringify(scripted.calls[1]!.prompt)).toContain('"ok":"eu"');
  });

  it("buffers heldCommands until serve starts, toggles working/idle on reply, reuses by taskId, and rejects unknown taskId", async () => {
    const mock = createMockWorkflowRunsPort();
    const { base, drain, scripted } = setupRunner({
      port: mock.port,
      tools: [makeWorkflowTool("worker", "serve")],
      turns: [
        { toolCall: { id: "start-1", input: { job: "alpha" }, name: "worker" } },
        () => {
          const entry = mock.started[0]!.entry;
          const taskId = entry.entryPoint === "execute" ? "" : entry.taskId;
          return {
            toolCall: {
              id: "reuse-1",
              input: { job: "beta", taskId },
              name: "worker",
            },
          };
        },
        {
          toolCall: { id: "bad-1", input: { job: "gamma", taskId: "missing-99" }, name: "worker" },
        },
        "Waiting on worker.",
        "All jobs processed.",
      ],
    });

    const step1 = await drain(base, { message: "Start alpha." });
    const [detached1] = readWorkflowToolContinuations(step1.session.state).detached;
    expect(detached1).toBeDefined();
    const capturedTaskId = detached1!.state.taskId;
    expect(detached1!.state.started).toBe(false);
    expect(detached1!.continuation.task?.status).toBe("working");
    expect(detached1!.continuation.task?.resumable).toBe(true);
    expect(mock.sent).toEqual([]);
    expect(detached1!.state.heldCommands).toEqual([
      expect.objectContaining({ callId: "reuse-1", input: { job: "beta" }, kind: "call" }),
    ]);

    const afterStarted = await drain(
      step1.session,
      wakeInput(detached1!.state.hookToken, {
        from: {
          callId: "start-1",
          input: {},
          runId: "wrun_test_1",
          sequence: 0,
          stepIndex: 0,
          taskId: capturedTaskId,
          toolName: "worker",
          turnId: "turn_0",
        },
        kind: "started",
      }),
    );
    expect(mock.sent).toEqual([
      {
        address: { hookToken: detached1!.state.hookToken, runId: "wrun_test_1" },
        command: expect.objectContaining({
          callId: "reuse-1",
          input: { job: "beta" },
          kind: "call",
        }),
      },
    ]);

    const afterReply = await drain(
      afterStarted.session,
      wakeInput(detached1!.state.hookToken, {
        callIds: ["start-1", "reuse-1"],
        from: {
          callId: "start-1",
          input: {},
          runId: "wrun_test_1",
          sequence: 0,
          stepIndex: 0,
          taskId: capturedTaskId,
          toolName: "worker",
          turnId: "turn_0",
        },
        kind: "reply",
        output: "alpha+beta done",
      }),
    );
    const [idleEntry] = readWorkflowToolContinuations(afterReply.session.state).detached;
    expect(idleEntry!.continuation.task?.status).toBe("idle");
    expect(idleEntry!.continuation.task?.holdsTurn).toBe(false);
    expect(afterReply.outcome).toMatchObject({
      kind: "settled",
      turn: { output: "All jobs processed." },
    });
    expect(JSON.stringify(scripted.calls[4]!.prompt)).toContain("missing-99");
    expect(JSON.stringify(scripted.calls[4]!.prompt)).toContain("alpha+beta done");
  });

  it("refuses new tasks past MAX_WORKING_TASKS with a task-limit refusal", async () => {
    const mock = createMockWorkflowRunsPort();
    const { base, drain, scripted } = setupRunner({
      port: mock.port,
      tools: [makeWorkflowTool("job", "task")],
      turns: [{ toolCall: { id: "overflow", input: {}, name: "job" } }, "Too many tasks running."],
    });
    const full = saveTransition(
      base,
      saveContinuations(
        sessionView(storedProjection(base.state), base.state),
        Array.from({ length: MAX_WORKING_TASKS }, (_, index) => ({
          callId: `job-${index}`,
          detached: true as const,
          kind: WORKFLOW_TOOL_CONTINUATION_KIND,
          onSteer: "keep" as const,
          state: {
            activeCalls: [{ callId: `c-${index}`, turnId: "turn_0" }],
            hookToken: `eve:task:s:job-${index}`,
            phase: "detached",
            resumable: false,
            runId: `run-${index}`,
            started: true,
            taskId: `job-${index}`,
            taskKind: "tool",
            toolName: "job",
          },
          task: {
            holdsTurn: true,
            status: "working" as const,
            taskId: `job-${index}`,
            taskKind: "tool" as const,
            toolName: "job",
            waitingOn: "hook" as const,
          },
          version: 1 as const,
          waiting: { hookTokens: [`eve:task:s:job-${index}`] },
        })),
      ),
    );

    const res = await drain(full, { message: "Start one more." });
    expect(mock.started).toHaveLength(0);
    expect(JSON.stringify(scripted.calls[1]!.prompt)).toContain(String(MAX_WORKING_TASKS));
    expect(res.outcome).toMatchObject({ kind: "waiting", hold: { kind: "tasks" } });
  });

  it("cooperatively interrupts foreground execute on steering when steerWork cancels and preserves steering input until outcome arrives", async () => {
    const mock = createMockWorkflowRunsPort();
    const { base, drain, scripted, sessionId } = setupRunner({
      harness: [createBackgroundTasksHarness(), defineHarness({ steerWork: () => "cancel" })],
      port: mock.port,
      tools: [makeWorkflowTool("deploy", "execute")],
      turns: [{ toolCall: { id: "c1", input: {}, name: "deploy" } }, "Updated after steering."],
    });

    const running = await drain(base, { message: "Deploy v1." });
    expect(running.outcome.kind).toBe("waiting");
    const hookToken = `eve:wf-call:${sessionId}:turn_0:c1`;

    const interrupting = await drain(running.session, { message: "Actually deploy v2." });
    expect(interrupting.outcome.kind).toBe("waiting");
    expect(mock.interrupted).toEqual([{ hookToken, runId: "wrun_test_1" }]);
    expect(
      readWorkflowToolContinuations(interrupting.session.state).foreground[0]?.state,
    ).toMatchObject({
      phase: "interrupting",
    });

    const settled = await drain(
      interrupting.session,
      wakeInput(hookToken, {
        from: {
          callId: "c1",
          input: {},
          runId: "wrun_test_1",
          sequence: 0,
          stepIndex: 0,
          toolName: "deploy",
          turnId: "turn_0",
        },
        kind: "outcome",
        result: {
          error: { message: "Interrupted by user.", name: "AbortError" },
          status: "failed",
        },
        usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 50, outputTokens: 5 },
      }),
    );

    expect(settled.outcome).toMatchObject({
      kind: "settled",
      turn: { output: "Updated after steering." },
    });
    expect(JSON.stringify(scripted.calls[1]!.prompt)).toContain("Actually deploy v2.");
  });

  it("keeps tool serve reusable on eve__task_cancel while ending agent serve", async () => {
    const mock = createMockWorkflowRunsPort();
    const { base, drain } = setupRunner({
      port: mock.port,
      tools: [makeWorkflowTool("worker", "serve"), makeAgentServeTool("researcher")],
      turns: (_opts, n) => {
        if (n === 1) {
          return {
            toolCalls: [
              { id: "c-tool", input: { job: "a" }, name: "worker" },
              { id: "c-agent", input: { message: "research" }, name: "researcher" },
            ],
          };
        }
        if (n === 2) return "Both started.";
        if (n === 3) {
          const toolEntry = mock.started.find((r) => r.toolName === "worker")!.entry;
          const agentEntry = mock.started.find((r) => r.toolName === "researcher")!.entry;
          const toolTaskId = toolEntry.entryPoint === "execute" ? "" : toolEntry.taskId;
          const agentTaskId = agentEntry.entryPoint === "execute" ? "" : agentEntry.taskId;
          return {
            toolCalls: [
              { id: "cancel-tool", input: { taskId: toolTaskId }, name: TASK_CANCEL_TOOL_NAME },
              { id: "cancel-agent", input: { taskId: agentTaskId }, name: TASK_CANCEL_TOOL_NAME },
            ],
          };
        }
        return "Cancelled both.";
      },
    });

    const started = await drain(base, { message: "Start both tasks." });
    const detachedBefore = readWorkflowToolContinuations(started.session.state).detached;
    const toolBefore = detachedBefore.find((e) => e.state.toolName === "worker")!;
    const agentBefore = detachedBefore.find((e) => e.state.toolName === "researcher")!;

    const bothReady = await drain(started.session, {
      continuationWakes: [
        {
          hookToken: toolBefore.state.hookToken,
          payload: {
            from: {
              callId: "c-tool",
              input: {},
              runId: toolBefore.state.runId,
              sequence: 0,
              stepIndex: 0,
              taskId: toolBefore.state.taskId,
              toolName: "worker",
              turnId: "turn_0",
            },
            kind: "started",
          },
        },
        {
          hookToken: agentBefore.state.hookToken,
          payload: {
            from: {
              callId: "c-agent",
              input: {},
              runId: agentBefore.state.runId,
              sequence: 0,
              stepIndex: 0,
              taskId: agentBefore.state.taskId,
              toolName: "researcher",
              turnId: "turn_0",
            },
            kind: "started",
          },
        },
      ],
    });

    const settled = await drain(bothReady.session, { message: "Cancel both." });
    expect(settled.outcome).toMatchObject({ kind: "settled", turn: { output: "Cancelled both." } });
    expect(mock.stopped).toEqual([
      {
        stop: { kind: "cancel", reason: "The task was cancelled." },
        targets: [
          {
            address: { hookToken: toolBefore.state.hookToken, runId: toolBefore.state.runId },
            ends: false,
          },
        ],
      },
      {
        stop: { kind: "end", reason: "The task was cancelled." },
        targets: [
          {
            address: { hookToken: agentBefore.state.hookToken, runId: agentBefore.state.runId },
            ends: true,
          },
        ],
      },
    ]);
    const afterCancel = readWorkflowToolContinuations(settled.session.state).detached;
    const toolEntry = afterCancel.find((e) => e.state.taskId === toolBefore.state.taskId);
    const agentEntry = afterCancel.find((e) => e.state.taskId === agentBefore.state.taskId);
    expect(toolEntry?.continuation.task?.status).toBe("idle");
    expect(toolEntry?.state.cancelled).toBeUndefined();
    expect(agentEntry?.state.cancelled).toBe(true);
  });

  it("settles owned Code Mode child workflow calls with raw JSON skipping toModelOutput and harness toolResult", async () => {
    const mock = createMockWorkflowRunsPort();
    const toModelOutput = vi.fn(() => toolOutput.text("PROJECTED_FOR_MODEL"));
    const harnessToolResult = vi.fn(async (_ctx, below) => {
      const lower = await below();
      return { ...lower, output: { type: "text" as const, value: "HARNESS_MASKED" } };
    });
    const { base, step, sessionId } = setupRunner({
      harness: [createBackgroundTasksHarness(), defineHarness({ toolResult: harnessToolResult })],
      port: mock.port,
      tools: [makeWorkflowTool("fetch_data", "execute", { toModelOutput })],
      turns: ["Done."],
    });

    const opened = withPublished(
      withOpenTurn(base, { sequence: 0, stepIndex: 0, turnId: "turn_0" }),
      [
        {
          data: { owner: { turnId: "turn_0" }, runId: "model_0" },
          type: "model.requested",
        },
        {
          data: { attempt: 0, modelId: "test/model", runId: "model_0" },
          type: "model.started",
        },
        {
          data: {
            callId: "child-call-1",
            capability: { kind: "tool", name: "fetch_data" },
            owner: { runId: "model_0" },
          },
          type: "call.requested",
        },
        {
          data: { callId: "child-call-1" },
          type: "call.started",
        },
        {
          data: {
            callId: "child-call-2",
            capability: { kind: "tool", name: "fetch_data" },
            owner: { runId: "model_0" },
          },
          type: "call.requested",
        },
        {
          data: { callId: "child-call-2" },
          type: "call.started",
        },
      ],
    );
    const assistantMsg: ModelMessage = {
      content: [
        { input: { id: 7 }, toolCallId: "child-call-1", toolName: "fetch_data", type: "tool-call" },
        { input: { id: 8 }, toolCallId: "child-call-2", toolName: "fetch_data", type: "tool-call" },
      ],
      role: "assistant",
    };
    const hookToken1 = `eve:wf-call:${sessionId}:turn_0:child-call-1`;
    const hookToken2 = `eve:wf-call:${sessionId}:turn_0:child-call-2`;
    const withChildContinuations = writeTurnState(opened, {
      batches: [
        {
          assistant: [assistantMsg],
          key: { sequence: 0, stepIndex: 0, turnId: "turn_0" },
          owner: "code-mode-parent",
          work: {
            "child-call-1": {
              call: { input: { id: 7 }, toolName: "fetch_data" },
              phase: {
                driver: {
                  kind: WORKFLOW_TOOL_CONTINUATION_KIND,
                  onSteer: "cancel",
                  state: {
                    callId: "child-call-1",
                    hookToken: hookToken1,
                    phase: "running",
                    programCall: true,
                    runId: "wrun_child_1",
                    sequence: 0,
                    stepIndex: 0,
                    toolName: "fetch_data",
                    turnId: "turn_0",
                  },
                  version: 1,
                  waiting: { hookTokens: [hookToken1] },
                },
                kind: "running_driver",
              },
            },
            "child-call-2": {
              call: { input: { id: 8 }, toolName: "fetch_data" },
              phase: {
                driver: {
                  kind: WORKFLOW_TOOL_CONTINUATION_KIND,
                  onSteer: "cancel",
                  state: {
                    callId: "child-call-2",
                    hookToken: hookToken2,
                    phase: "running",
                    programCall: true,
                    runId: "wrun_child_2",
                    sequence: 0,
                    stepIndex: 0,
                    toolName: "fetch_data",
                    turnId: "turn_0",
                  },
                  version: 1,
                  waiting: { hookTokens: [hookToken2] },
                },
                kind: "running_driver",
              },
            },
          },
        },
      ],
      remembered: {},
    });

    const settled = await step(
      withChildContinuations,
      wakeInput(hookToken1, {
        from: {
          callId: "child-call-1",
          input: { id: 7 },
          runId: "wrun_child_1",
          sequence: 0,
          stepIndex: 0,
          toolName: "fetch_data",
          turnId: "turn_0",
        },
        kind: "outcome",
        result: { output: { count: 42, secret: "RAW_JSON" }, status: "completed" },
      }),
    );

    expect(toModelOutput).not.toHaveBeenCalled();
    expect(harnessToolResult).not.toHaveBeenCalled();
    const ownedBatch = sessionView(
      storedProjection(settled.session.state),
      settled.session.state,
    ).turn.batches.find((b) => b.owner === "code-mode-parent");
    const childPhase = ownedBatch?.work["child-call-1"]?.phase;
    expect(childPhase).toEqual({
      kind: "settled",
      result: {
        type: "json",
        value: { count: 42, secret: "RAW_JSON" },
      } satisfies ToolResultPart["output"],
    });
  });

  it("returns actionable errors when resumable or workflow tools run on a host without their continuation driver", async () => {
    const scripted = createScriptedModel([
      {
        toolCalls: [
          { id: "c-res", input: {}, name: "durable_job" },
          { id: "c-wf", input: {}, name: "wf_job" },
        ],
      },
      "Handled missing drivers.",
    ]);
    const durableJob = defineResumableTool({
      description: "Durable job",
      inputSchema: { type: "object" },
      resume: () => ({ done: "ok" }),
      start: () => ({ done: "ok" }),
    });
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "bare-host-test");
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: "bare-host-test",
      turn: { id: "turn_0", sequence: 0 },
    });
    const base: HarnessSession = {
      compaction: {},
      continuationToken: "http:bare-host-test",
      history: [],
      sessionId: "bare-host-test",
    };
    enterSessionProjection(ctx, base.state);
    const runner = createBareStepRunner({
      agent: { model: { id: scripted.model.modelId } },
      continuations: [],
      ctx,
      handleEvent: async (pub) => void foldPublication(ctx, pub),
      harness: [defineHarness({ tools: { durable_job: durableJob } })],
      resolveModel: async () => scripted.model,
      tools: new Map<string, HarnessToolDefinition>([
        ["wf_job", makeWorkflowTool("wf_job", "execute")],
      ]),
    });

    let res = await contextStorage.run(ctx, () => runner(base, { message: "Run both." }));
    while (res.outcome.kind === "continue") {
      res = await contextStorage.run(ctx, () => runner(res.session));
    }

    expect(res.outcome).toMatchObject({
      kind: "settled",
      turn: { output: "Handled missing drivers." },
    });
    const secondPrompt = JSON.stringify(scripted.calls[1]!.prompt);
    expect(secondPrompt).toContain(
      'Tool \\"durable_job\\" is a resumable tool and requires a host that registers the \\"builtin-durable\\" continuation driver.',
    );
    expect(secondPrompt).toContain(
      'Tool \\"wf_job\\" is a workflow tool and requires a host that registers the \\"workflow-tool\\" continuation driver.',
    );
  });

  it("preserves original steeredBy auth on held serve calls even after a caller message clears SteeredByKey", async () => {
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = {
      attributes: {},
      authenticator: "slack",
      principalId: "bob",
      principalType: "user" as const,
    };
    const mock = createMockWorkflowRunsPort();
    const { base, ctx, drain } = setupRunner({
      port: mock.port,
      tools: [makeWorkflowTool("worker", "serve")],
      turns: [
        { toolCall: { id: "start-1", input: { job: "alpha" }, name: "worker" } },
        "Started worker.",
        () => {
          const entry = mock.started[0]!.entry;
          const taskId = entry.entryPoint === "execute" ? "" : entry.taskId;
          return { toolCall: { id: "bob-reuse", input: { job: "beta", taskId }, name: "worker" } };
        },
        "Queued bob's follow-up.",
        "Handled alice's message.",
      ],
    });

    ctx.set(AuthKey, alice);
    ctx.set(InitiatorAuthKey, alice);
    const startedStep = await drain(base, { message: "Start alpha." });
    const [detached0] = readWorkflowToolContinuations(startedStep.session.state).detached;
    expect(detached0?.state.started).toBe(false);

    ctx.set(AuthKey, bob);
    ctx.set(InitiatorAuthKey, alice);
    ctx.set(SteeredByKey, [bob]);
    const steeredStep = await drain(startedStep.session, { message: "Bob: queue beta." });
    const [detached1] = readWorkflowToolContinuations(steeredStep.session.state).detached;
    expect(detached1?.state.heldCommands).toEqual([
      expect.objectContaining({
        auth: { current: bob, initiator: alice, steeredBy: [bob] },
        callId: "bob-reuse",
        input: { job: "beta" },
        kind: "call",
      }),
    ]);

    ctx.set(AuthKey, alice);
    ctx.set(InitiatorAuthKey, alice);
    ctx.delete(SteeredByKey);
    const aliceStep = await drain(steeredStep.session, { message: "Alice: continue." });

    await drain(
      aliceStep.session,
      wakeInput(detached1!.state.hookToken, {
        from: {
          callId: "start-1",
          input: {},
          runId: detached1!.state.runId,
          sequence: 0,
          stepIndex: 0,
          taskId: detached1!.state.taskId,
          toolName: "worker",
          turnId: "turn_0",
        },
        kind: "started",
      }),
    );

    expect(mock.sent).toEqual([
      {
        address: { hookToken: detached1!.state.hookToken, runId: detached1!.state.runId },
        command: expect.objectContaining({
          auth: { current: bob, initiator: alice, steeredBy: [bob] },
          callId: "bob-reuse",
          input: { job: "beta" },
          kind: "call",
        }),
      },
    ]);
  });

  it("preserves authorization-time steeredBy when a deferred task launches after a caller message clears live steering", async () => {
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = {
      attributes: {},
      authenticator: "slack",
      principalId: "bob",
      principalType: "user" as const,
    };
    const mock = createMockWorkflowRunsPort();
    const { base, ctx, step } = setupRunner({
      port: mock.port,
      tools: [makeWorkflowTool("worker", "task")],
      turns: [{ toolCall: { id: "bob-task-1", input: { job: "beta" }, name: "worker" } }, "Done."],
    });

    ctx.set(AuthKey, bob);
    ctx.set(InitiatorAuthKey, alice);
    ctx.set(SteeredByKey, [bob]);
    const queuedStep = await step(base, { message: "Bob: start worker." });
    const [starting] = readWorkflowToolContinuations(queuedStep.session.state).foreground;
    expect(starting?.state.phase).toBe("starting");
    expect(starting?.state.phase === "starting" ? starting.state.auth : undefined).toEqual({
      current: bob,
      initiator: alice,
      steeredBy: [bob],
    });

    ctx.set(AuthKey, alice);
    ctx.set(InitiatorAuthKey, alice);
    ctx.delete(SteeredByKey);
    const launchedStep = await step(queuedStep.session);

    expect(mock.started).toHaveLength(1);
    expect(mock.started[0]!.auth).toEqual({
      current: bob,
      initiator: alice,
      steeredBy: [bob],
    });
    const [detached] = readWorkflowToolContinuations(launchedStep.session.state).detached;
    expect(detached?.continuation.task?.authSnapshot).toEqual({
      current: bob,
      initiator: alice,
      steeredBy: [bob],
    });
  });

  it("fails closed when a persisted starting continuation is missing its captured auth snapshot", async () => {
    const mock = createMockWorkflowRunsPort();
    const { base, step } = setupRunner({
      port: mock.port,
      tools: [makeWorkflowTool("worker", "task")],
      turns: [
        { toolCall: { id: "legacy-start", input: { job: "legacy" }, name: "worker" } },
        "Done.",
      ],
    });

    const queued = await step(base, { message: "Start worker." });
    const turn = sessionView(storedProjection(queued.session.state), queued.session.state).turn;
    const strippedBatches = turn.batches.map((batch) => ({
      ...batch,
      work: Object.fromEntries(
        Object.entries(batch.work).map(([id, item]) => {
          if (item.phase.kind !== "running_driver") return [id, item];
          const { auth: _dropped, ...legacyState } = item.phase.driver.state as Record<
            string,
            unknown
          >;
          return [
            id,
            {
              ...item,
              phase: {
                ...item.phase,
                driver: { ...item.phase.driver, state: legacyState as never },
              },
            },
          ];
        }),
      ),
    }));
    const persisted = writeTurnState(queued.session, {
      ...turn,
      batches: strippedBatches,
    });

    const next = await step(persisted);
    expect(mock.started).toHaveLength(0);
    expect(readWorkflowToolContinuations(next.session.state).foreground).toHaveLength(0);
  });

  it("detaches a running execute workflow without calling interrupt when steerWork returns background, delivers projected task_result on outcome, and supports task_wait and task_cancel", async () => {
    const mock = createMockWorkflowRunsPort();
    const steerCalls: HarnessSteerWorkContext[] = [];
    const steerHarness = defineHarness({
      steerWork: (ctx): SteerWorkDecision => {
        steerCalls.push(ctx);
        return "background";
      },
    });
    const exportTool = makeWorkflowTool("export_report", "execute", {
      toModelOutput: (val) => toolOutput.text(`PROJECTED:${JSON.stringify(val)}`),
    });
    const { base, drain, scripted } = setupRunner({
      harness: [createBackgroundTasksHarness(), steerHarness],
      port: mock.port,
      tools: [exportTool],
      turns: [
        { toolCall: { id: "exec-1", input: { format: "csv" }, name: "export_report" } },
        "Moved export_report to background while answering your question.",
        "Here is the completed export!",
      ],
    });

    const parked = await drain(base, { message: "Export Q4 report." });
    expect(parked.outcome.kind).toBe("waiting");
    expect(mock.started).toHaveLength(1);
    const startedRun = mock.started[0]!;

    const afterSteer = await drain(parked.session, { message: "Quick status check?" });
    expect(mock.interrupted).toEqual([]);
    expect(steerCalls).toHaveLength(1);
    expect(steerCalls[0]).toMatchObject({
      callId: "exec-1",
      canBackground: true,
      kind: "workflow",
      toolName: "export_report",
      workingTaskCount: 0,
    });
    const { detached, foreground } = readWorkflowToolContinuations(afterSteer.session.state);
    expect(foreground).toHaveLength(0);
    expect(detached).toHaveLength(1);
    const taskId = detached[0]!.state.taskId;
    expect(detached[0]!.continuation.task).toMatchObject({
      holdsTurn: true,
      status: "working",
      taskId,
      taskKind: "tool",
      toolName: "export_report",
      waitingOn: "hook",
    });
    expect(afterSteer.outcome).toEqual({
      hold: { kind: "tasks", taskIds: [taskId] },
      kind: "waiting",
    });
    expect(JSON.stringify(scripted.calls[1]!.prompt)).toContain(`Started task ${taskId}`);
    expect(JSON.stringify(scripted.calls[1]!.prompt)).toContain("Quick status check?");

    const afterUsage = await drain(
      afterSteer.session,
      wakeInput(startedRun.hookToken, {
        from: {
          callId: "exec-1",
          input: { format: "csv" },
          runId: "wrun_test_1",
          sequence: 0,
          stepIndex: 0,
          toolName: "export_report",
          turnId: "turn_0",
        },
        kind: "usage",
        usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 15, outputTokens: 5 },
      }),
    );
    expect(afterUsage.outcome.kind).toBe("waiting");

    const afterOutcome = await drain(
      afterUsage.session,
      wakeInput(startedRun.hookToken, {
        from: {
          callId: "exec-1",
          input: { format: "csv" },
          runId: "wrun_test_1",
          sequence: 0,
          stepIndex: 0,
          toolName: "export_report",
          turnId: "turn_0",
        },
        kind: "outcome",
        result: { output: { rows: 99 }, status: "completed" },
        usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 20, outputTokens: 10 },
      }),
    );
    expect(afterOutcome.outcome.kind).toBe("settled");
    const finalPrompt = JSON.stringify(scripted.calls[2]!.prompt);
    expect(finalPrompt).toContain("<task_result");
    expect(finalPrompt).toContain('PROJECTED:{\\"rows\\":99}');
    expect(readWorkflowToolContinuations(afterOutcome.session.state).detached).toHaveLength(0);
  });

  it("allows eve__task_wait and eve__task_cancel to control a detached execute workflow", async () => {
    const mock = createMockWorkflowRunsPort();
    const steerHarness = defineHarness({
      steerWork: (): SteerWorkDecision => "background",
    });
    let detachedTaskId = "";
    const { base, drain, scripted } = setupRunner({
      harness: [createBackgroundTasksHarness(), steerHarness],
      port: mock.port,
      tools: [makeWorkflowTool("slow_sync", "execute")],
      turns: (_opts, n) => {
        if (n === 1) return { toolCall: { id: "sync-1", input: {}, name: "slow_sync" } };
        if (n === 2) {
          return {
            toolCall: { id: "wait-1", input: { timeoutSeconds: 60 }, name: TASK_WAIT_TOOL_NAME },
          };
        }
        if (n === 3) {
          return {
            toolCall: {
              id: "cancel-1",
              input: { taskId: detachedTaskId },
              name: TASK_CANCEL_TOOL_NAME,
            },
          };
        }
        return "Cancelled the detached execute task.";
      },
    });

    const parked = await drain(base, { message: "Run slow sync." });
    const afterFirstSteer = await drain(parked.session, { message: "Wait for it." });
    const detached = readWorkflowToolContinuations(afterFirstSteer.session.state).detached;
    expect(detached).toHaveLength(1);
    detachedTaskId = detached[0]!.state.taskId;
    expect(afterFirstSteer.outcome.kind).toBe("waiting");

    const afterCancelSteer = await drain(afterFirstSteer.session, {
      message: "Actually cancel it.",
    });
    expect(afterCancelSteer.outcome.kind).toBe("settled");
    expect(mock.interrupted).toEqual([]);
    expect(mock.stopped).toHaveLength(1);
    expect(mock.stopped[0]?.targets[0]?.address.runId).toBe("wrun_test_1");
    expect(JSON.stringify(scripted.calls.at(-1)!.prompt)).toContain(`Stopped ${detachedTaskId}`);
  });

  it("stops a detached execute workflow cleanly on session cancel", async () => {
    const mock = createMockWorkflowRunsPort();
    const steerHarness = defineHarness({
      steerWork: (): SteerWorkDecision => "background",
    });
    const runJobTool = makeWorkflowTool("run_job", "execute");
    const core = createCoreAgent({
      harness: defineHarness([createBackgroundTasksHarness(), steerHarness]),
      instructions: "Run workflow tools.",
      model: createScriptedModel((_opts, n) =>
        n === 1
          ? { toolCall: { id: "wf-cancel-1", input: {}, name: "run_job" } }
          : "Job running in background.",
      ).model,
      name: "wf-cancel-detached",
    });
    const storage = memory();
    const actor = createFencedActorRuntime({
      ...core,
      continuations: [workflowToolContinuationDriver],
      harness: {
        ...core.harness,
        layers: [staticToolsLayerFor(new Map([["run_job", runJobTool]])), ...core.harness.layers],
      },
      hitl: defaultHitlHandlers,
      hostPorts: { ...coreHost(), host: { ...coreHost().host, workflowRuns: mock.port } },
      storage,
    });
    const sid = "wf-cancel-detached-session";

    await actor.deliver(sid, { message: "Start job." });
    await actor.deliver(sid, { message: "Keep going in background." });
    expect(mock.interrupted).toEqual([]);

    const cancelled = await actor.cancel(sid);
    expect(cancelled?.status).toBe("idle");
    expect(mock.stopped).toHaveLength(1);
    expect(mock.stopped[0]?.targets[0]?.address.runId).toBe("wrun_test_1");
  });

  it("retains pre-steer authSnapshot on detached execute run while post-steer calls see live steeredBy and completion never clears steeredBy", async () => {
    const alice: SessionAuthContext = {
      attributes: {},
      authenticator: "test",
      principalId: "alice",
      principalType: "user",
    };
    const bob: SessionAuthContext = {
      attributes: {},
      authenticator: "test",
      principalId: "bob",
      principalType: "user",
    };
    const mock = createMockWorkflowRunsPort();
    const steerCalls: HarnessSteerWorkContext[] = [];
    const postSteerObservedSteeredBy: (readonly SessionAuthContext[] | undefined)[] = [];
    const observedWakeSteeredBy: (readonly SessionAuthContext[] | undefined)[] = [];
    const steerHarness = defineHarness({
      steerWork: (ctx): SteerWorkDecision => {
        steerCalls.push(ctx);
        return "background";
      },
    });
    const probeTool = defineTool({
      description: "Probe live steeredBy",
      execute: async (_input, opts) => {
        postSteerObservedSteeredBy.push(opts.session.auth.steeredBy);
        return "probed";
      },
      inputSchema: defineJsonSchema({ type: "object" }),
    });
    const runJobTool = makeWorkflowTool("run_job", "execute");
    const prompts: string[] = [];
    const core = createCoreAgent({
      harness: defineHarness([createBackgroundTasksHarness(), steerHarness]),
      instructions: "Run workflow tools.",
      model: createScriptedModel((opts, n) => {
        prompts.push(JSON.stringify(opts.prompt));
        if (n === 1) {
          return { toolCall: { id: "wf-auth-1", input: { id: 1 }, name: "run_job" } };
        }
        if (n === 2) {
          return { toolCall: { id: "probe-1", input: {}, name: "probe_auth" } };
        }
        if (n === 3) return "Answered Bob while Alice's job runs in background.";
        return "Alice's background job finished.";
      }).model,
      name: "wf-auth-steer",
      tools: { probe_auth: probeTool },
    });
    const storage = memory();
    const actor = createFencedActorRuntime({
      ...core,
      continuations: [workflowToolContinuationDriver],
      harness: {
        ...core.harness,
        layers: [staticToolsLayerFor(new Map([["run_job", runJobTool]])), ...core.harness.layers],
      },
      hitl: defaultHitlHandlers,
      hostPorts: {
        ...coreHost(),
        host: {
          ...coreHost().host,
          stepLifecycle: {
            openStep: async ({ ctx, session: stepSession }) => {
              observedWakeSteeredBy.push(ctx.get(SteeredByKey));
              return { session: stepSession };
            },
          },
          workflowRuns: mock.port,
        },
      },
      storage,
    });
    const sid = "wf-auth-steer-session";

    const started = await actor.deliver(sid, { auth: alice, message: "Run my job." });
    expect(started.exit?.kind).toBe("waiting");
    expect(mock.started).toHaveLength(1);
    const runHook = mock.started[0]!.hookToken;

    const steered = await actor.deliver(sid, {
      auth: bob,
      message: "Bob steering now.",
      principalPolicy: "retain",
    });
    expect(steered.exit?.kind).toBe("waiting");
    expect(steerCalls).toHaveLength(1);
    expect(steerCalls[0]).toMatchObject({
      callId: "wf-auth-1",
      canBackground: true,
      incomingAuth: bob,
      isCrossPrincipal: true,
      kind: "workflow",
      toolName: "run_job",
    });
    expect(postSteerObservedSteeredBy).toEqual([[bob]]);

    const stored = await storage.get(sessionStorageKey(sid));
    const parsed = parseSessionRecord(stored!.value);
    const turnState = readTurnState(parsed.state);
    expect(turnState.detached).toHaveLength(1);
    expect(turnState.detached?.[0]?.task?.authSnapshot).toEqual({
      current: alice,
      initiator: alice,
    });

    const completed = await actor.deliver(sid, {
      continuationWakes: [
        {
          hookToken: runHook,
          payload: packJsonRecord({
            from: {
              callId: "wf-auth-1",
              input: { id: 1 },
              runId: "wrun_test_1",
              sequence: 0,
              stepIndex: 0,
              toolName: "run_job",
              turnId: "turn_0",
            },
            kind: "outcome",
            result: { output: "alice-job-done", status: "completed" },
          }),
        },
      ],
    });
    expect(completed.status).toBe("idle");
    expect(completed.settledTurn?.output).toBe("Alice's background job finished.");
    expect(prompts.at(-1)).toContain("alice-job-done");
    expect(observedWakeSteeredBy.at(-1)).toEqual([bob]);
  });

  it("falls back deterministically when MAX_WORKING_TASKS is reached and when canBackground is false, and composes steerWork layers via below()", async () => {
    const mock = createMockWorkflowRunsPort();
    const order: string[] = [];
    const inner = defineHarness({
      steerWork: async (_ctx, below): Promise<SteerWorkDecision> => {
        order.push("inner");
        const baseDecision = await below();
        expect(baseDecision).toBe("background");
        return { action: "background", fallback: "cancel" };
      },
    });
    const outer = defineHarness({
      steerWork: async (_ctx, below): Promise<SteerWorkDecision> => {
        order.push("outer");
        return await below();
      },
    });
    const { base, drain } = setupRunner({
      harness: [createBackgroundTasksHarness(), outer, inner],
      port: mock.port,
      tools: [makeWorkflowTool("job_a", "execute"), makeWorkflowTool("job_b", "execute")],
      turns: [
        {
          toolCalls: [
            { id: "c1", input: {}, name: "job_a" },
            { id: "c2", input: {}, name: "job_b" },
          ],
        },
        "Handled overflow.",
      ],
    });

    const parked = await drain(base, { message: "Start two jobs." });
    const existingDetached = Array.from({ length: MAX_WORKING_TASKS - 1 }, (_, i) => ({
      callId: `existing-${i}`,
      detached: true as const,
      kind: WORKFLOW_TOOL_CONTINUATION_KIND,
      onSteer: "keep" as const,
      state: packJsonRecord({
        activeCalls: [{ callId: `existing-${i}`, turnId: "turn_0" }],
        hookToken: `eve:task:wf:existing-${i}`,
        phase: "detached",
        resumable: false,
        runId: `wrun_existing_${i}`,
        started: true,
        taskId: `existing-${i}`,
        taskKind: "tool",
        toolName: "job_a",
      }),
      task: {
        holdsTurn: true,
        status: "working" as const,
        taskId: `existing-${i}`,
        taskKind: "tool" as const,
        toolName: "job_a",
        waitingOn: "hook" as const,
      },
      version: 1,
      waiting: { hookTokens: [`eve:task:wf:existing-${i}`] as const },
    }));
    const filledView = sessionView(storedProjection(parked.session.state), parked.session.state);
    const filled = saveTransition(parked.session, saveContinuations(filledView, existingDetached));

    const steered = await drain(filled, { message: "Steer now." });
    expect(order).toEqual(["outer", "inner", "outer", "inner"]);
    const { detached, foreground } = readWorkflowToolContinuations(steered.session.state);
    expect(detached).toHaveLength(MAX_WORKING_TASKS);
    expect(foreground).toHaveLength(1);
    expect(foreground[0]!.state.phase).toBe("interrupting");
    expect(mock.interrupted).toHaveLength(1);
    expect(mock.interrupted[0]!.runId).toBe("wrun_test_2");

    const sleepSteerContexts: HarnessSteerWorkContext[] = [];
    const sleepFallbackHarness = defineHarness({
      steerWork: (ctx): SteerWorkDecision => {
        sleepSteerContexts.push(ctx);
        return { action: "background", fallback: "cancel" };
      },
    });
    let clock = 1_000;
    const sleepSession = createCoreSession({
      agent: {
        harness: sleepFallbackHarness,
        instructions: "Sleep.",
        model: createScriptedModel((_opts, n) =>
          n === 1
            ? { toolCall: { id: "sleep-1", input: { seconds: 30 }, name: "sleep" } }
            : "Woke up after sleep cancel fallback.",
        ).model,
        name: "sleep-fallback",
        tools: { sleep },
      },
      now: () => clock,
      storage: memory(),
    });
    const sleeping = await sleepSession.send("Nap for 30s.");
    expect(sleeping.status).toBe("parked");
    clock += 1_000;
    const woke = await sleepSession.send("Wake up!");
    expect(woke.status).toBe("idle");
    expect(woke.settledTurn?.output).toBe("Woke up after sleep cancel fallback.");
    expect(sleepSteerContexts).toHaveLength(1);
    expect(sleepSteerContexts[0]).toMatchObject({
      callId: "sleep-1",
      canBackground: false,
      kind: "resumable",
      toolName: "sleep",
    });
  });

  it("detaches foreground execute by default via defaultSteeringHarness and falls back to interrupt when defaults are replaced without steerWork", async () => {
    const defaultMock = createMockWorkflowRunsPort();
    const defaultRunner = setupRunner({
      port: defaultMock.port,
      tools: [makeWorkflowTool("export_report", "execute")],
      turns: [
        { toolCall: { id: "exec-default-bg-1", input: {}, name: "export_report" } },
        "Default background settled.",
      ],
    });
    const defaultParked = await defaultRunner.drain(defaultRunner.base, {
      message: "Export report.",
    });
    const defaultAfterSteer = await defaultRunner.drain(defaultParked.session, {
      message: "Quick question.",
    });
    expect(defaultMock.interrupted).toHaveLength(0);
    const defaultState = readWorkflowToolContinuations(defaultAfterSteer.session.state);
    expect(defaultState.detached).toHaveLength(1);
    expect(defaultState.foreground).toHaveLength(0);

    const noSteerMock = createMockWorkflowRunsPort();
    const noSteerAgent = createCoreAgent({
      defaultTools: false,
      harness: { replace: createBackgroundTasksHarness() },
      model: "test",
    });
    const { base, drain } = setupRunner({
      harness: noSteerAgent.harness,
      port: noSteerMock.port,
      tools: [makeWorkflowTool("export_report", "execute")],
      turns: [
        { toolCall: { id: "exec-default-1", input: {}, name: "export_report" } },
        "Default interrupt settled.",
      ],
    });

    const parked = await drain(base, { message: "Export report." });
    const afterSteer = await drain(parked.session, { message: "Cancel and switch." });
    expect(noSteerMock.interrupted).toHaveLength(1);
    const { detached, foreground } = readWorkflowToolContinuations(afterSteer.session.state);
    expect(detached).toHaveLength(0);
    expect(foreground).toHaveLength(1);
    expect(foreground[0]!.state.phase).toBe("interrupting");
  });

  it("reports canBackground false and interrupts on steer when a foreground execute workflow has an open relayed prompt", async () => {
    const mock = createMockWorkflowRunsPort();
    const steerCalls: HarnessSteerWorkContext[] = [];
    const { base, drain } = setupRunner({
      harness: [
        createBackgroundTasksHarness(),
        defineHarness({
          steerWork: async (ctx, below): Promise<SteerWorkDecision> => {
            steerCalls.push(ctx);
            return await below();
          },
        }),
      ],
      port: mock.port,
      tools: [makeWorkflowTool("pick_retro_day", "execute")],
      turns: [
        { toolCall: { id: "retro-1", input: {}, name: "pick_retro_day" } },
        "Withdrew the question.",
      ],
    });

    const parked = await drain(base, { message: "Schedule retro." });
    const withPrompt = writeHitlState(
      withPublished(parked.session, [
        {
          data: {
            interactionId: "ask-retro-1",
            origin: { interactionId: "ask-retro-1", sessionId: "wrun_test_1" },
            request: {
              kind: "question",
              options: [
                { id: "Thursday", label: "Thursday" },
                { id: "Friday", label: "Friday" },
              ],
              prompt: "Which day suits the retro?",
            },
            subject: { callId: "retro-1" },
          },
          type: "interaction.opened",
        },
      ]),
      {
        relays: {
          "ask-retro-1": {
            childContinuationToken: "wf:wrun_test_1",
            runId: "wrun_test_1",
            workflowAsk: { control: "eve:wf-ask:wrun_test_1:ask-retro-1" },
          },
        },
      },
    );

    const afterSteer = await drain(withPrompt, {
      message: "Alice also wants the changelog summarized.",
    });
    expect(steerCalls).toHaveLength(1);
    expect(steerCalls[0]).toMatchObject({
      callId: "retro-1",
      canBackground: false,
      kind: "workflow",
      toolName: "pick_retro_day",
    });
    expect(mock.interrupted).toHaveLength(1);
    const { detached, foreground } = readWorkflowToolContinuations(afterSteer.session.state);
    expect(detached).toHaveLength(0);
    expect(foreground).toHaveLength(1);
    expect(foreground[0]!.state.phase).toBe("interrupting");
  });

  it("preserves endsTurn when an ending foreground workflow completes before its ordinary sibling", async () => {
    const mock = createMockWorkflowRunsPort();
    const { base, drain, scripted, step } = setupRunner({
      port: mock.port,
      tools: [
        makeWorkflowTool("finish_turn", "execute", { endsTurn: true }),
        makeWorkflowTool("ordinary_work", "execute"),
      ],
      turns: [
        {
          toolCalls: [
            { id: "c-end", input: {}, name: "finish_turn" },
            { id: "c-other", input: {}, name: "ordinary_work" },
          ],
        },
        "Should not run a follow-up model call.",
      ],
    });

    const launched = await drain(base, { message: "Run both." });
    expect(launched.outcome.kind).toBe("waiting");
    const fgs = readWorkflowToolContinuations(launched.session.state).foreground;
    const endState = fgs.find((e) => e.state.callId === "c-end")?.state;
    const otherState = fgs.find((e) => e.state.callId === "c-other")?.state;
    if (endState?.phase !== "running" || otherState?.phase !== "running") {
      throw new Error("Expected running foreground workflow continuations.");
    }

    const afterFirst = await step(
      launched.session,
      wakeInput(endState.hookToken, {
        from: {
          callId: "c-end",
          input: {},
          runId: endState.runId,
          sequence: 0,
          stepIndex: 0,
          toolName: "finish_turn",
          turnId: "turn_0",
        },
        kind: "outcome",
        result: { output: "done-first", status: "completed" },
      }),
    );
    expect(afterFirst.outcome.kind).toBe("waiting");

    const afterSecond = await step(
      afterFirst.session,
      wakeInput(otherState.hookToken, {
        from: {
          callId: "c-other",
          input: {},
          runId: otherState.runId,
          sequence: 0,
          stepIndex: 0,
          toolName: "ordinary_work",
          turnId: "turn_0",
        },
        kind: "outcome",
        result: { output: "done-second", status: "completed" },
      }),
    );
    expect(afterSecond.outcome.kind).toBe("settled");
    expect(scripted.calls).toHaveLength(1);
  });

  it("holds on working detached tasks instead of settling immediately when an endsTurn foreground workflow completes", async () => {
    const mock = createMockWorkflowRunsPort();
    const { base, drain, step } = setupRunner({
      port: mock.port,
      tools: [
        makeWorkflowTool("bg_job", "task"),
        makeWorkflowTool("finish_turn", "execute", { endsTurn: true }),
      ],
      turns: [
        { toolCall: { id: "c-bg", input: {}, name: "bg_job" } },
        { toolCall: { id: "c-end", input: {}, name: "finish_turn" } },
      ],
    });

    const afterBgAndEnd = await drain(base, { message: "Start bg then end." });
    expect(afterBgAndEnd.outcome.kind).toBe("waiting");
    const [detached] = readWorkflowToolContinuations(afterBgAndEnd.session.state).detached;
    const fgEndState = readWorkflowToolContinuations(afterBgAndEnd.session.state).foreground[0]
      ?.state;
    expect(detached?.state.taskId).toBeDefined();
    if (fgEndState?.phase !== "running") {
      throw new Error("Expected running foreground endsTurn workflow continuation.");
    }
    expect(fgEndState.callId).toBe("c-end");

    const afterEndOutcome = await step(
      afterBgAndEnd.session,
      wakeInput(fgEndState.hookToken, {
        from: {
          callId: "c-end",
          input: {},
          runId: fgEndState.runId,
          sequence: 0,
          stepIndex: 1,
          toolName: "finish_turn",
          turnId: "turn_0",
        },
        kind: "outcome",
        result: { output: "done", status: "completed" },
      }),
    );
    expect(afterEndOutcome.outcome).toMatchObject({
      hold: { kind: "tasks", taskIds: [detached!.state.taskId] },
      kind: "waiting",
    });
  });

  it("launches sibling workflow tasks before running eve__task_wait in the same batch", async () => {
    const mock = createMockWorkflowRunsPort();
    const { base, drain, scripted } = setupRunner({
      port: mock.port,
      tools: [makeWorkflowTool("bg_job", "task")],
      turns: [
        {
          toolCalls: [
            { id: "c-wait", input: { timeoutSeconds: 30 }, name: "eve__task_wait" },
            { id: "c-bg", input: {}, name: "bg_job" },
          ],
        },
        "Should not run before task completes.",
      ],
    });

    const parked = await drain(base, { message: "Start and wait." });
    expect(mock.started).toHaveLength(1);
    expect(parked.outcome.kind).toBe("waiting");
    expect(scripted.calls).toHaveLength(1);
  });

  it("settles and removes activeCalls when sendHeldCommands gets false on started wake", async () => {
    const mock = createMockWorkflowRunsPort();
    let sendCalls = 0;
    mock.port.send = async () => {
      sendCalls += 1;
      return false;
    };
    const { base, drain } = setupRunner({
      port: mock.port,
      tools: [makeWorkflowTool("worker", "serve")],
      turns: [
        { toolCall: { id: "start-1", input: { job: "alpha" }, name: "worker" } },
        "Started.",
        () => {
          const entry = mock.started[0]!.entry;
          const taskId = entry.entryPoint === "execute" ? "" : entry.taskId;
          return {
            toolCall: {
              id: "follow-1",
              input: { job: "beta", taskId },
              name: "worker",
            },
          };
        },
        "Sent follow-up.",
      ],
    });

    const afterFirst = await drain(base, { message: "Start worker." });
    const [detached1] = readWorkflowToolContinuations(afterFirst.session.state).detached;
    expect(detached1).toBeDefined();

    const afterSecond = await drain(afterFirst.session, { message: "Send follow-up." });
    const [detachedBeforeStarted] = readWorkflowToolContinuations(
      afterSecond.session.state,
    ).detached;
    expect(detachedBeforeStarted?.state.heldCommands).toHaveLength(1);
    const afterStarted = await drain(
      afterSecond.session,
      wakeInput(detached1!.state.hookToken, {
        from: {
          callId: "start-1",
          input: {},
          runId: detached1!.state.runId,
          sequence: 0,
          stepIndex: 0,
          taskId: detached1!.state.taskId,
          toolName: "worker",
          turnId: "turn_0",
        },
        kind: "started",
      }),
    );

    expect(sendCalls).toBe(1);
    const [detachedAfter] = readWorkflowToolContinuations(afterStarted.session.state).detached;
    expect(detachedAfter?.state.activeCalls.map((c) => c.callId)).not.toContain("follow-1");
    expect(detachedAfter?.state.activeCalls.map((c) => c.callId)).toContain("start-1");
  });

  it("refuses with UNKNOWN_TASK and preserves active calls when receive port.send returns false without aborting sibling launches", async () => {
    const mock = createMockWorkflowRunsPort();
    let sendCalls = 0;
    mock.port.send = async () => {
      sendCalls += 1;
      return false;
    };
    const { base, drain } = setupRunner({
      port: mock.port,
      tools: [makeWorkflowTool("worker", "serve"), makeWorkflowTool("sibling", "task")],
      turns: [
        { toolCall: { id: "start-1", input: {}, name: "worker" } },
        "Started.",
        () => {
          const entry = mock.started[0]!.entry;
          const taskId = entry.entryPoint === "execute" ? "" : entry.taskId;
          return {
            toolCalls: [
              { id: "recv-1", input: { taskId }, name: "worker" },
              { id: "sib-1", input: {}, name: "sibling" },
            ],
          };
        },
        "Handled receive failure and started sibling.",
      ],
    });

    const afterFirst = await drain(base, { message: "Start worker." });
    const [detached1] = readWorkflowToolContinuations(afterFirst.session.state).detached;
    const afterStarted = await drain(
      afterFirst.session,
      wakeInput(detached1!.state.hookToken, {
        from: {
          callId: "start-1",
          input: {},
          runId: detached1!.state.runId,
          sequence: 0,
          stepIndex: 0,
          taskId: detached1!.state.taskId,
          toolName: "worker",
          turnId: "turn_0",
        },
        kind: "started",
      }),
    );

    const afterReceive = await drain(afterStarted.session, { message: "Follow up and sibling." });
    expect(sendCalls).toBe(1);
    expect(mock.started).toHaveLength(2);
    const workerAfter = readWorkflowToolContinuations(afterReceive.session.state).detached.find(
      ({ state }) => state.taskId === detached1!.state.taskId,
    );
    expect(workerAfter?.state.activeCalls.map((c) => c.callId)).not.toContain("recv-1");
    expect(workerAfter?.state.activeCalls.map((c) => c.callId)).toContain("start-1");
    expect(storedProjection(afterReceive.session.state).view.calls["recv-1"]?.status).toBe(
      "settled",
    );
    expect(storedProjection(afterReceive.session.state).view.calls["recv-1"]?.error).toMatchObject({
      code: "UNKNOWN_TASK",
    });
  });

  it("preserves endsTurn when an endsTurn workflow finishes before a builtin-durable sibling", async () => {
    const mock = createMockWorkflowRunsPort();
    let clock = 1_000;
    const sleeper: HarnessToolDefinition = {
      description: "Sleeps once before completing.",
      inputSchema: jsonSchema({ type: "object" }),
      name: "sleeper",
      registration: {
        kind: "durable",
        onSteer: "cancel",
        spec: {
          resume: () => ({ done: { ok: true } }),
          start: () => ({ state: { started: true }, wait: { wakeAt: clock + 500 } }),
        },
      },
    };
    const { base, drain, scripted } = setupRunner({
      now: () => clock,
      port: mock.port,
      tools: [makeWorkflowTool("finish_turn", "execute", { endsTurn: true }), sleeper],
      turns: [
        {
          toolCalls: [
            { id: "c-end", input: {}, name: "finish_turn" },
            { id: "c-sleep", input: {}, name: "sleeper" },
          ],
        },
        "Should never be called after endsTurn batch completes.",
      ],
    });

    const parked = await drain(base, { message: "Run ending workflow and sleeper." });
    const wfCont = readWorkflowToolContinuations(parked.session.state).foreground[0]?.state;
    expect(wfCont?.phase).toBe("running");

    const afterWf = await drain(
      parked.session,
      wakeInput(wfCont!.phase === "running" ? wfCont!.hookToken : "", {
        from: {
          callId: "c-end",
          input: {},
          runId: wfCont!.phase === "running" ? wfCont!.runId : "",
          sequence: 0,
          stepIndex: 0,
          toolName: "finish_turn",
          turnId: "turn_0",
        },
        kind: "outcome",
        result: { output: "ended", status: "completed" },
      }),
    );

    clock += 1_000;
    const settled = await drain(afterWf.session);
    expect(settled.outcome.kind).toBe("settled");
    expect(scripted.calls).toHaveLength(1);
  });

  it("wakes a parked eve__task_wait when eve__task_cancel cancels the last working workflow task", async () => {
    const mock = createMockWorkflowRunsPort();
    let taskId = "";
    const { base, drain, scripted } = setupRunner({
      port: mock.port,
      tools: [makeWorkflowTool("bg_job", "task")],
      turns: (_opts, call) => {
        if (call === 1) return { toolCall: { id: "c-bg", input: {}, name: "bg_job" } };
        if (call === 2) return "Started bg_job.";
        if (call === 3) {
          return {
            toolCalls: [
              { id: "c-wait", input: { timeoutSeconds: 1_800 }, name: "eve__task_wait" },
              { id: "c-cancel", input: { taskId }, name: "eve__task_cancel" },
            ],
          };
        }
        return "Cancelled and woke waiter immediately.";
      },
    });

    const afterStart = await drain(base, { message: "Start bg_job." });
    taskId = readWorkflowToolContinuations(afterStart.session.state).detached[0]!.state.taskId;
    expect(taskId).toBeTruthy();
    const afterCancel = await drain(afterStart.session, { message: "Wait and cancel." });
    expect(afterCancel.outcome.kind).toBe("settled");
    expect(scripted.calls).toHaveLength(4);
  });

  it("terminates idle serve workflow runs on clearSession and preserves handles when workflowRuns port is absent", async () => {
    const { clearSession } = await import("#execution/core/kernel-host.js");
    const { liveWorkflowRuns } = await import("#execution/tools/workflow/continuation-state.js");
    const mock = createMockWorkflowRunsPort();
    const { base, ctx, drain } = setupRunner({
      port: mock.port,
      tools: [makeWorkflowTool("worker", "serve")],
      turns: [{ toolCall: { id: "start-1", input: {}, name: "worker" } }, "Started."],
    });

    const afterStart = await drain(base, { message: "Start serve worker." });
    const [detached] = readWorkflowToolContinuations(afterStart.session.state).detached;
    expect(detached).toBeDefined();

    const afterReply = await drain(
      afterStart.session,
      wakeInput(detached!.state.hookToken, {
        callIds: ["start-1"],
        from: {
          callId: "start-1",
          input: {},
          runId: detached!.state.runId,
          sequence: 0,
          stepIndex: 0,
          taskId: detached!.state.taskId,
          toolName: "worker",
          turnId: "turn_0",
        },
        kind: "reply",
        output: "ready",
      }),
    );
    expect(liveWorkflowRuns(afterReply.session.state)).toHaveLength(1);

    const makeRunnerForClear = (port: WorkflowRunsPort | undefined) =>
      createBareStepRunner({
        agent: { model: { id: "test" } },
        control: clearSession,
        ctx,
        handleEvent: async (pub) => void foldPublication(ctx, pub),
        hostPorts: { host: { ...(port !== undefined && { workflowRuns: port }) } },
        resolveModel: async () => createScriptedModel([]).model,
        tools: new Map(),
      });

    const clearedWithoutPort = await contextStorage.run(ctx, () => {
      enterSessionProjection(ctx, afterReply.session.state);
      return makeRunnerForClear(undefined)(afterReply.session);
    });
    expect(liveWorkflowRuns(clearedWithoutPort.session.state)).toHaveLength(1);

    const clearedWithPort = await contextStorage.run(ctx, () => {
      enterSessionProjection(ctx, afterReply.session.state);
      return makeRunnerForClear(mock.port)(afterReply.session);
    });
    expect(liveWorkflowRuns(clearedWithPort.session.state)).toHaveLength(0);
    expect(mock.stopped).toContainEqual({
      stop: expect.objectContaining({ kind: "end" }),
      targets: [
        {
          address: { hookToken: detached!.state.hookToken, runId: detached!.state.runId },
          ends: true,
        },
      ],
    });

    const clearedWorking = await contextStorage.run(ctx, () => {
      enterSessionProjection(ctx, afterStart.session.state);
      return makeRunnerForClear(mock.port)(afterStart.session);
    });
    const [retainedWorking] = readWorkflowToolContinuations(clearedWorking.session.state).detached;
    expect(retainedWorking).toBeDefined();
    expect(retainedWorking!.state.cancelled).toBe(true);
    expect(retainedWorking!.continuation.task?.holdsTurn).toBe(false);
    expect(liveWorkflowRuns(clearedWorking.session.state)).toHaveLength(1);

    const { sessionUsage } = await import("#harness/session-usage.js");
    const afterLateOutcome = await drain(
      clearedWorking.session,
      wakeInput(retainedWorking!.state.hookToken, {
        from: {
          callId: "start-1",
          input: {},
          runId: retainedWorking!.state.runId,
          sequence: 0,
          stepIndex: 0,
          taskId: retainedWorking!.state.taskId,
          toolName: "worker",
          turnId: "turn_0",
        },
        kind: "outcome",
        result: { status: "cancelled" },
        usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 120, outputTokens: 30 },
      }),
    );
    expect(liveWorkflowRuns(afterLateOutcome.session.state)).toHaveLength(0);
    expect(sessionUsage(afterLateOutcome.session).inputTokens).toBeGreaterThanOrEqual(120);
  });

  it("retires detached task and returns UNKNOWN_TASK when receive port.send throws NonRetryableError for session ended", async () => {
    const { NonRetryableError } = await import("#shared/run-errors.js");
    const mock = createMockWorkflowRunsPort();
    mock.port.send = async () => {
      throw new NonRetryableError(
        'Agent "worker" can no longer receive messages; its session ended.',
      );
    };
    const { base, drain } = setupRunner({
      port: mock.port,
      tools: [makeAgentServeTool("worker")],
      turns: [
        { toolCall: { id: "start-1", input: { message: "hi" }, name: "worker" } },
        "Started.",
        "First reply received.",
        () => {
          const entry = mock.started[0]!.entry;
          const taskId = entry.entryPoint === "execute" ? "" : entry.taskId;
          return {
            toolCall: { id: "recv-expired", input: { message: "again", taskId }, name: "worker" },
          };
        },
        "Handled expired task.",
      ],
    });

    const afterFirst = await drain(base, { message: "Start worker." });
    const [detached1] = readWorkflowToolContinuations(afterFirst.session.state).detached;
    expect(detached1).toBeDefined();
    const afterStarted = await drain(
      afterFirst.session,
      wakeInput(detached1!.state.hookToken, {
        from: {
          callId: "start-1",
          input: {},
          runId: detached1!.state.runId,
          sequence: 0,
          stepIndex: 0,
          taskId: detached1!.state.taskId,
          toolName: "worker",
          turnId: "turn_0",
        },
        kind: "started",
      }),
    );
    const afterReply = await drain(
      afterStarted.session,
      wakeInput(detached1!.state.hookToken, {
        callIds: ["start-1"],
        from: {
          callId: "start-1",
          input: {},
          runId: detached1!.state.runId,
          sequence: 0,
          stepIndex: 0,
          taskId: detached1!.state.taskId,
          toolName: "worker",
          turnId: "turn_0",
        },
        kind: "reply",
        output: "First turn settled.",
      }),
    );

    const afterReceive = await drain(afterReply.session, { message: "Continue worker." });
    const view = storedProjection(afterReceive.session.state).view;
    expect(readWorkflowToolContinuations(afterReceive.session.state).detached).toHaveLength(0);
    expect(view.tasks[detached1!.state.taskId]?.status).not.toBe("running");
    expect(view.calls["recv-expired"]?.status).toBe("settled");
    expect(view.calls["recv-expired"]?.error).toMatchObject({ code: "UNKNOWN_TASK" });
  });

  it("preserves an active task call and its eventual outcome when a follow-up hits a dead hook", async () => {
    const mock = createMockWorkflowRunsPort();
    mock.port.send = async () => false;
    const { base, drain } = setupRunner({
      port: mock.port,
      tools: [makeAgentServeTool("worker")],
      turns: [
        { toolCall: { id: "start-1", input: { message: "hi" }, name: "worker" } },
        "Started.",
        () => {
          const entry = mock.started[0]!.entry;
          const taskId = entry.entryPoint === "execute" ? "" : entry.taskId;
          return {
            toolCall: { id: "recv-race", input: { message: "late", taskId }, name: "worker" },
          };
        },
        "Handled refusal.",
        "Observed real outcome.",
      ],
    });

    const afterFirst = await drain(base, { message: "Start worker." });
    const [detached1] = readWorkflowToolContinuations(afterFirst.session.state).detached;
    const afterStarted = await drain(
      afterFirst.session,
      wakeInput(detached1!.state.hookToken, {
        from: {
          callId: "start-1",
          input: {},
          runId: detached1!.state.runId,
          sequence: 0,
          stepIndex: 0,
          taskId: detached1!.state.taskId,
          toolName: "worker",
          turnId: "turn_0",
        },
        kind: "started",
      }),
    );

    const afterRace = await drain(afterStarted.session, { message: "Send racing follow-up." });
    const viewMid = storedProjection(afterRace.session.state).view;
    expect(viewMid.calls["recv-race"]?.error).toMatchObject({ code: "UNKNOWN_TASK" });
    expect(readWorkflowToolContinuations(afterRace.session.state).detached).toHaveLength(1);
    expect(viewMid.tasks[detached1!.state.taskId]?.status).toBe("running");

    const { sessionUsage } = await import("#harness/session-usage.js");
    const afterOutcome = await drain(
      afterRace.session,
      wakeInput(detached1!.state.hookToken, {
        from: {
          callId: "start-1",
          input: {},
          runId: detached1!.state.runId,
          sequence: 0,
          stepIndex: 0,
          taskId: detached1!.state.taskId,
          toolName: "worker",
          turnId: "turn_0",
        },
        kind: "outcome",
        result: { output: "Real final output.", status: "completed" },
        usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 80, outputTokens: 20 },
      }),
    );
    expect(readWorkflowToolContinuations(afterOutcome.session.state).detached).toHaveLength(0);
    expect(sessionUsage(afterOutcome.session).inputTokens).toBeGreaterThanOrEqual(80);
  });
});
