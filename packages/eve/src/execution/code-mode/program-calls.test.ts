import { describe, expect, it, vi } from "vitest";

import { callProgramAgent, type ProgramAgentCallInput } from "#execution/code-mode/agent-call.js";
import { workflowToolContinuationDriver } from "#execution/tools/workflow/continuation-driver.js";
import { readWorkflowToolState } from "#execution/tools/workflow/continuation-state.js";
import { agentModelsServeWorkflow } from "#backcompat/v26/legacy-agent-models/workflow.js";
import { defineJsonSchema } from "#tools/schema.js";

describe("code-mode agent() calls", () => {
  it("forwards model and reasoning from workflowToolContinuationDriver.start to callProgramAgent", async () => {
    const workflowId = "workflow//eve//agentModelsServeWorkflow";
    const previous = Object.getOwnPropertyDescriptor(agentModelsServeWorkflow, "workflowId");
    Object.defineProperty(agentModelsServeWorkflow, "workflowId", {
      configurable: true,
      value: workflowId,
    });
    try {
      const started = workflowToolContinuationDriver.start?.({
        callId: "call-1",
        definition: {
          description: "Delegate",
          inputSchema: defineJsonSchema({ type: "object" }),
          name: "agent",
          workflowId,
        },
        event: { sequence: 0, stepIndex: 0, turnId: "turn_0" },
        input: {
          message: "Audit the migration",
          model: "opus 5.5",
          reasoning: "high",
        },
        programCall: true,
        toolName: "agent",
      });
      const state = started ? readWorkflowToolState(started) : undefined;
      expect(state?.phase).toBe("starting");

      const expectedCall: ProgramAgentCallInput = {
        message: "Audit the migration",
        model: "opus 5.5",
        reasoning: "high",
        target: "agent",
      };
      expect(state?.phase === "starting" ? state.executeInput : undefined).toEqual(expectedCall);

      const openAgent = vi.fn(() => ({
        send: async () => ({
          result: async () => ({ reply: "Looks good", status: "completed" as const }),
        }),
      }));
      const reply = await callProgramAgent(expectedCall, {
        abortSignal: new AbortController().signal,
        agent: openAgent,
        toolName: "agent",
      } as never);

      expect(openAgent).toHaveBeenCalledWith("agent", { model: "opus 5.5", reasoning: "high" });
      expect(reply).toBe("Looks good");
    } finally {
      if (previous === undefined) {
        delete (agentModelsServeWorkflow as { workflowId?: string }).workflowId;
      } else {
        Object.defineProperty(agentModelsServeWorkflow, "workflowId", previous);
      }
    }
  });
});
