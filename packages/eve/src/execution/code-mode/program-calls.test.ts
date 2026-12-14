import { describe, expect, it, vi } from "vitest";

import { callProgramAgent, type ProgramAgentCallInput } from "#execution/code-mode/agent-call.js";
import { collectProgramWorkflowCalls } from "#execution/code-mode/program-calls.js";
import { mintClearance } from "#harness/clearance.js";
import { agentModelsServeWorkflow } from "#hosts/workflow/subagents/workflow.js";
import { defineJsonSchema } from "#tools/schema.js";

describe("code-mode agent() calls", () => {
  it("forwards model and reasoning from collectProgramWorkflowCalls to callProgramAgent", async () => {
    const workflowId = "workflow//eve//agentModelsServeWorkflow";
    const previous = Object.getOwnPropertyDescriptor(agentModelsServeWorkflow, "workflowId");
    Object.defineProperty(agentModelsServeWorkflow, "workflowId", {
      configurable: true,
      value: workflowId,
    });
    try {
      const requests = collectProgramWorkflowCalls(
        [
          {
            callId: "call-1",
            clearance: mintClearance("call-1"),
            input: {
              message: "Audit the migration",
              model: "opus 5.5",
              reasoning: "high",
            },
            toolName: "agent",
          },
        ],
        {
          get: (name) =>
            name === "agent"
              ? {
                  description: "Delegate",
                  inputSchema: defineJsonSchema({ type: "object" }),
                  name: "agent",
                  workflowId,
                }
              : undefined,
        },
      );

      const expectedCall: ProgramAgentCallInput = {
        message: "Audit the migration",
        model: "opus 5.5",
        reasoning: "high",
        target: "agent",
      };
      expect(requests[0]?.executeInput).toEqual(expectedCall);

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
