import { jsonSchema } from "ai";
import { describe, expect, it } from "vitest";

import { programAgentCallWorkflowReference } from "#execution/code-mode/agent-call-reference.js";
import {
  appendTaskContext,
  collectProgramWorkflowCalls,
  commitTask,
  dispatchCalls,
  isAgentModelsWorkflowId,
  readTaskTable,
  writeTaskTable,
} from "#execution/core/background-tasks.js";
import { mintClearance } from "#harness/clearance.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessSession } from "#harness/types.js";
import { toolOutputContext } from "#testing/tool-output-context.js";
import type { PromotedTaskCall } from "#tools/task-handoff.js";

const session: HarnessSession = {
  compaction: {},
  continuationToken: "http:test-session",
  history: [],
  sessionId: "test-session",
};

describe("core background-tasks", () => {
  it("recognizes the agent-models serve workflow by name across versioned specifiers", () => {
    expect(isAgentModelsWorkflowId("workflow//eve@1.12.0//agentModelsServeWorkflow")).toBe(true);
    expect(isAgentModelsWorkflowId("workflow//eve//agentModelsServeWorkflow")).toBe(true);
    expect(isAgentModelsWorkflowId("workflow//eve//agentToolServeWorkflow")).toBe(false);
    expect(isAgentModelsWorkflowId(undefined)).toBe(false);
  });

  it("falls back to raw task output when toModelOutput throws an AggregateError", async () => {
    const withResults = writeTaskTable(session, {
      tasks: [
        {
          calls: [],
          id: "lookup-1",
          kind: "tool",
          name: "lookup",
          results: [{ output: { status: "raw-fallback" }, status: "completed" }],
          resumable: false,
        },
      ],
    });
    const definition: HarnessToolDefinition = {
      description: "lookup",
      inputSchema: jsonSchema({ type: "object" }),
      name: "lookup",
      toModelOutput: () => {
        throw new AggregateError([new Error("first"), new Error("second")], "all failed");
      },
    };

    const delivered = await appendTaskContext({
      messages: [],
      outputContext: toolOutputContext,
      session: withResults,
      tools: new Map([["lookup", definition]]),
    });

    expect(delivered.messages[0]?.content).toContain("raw-fallback");
  });

  it("routes task-output projection through the supplied observer", async () => {
    const withResults = writeTaskTable(session, {
      tasks: [
        {
          calls: [],
          id: "lookup-1",
          kind: "tool",
          name: "lookup",
          results: [{ output: { status: "raw-fallback" }, status: "completed" }],
          resumable: false,
        },
      ],
    });
    const definition: HarnessToolDefinition = {
      description: "lookup",
      inputSchema: jsonSchema({ type: "object" }),
      name: "lookup",
      toModelOutput: () => {
        throw new Error("projection failed");
      },
    };
    const observed: string[] = [];

    const delivered = await appendTaskContext({
      messages: [],
      observeOutput: async (tool, _calls, project, recover) => {
        observed.push(tool);
        try {
          return await project();
        } catch (error) {
          if (recover === undefined) throw error;
          return recover(error);
        }
      },
      outputContext: toolOutputContext,
      session: withResults,
      tools: new Map([["lookup", definition]]),
    });

    expect(observed).toEqual(["lookup"]);
    expect(delivered.messages[0]?.content).toContain("raw-fallback");
  });

  it("dispatches owner-scoped program calls through the shared collectProgramWorkflowCalls path", () => {
    const workflowId = "workflow//eve//agentModelsServeWorkflow";
    const tools = new Map<string, HarnessToolDefinition>([
      [
        "agent",
        {
          description: "Delegate",
          inputSchema: jsonSchema({ type: "object" }),
          name: "agent",
          workflowId,
        },
      ],
    ]);
    const clearance = mintClearance("call-1");
    const input = { message: "Audit the migration", model: "opus 5.5", reasoning: "high" };

    const fromDispatch = dispatchCalls(session, {
      calls: [{ input, toolCallId: "call-1", toolName: "agent" }],
      clearances: { "call-1": clearance },
      owner: "program-1",
      tools,
      turnId: "turn_0",
    });
    const fromCollect = collectProgramWorkflowCalls(
      [{ callId: "call-1", clearance, input, toolName: "agent" }],
      tools,
    );

    expect(fromDispatch.requests).toEqual(fromCollect);
    expect(fromDispatch.requests[0]?.workflowId).toBe(programAgentCallWorkflowReference.workflowId);
    expect(fromDispatch.requests[0]?.executeInput).toEqual({
      message: "Audit the migration",
      model: "opus 5.5",
      reasoning: "high",
      target: "agent",
    });
  });

  it("admits promoted tasks through the non-owner dispatch path with their workflow id", () => {
    const clearance = mintClearance("call-promoted");
    const promoted: PromotedTaskCall = {
      callId: "call-promoted",
      clearance,
      handoff: { job: "deploy" },
      input: { target: "prod" },
      preview: "Deploying…",
      toolName: "deploy",
      workflowId: "workflow//eve//deployJob",
    };

    const result = dispatchCalls(session, {
      calls: [],
      clearances: {},
      promoted: [promoted],
      tools: new Map(),
      turnId: "turn_1",
    });

    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]).toMatchObject({
      callId: "call-promoted",
      executeInput: { job: "deploy" },
      kind: "workflow-task",
      preview: "Deploying…",
      toolName: "deploy",
      workflowId: "workflow//eve//deployJob",
    });
    expect(result.requests[0]?.entry.entryPoint).toBe("task");
  });

  it("marks agent-models workflow tasks as kind agent in commitTask", () => {
    const committed = commitTask(
      session,
      {
        callId: "call-agent-models",
        definition: {
          description: "Agent router",
          inputSchema: jsonSchema({ type: "object" }),
          name: "agent",
          workflowId: "workflow//eve//agentModelsServeWorkflow",
        } as HarnessToolDefinition,
        toolName: "agent",
        turnId: "turn_1",
      },
      "serve",
      { message: "hello" },
    );

    const table = readTaskTable(committed.session.state);
    expect(table.tasks[0]?.kind).toBe("agent");
  });
});
