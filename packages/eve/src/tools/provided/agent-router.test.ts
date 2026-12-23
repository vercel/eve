import { beforeEach, describe, expect, it, vi } from "vitest";

import { coreTestSession } from "#testing/core-session.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";
import { agentRouter } from "#tools/provided/agent-router.js";
import { runAgentRouterTask } from "#execution/tools/agent-router.js";
import { decideFor } from "#ai/decide.js";
import type { WorkflowToolContext } from "#tools/workflow-definition.js";

vi.mock("#ai/decide.js", () => ({ decideFor: vi.fn() }));

describe("agentRouter", () => {
  beforeEach(() => vi.clearAllMocks());

  it("defines a task tool", () => {
    const definition = agentRouter();

    expect(definition.availableInSubagents).toBe(false);
    expect(definition.description).toContain("best available subagent");
    expect(definition.task).toBe(runAgentRouterTask);
  });

  it("routes through all workflow agent descriptions", async () => {
    vi.mocked(decideFor).mockResolvedValue({
      answers: { route: { choice: "operator", type: "choice" } },
    } as never);
    const { agent, send } = replyingAgent("operated");
    const abortSignal = new AbortController().signal;
    const ctx = workflowContext({
      abortSignal,
      agent,
      agents: {
        operator: { description: "Execute operational changes." },
        researcher: { description: "Investigate and explain." },
      },
    });

    await expect(runAgentRouterTask({ message: "Deploy the service" }, ctx)).resolves.toBe(
      "operated",
    );
    expect(decideFor).toHaveBeenCalledWith("agent-routing", {
      signal: abortSignal,
      state: { message: "Deploy the service" },
      questions: {
        route: {
          criteria: {
            operator: "Execute operational changes.",
            researcher: "Investigate and explain.",
          },
          instructions: "Which subagent should handle this task?",
          type: "choice",
        },
      },
    });
    expect(agent).toHaveBeenCalledWith("operator");
    expect(send).toHaveBeenCalledWith("Deploy the service", { signal: abortSignal });
  });

  it("ignores agents without descriptions", async () => {
    const { agent, send } = replyingAgent("researched");
    const ctx = workflowContext({
      agent,
      agents: {
        agent: { description: "" },
        researcher: { description: "Investigate and explain." },
      },
    });

    await expect(runAgentRouterTask({ message: "Investigate" }, ctx)).resolves.toBe("researched");
    expect(decideFor).not.toHaveBeenCalled();
    expect(agent).toHaveBeenCalledWith("researcher");
    expect(send).toHaveBeenCalledWith("Investigate", { signal: expect.any(AbortSignal) });
  });

  it("invokes the only available described agent without decision", async () => {
    const { agent, send } = replyingAgent("researched");
    const ctx = workflowContext({
      agent,
      agents: { researcher: { description: "Investigate and explain." } },
    });

    await expect(runAgentRouterTask({ message: "Investigate" }, ctx)).resolves.toBe("researched");
    expect(decideFor).not.toHaveBeenCalled();
    expect(agent).toHaveBeenCalledWith("researcher");
    expect(send).toHaveBeenCalledWith("Investigate", { signal: expect.any(AbortSignal) });
  });

  it("rejects an agent map without descriptions before decision", async () => {
    const ctx = workflowContext({
      agent: vi.fn(),
      agents: { agent: { description: "  " } },
    });

    await expect(runAgentRouterTask({ message: "Route me" }, ctx)).rejects.toThrow(
      "agentRouter requires at least one available agent with a description.",
    );
    expect(decideFor).not.toHaveBeenCalled();
  });

  it("fails when the routed agent's turn is cancelled on its own", async () => {
    const send = vi.fn(async () => ({
      result: async () => ({
        data: undefined,
        reply: undefined,
        sessionEnded: false,
        status: "cancelled" as const,
      }),
    }));
    const ctx = workflowContext({
      agent: vi.fn(() => ({
        cancel: vi.fn(async () => {}),
        ended: new Promise<void>(() => {}),
        send,
        sessionId: undefined,
        status: vi.fn(async () => ({ status: "idle" as const })),
      })),
      agents: { researcher: { description: "Investigate and explain." } },
    });

    await expect(runAgentRouterTask({ message: "Investigate" }, ctx)).rejects.toThrow(
      'Agent "researcher" was cancelled before completing.',
    );
  });

  it("hides root-only router tools from delegated subagents in coreTestSession", async () => {
    const childToolNames: string[][] = [];
    const workerModel = createScriptedModel((options) => {
      childToolNames.push((options.tools ?? []).map((tool) => tool.name));
      return "AGENT-ROUTER-ROOT-COPY-OK";
    });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        subagents: {
          worker: {
            defaultTools: false,
            description: "Handle delegated work without recursive router access.",
            model: workerModel.model,
            tools: {
              router_only: defineTool({
                availableInSubagents: false,
                description: "Root-only tool.",
                execute: () => "root-only",
                inputSchema: { properties: {}, type: "object" },
              }),
            },
          },
        },
        tools: {
          router_only: defineTool({
            availableInSubagents: false,
            description: "Root-only tool.",
            execute: () => "root-only",
            inputSchema: { properties: {}, type: "object" },
          }),
        },
      },
      sessionId: "agent-router-root-only",
      steps: [
        {
          toolCall: {
            id: "route-1",
            input: { prompt: "Return the root-copy marker." },
            name: "worker",
          },
        },
        "AGENT-ROUTER-ROOT-COPY-OK",
      ],
    });

    const result = await session.send("Route this task.");
    expect(result.status).toBe("idle");
    expect(result.settledTurn?.output).toBe("AGENT-ROUTER-ROOT-COPY-OK");
    expect(session.calls[0]?.tools?.some((tool) => tool.name === "router_only")).toBe(true);
    expect(childToolNames).toHaveLength(1);
    expect(childToolNames[0]).not.toContain("router_only");
  });
});

function replyingAgent(message: string) {
  const send = vi.fn(async () => ({
    result: async () => ({
      data: undefined,
      reply: message,
      sessionEnded: false,
      status: "completed" as const,
    }),
  }));
  return {
    agent: vi.fn(() => ({
      cancel: vi.fn(async () => {}),
      ended: new Promise<void>(() => {}),
      send,
      sessionId: undefined,
      status: vi.fn(async () => ({ status: "idle" as const })),
    })),
    send,
  };
}

function workflowContext(
  input: Pick<WorkflowToolContext, "agent" | "agents"> &
    Partial<Pick<WorkflowToolContext, "abortSignal">>,
): WorkflowToolContext {
  return {
    abortSignal: input.abortSignal ?? new AbortController().signal,
    agent: input.agent,
    agents: input.agents,
  } as WorkflowToolContext;
}
