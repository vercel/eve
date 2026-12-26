import { beforeEach, describe, expect, it, vi } from "vitest";

import { registrationOf } from "#execution/core/tool-registration.js";
import { coreTestSession } from "#testing/core-session.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";
import { agentRouter } from "#tools/provided/agent-router.js";
import { decideFor } from "#ai/decide.js";

vi.mock("#ai/decide.js", () => ({ decideFor: vi.fn() }));

describe("agentRouter", () => {
  beforeEach(() => vi.clearAllMocks());

  it("defines a resumable detaching task tool", () => {
    const definition = agentRouter();

    expect(definition.availableInSubagents).toBe(false);
    expect(definition.description).toContain("best available subagent");
    expect(registrationOf(definition)).toMatchObject({
      builtinId: "eve:agent_router",
      detaches: true,
      kind: "durable",
      onSteer: "keep",
    });
  });

  it("routes through all available subagent descriptions via decideFor", async () => {
    vi.mocked(decideFor).mockResolvedValue({
      answers: { route: { choice: "operator", type: "choice" } },
    } as never);
    const operatorModel = createScriptedModel(["operated"], { chunkDelayInMs: null });
    const researcherModel = createScriptedModel(["researched"], { chunkDelayInMs: null });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        subagents: {
          operator: {
            defaultTools: false,
            description: "Execute operational changes.",
            model: operatorModel.model,
          },
          researcher: {
            defaultTools: false,
            description: "Investigate and explain.",
            model: researcherModel.model,
          },
        },
        tools: { route: agentRouter() },
      },
      sessionId: "agent-router-decide",
      steps: [
        { toolCall: { id: "route-1", input: { message: "Deploy the service" }, name: "route" } },
        "All done.",
      ],
    });

    const result = await session.send("Deploy the service");
    expect(result.status).toBe("idle");
    expect(decideFor).toHaveBeenCalledWith("agent-routing", {
      signal: expect.any(AbortSignal),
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
    expect(operatorModel.calls).toHaveLength(1);
    expect(researcherModel.calls).toHaveLength(0);
    const secondPrompt = JSON.stringify(session.calls[1]?.prompt ?? []);
    expect(secondPrompt).toContain("operated");
  });

  it("ignores agents without descriptions and invokes the only described target without decideFor", async () => {
    const researcherModel = createScriptedModel(["researched"], { chunkDelayInMs: null });
    const silentModel = createScriptedModel(["silent"], { chunkDelayInMs: null });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        subagents: {
          silent: {
            defaultTools: false,
            description: "   ",
            model: silentModel.model,
          },
          researcher: {
            defaultTools: false,
            description: "Investigate and explain.",
            model: researcherModel.model,
          },
        },
        tools: { route: agentRouter() },
      },
      sessionId: "agent-router-single",
      steps: [
        { toolCall: { id: "route-1", input: { message: "Investigate" }, name: "route" } },
        "Done.",
      ],
    });

    const result = await session.send("Investigate");
    expect(result.status).toBe("idle");
    expect(decideFor).not.toHaveBeenCalled();
    expect(researcherModel.calls).toHaveLength(1);
    expect(silentModel.calls).toHaveLength(0);
    expect(JSON.stringify(session.calls[1]?.prompt ?? [])).toContain("researched");
  });

  it("rejects routing when no described subagent is available", async () => {
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        subagents: {
          blank: {
            defaultTools: false,
            description: "  ",
            model: createScriptedModel(["unused"], { chunkDelayInMs: null }).model,
          },
        },
        tools: { route: agentRouter() },
      },
      sessionId: "agent-router-empty",
      steps: [
        { toolCall: { id: "route-1", input: { message: "Route me" }, name: "route" } },
        "Handled error.",
      ],
    });

    const result = await session.send("Route me");
    expect(result.status).toBe("idle");
    expect(decideFor).not.toHaveBeenCalled();
    expect(JSON.stringify(session.calls[1]?.prompt ?? [])).toContain(
      "agentRouter requires at least one available agent with a description.",
    );
  });

  it("reports failure when the routed agent fails", async () => {
    const failingModel = createScriptedModel(
      () => {
        throw new Error("subagent crashed");
      },
      { chunkDelayInMs: null },
    );

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        subagents: {
          researcher: {
            defaultTools: false,
            description: "Investigate and explain.",
            model: failingModel.model,
          },
        },
        tools: { route: agentRouter() },
      },
      sessionId: "agent-router-fail",
      steps: [
        { toolCall: { id: "route-1", input: { message: "Investigate" }, name: "route" } },
        "Reported failure.",
      ],
    });

    const result = await session.send("Investigate");
    expect(result.status).toBe("idle");
    const promptText = (session.calls[1]?.prompt ?? [])
      .flatMap((m) =>
        Array.isArray(m.content)
          ? m.content.flatMap((p) => (p.type === "text" ? [p.text] : []))
          : [],
      )
      .join("\n");
    expect(promptText).toContain('Agent "researcher" failed to handle the task.');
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
          route: agentRouter(),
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
            input: { message: "Return the root-copy marker." },
            name: "route",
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
    expect(childToolNames[0]).not.toContain("route");
  });
});
