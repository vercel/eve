import { beforeEach, describe, expect, it, vi } from "vitest";

import { registrationOf } from "#execution/core/tool-registration.js";
import { toServerCoreAgentInput } from "#hosts/runtime/lower-agent-config.js";
import { coreTestSession } from "#testing/core-session.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";
import { agentRouter } from "#tools/provided/agent-router.js";
import { decideFor } from "#ai/decide-core.js";

vi.mock("#ai/decide-core.js", () => ({ decideFor: vi.fn() }));

describe("agentRouter", () => {
  beforeEach(() => vi.clearAllMocks());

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
    const routerOnly = defineTool({
      availableInSubagents: false,
      description: "Root-only tool.",
      execute: () => "root-only",
      inputSchema: { properties: {}, type: "object" },
    });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        subagents: {
          worker: {
            defaultTools: false,
            description: "Handle delegated work without recursive router access.",
            model: workerModel.model,
            tools: { router_only: routerOnly },
          },
        },
        tools: { route: agentRouter(), router_only: routerOnly },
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

  it("persists the chosen target before dispatching so replayed dispatch reuses the same target without re-running decideFor", async () => {
    vi.mocked(decideFor)
      .mockResolvedValueOnce({ answers: { route: { choice: "alpha", type: "choice" } } } as never)
      .mockResolvedValueOnce({ answers: { route: { choice: "beta", type: "choice" } } } as never);
    const reg = registrationOf(agentRouter());
    const spec = reg?.kind === "durable" ? reg.spec! : undefined;
    const opened: string[] = [];
    const sent: string[] = [];
    const ctx = {
      callId: "route-replay",
      now: () => 1,
      sessions: {
        open: vi.fn(async (_name: string, opts: { readonly agent: string }) => {
          opened.push(opts.agent);
          return { childSessionId: "c1", name: "route-replay", state: "idle", target: opts.agent };
        }),
        send: vi.fn(async (name: string) => {
          sent.push(name);
          return { childSessionId: "c1", name, state: "working", target: "alpha" };
        }),
        targets: vi.fn(async () => ({
          alpha: { description: "Handle alpha tasks." },
          beta: { description: "Handle beta tasks." },
        })),
      },
      signal: new AbortController().signal,
      toolName: "route",
    } as never;

    const first = await spec!.start({ message: "Run job" }, ctx);
    expect("state" in first && first.wait).toEqual({ wakeAt: 0 });
    expect(opened).toEqual([]);
    expect(sent).toEqual([]);

    const chosenState = "state" in first ? first.state : undefined;
    await spec!.resume(chosenState, { kind: "wake", now: 1 }, ctx);
    await spec!.resume(chosenState, { kind: "wake", now: 2 }, ctx);

    expect(decideFor).toHaveBeenCalledTimes(1);
    expect(opened).toEqual(["alpha", "alpha"]);
    expect(sent).toEqual(["route-replay", "route-replay"]);
  });

  it("includes a described root-copy target in embedded router candidates alone and alongside specialists", async () => {
    const createRootCopyModel = (tag: string) => {
      let childCalls = 0;
      const doneMarker = `ROOT-${tag}-DONE`;
      const workMessage = `Handle ${tag} work`;
      const scripted = createScriptedModel(
        (options) => {
          const text = JSON.stringify(options.prompt);
          if (text.includes(doneMarker)) return `Finished ${tag}.`;
          if (
            text.includes(workMessage) &&
            !(options.tools ?? []).some((t) => t.name === "route")
          ) {
            childCalls += 1;
            return doneMarker;
          }
          if (text.includes("Started task")) return `Waiting on ${tag}.`;
          return {
            toolCall: { id: `route-${tag}`, input: { message: workMessage }, name: "route" },
          };
        },
        { chunkDelayInMs: null },
      );
      return { childCalls: () => childCalls, model: scripted.model };
    };

    const solo = createRootCopyModel("solo");
    const soloSession = coreTestSession({
      agent: toServerCoreAgentInput({
        defaultTools: false,
        description: "Handle general tasks directly.",
        model: solo.model,
        tools: { route: agentRouter() },
      }),
      sessionId: "agent-router-root-solo",
      steps: [],
    });

    const soloResult = await soloSession.send("Start solo.");
    expect(soloResult.status).toBe("idle");
    expect(soloResult.settledTurn?.output).toBe("Finished solo.");
    expect(solo.childCalls()).toBe(1);
    expect(decideFor).not.toHaveBeenCalled();

    vi.mocked(decideFor).mockResolvedValue({
      answers: { route: { choice: "agent", type: "choice" } },
    } as never);
    const specialistModel = createScriptedModel(["specialist-unused"], { chunkDelayInMs: null });
    const mixed = createRootCopyModel("mixed");
    const mixedSession = coreTestSession({
      agent: {
        defaultTools: false,
        description: "Generalist root agent.",
        model: mixed.model,
        subagents: {
          specialist: {
            defaultTools: false,
            description: "Specialist agent.",
            model: specialistModel.model,
          },
        },
        tools: { route: agentRouter() },
      },
      sessionId: "agent-router-root-mixed",
      steps: [],
    });

    const mixedResult = await mixedSession.send("Start mixed.");
    expect(mixedResult.status).toBe("idle");
    expect(mixedResult.settledTurn?.output).toBe("Finished mixed.");
    expect(mixed.childCalls()).toBe(1);
    expect(specialistModel.calls).toHaveLength(0);
    expect(decideFor).toHaveBeenCalledWith(
      "agent-routing",
      expect.objectContaining({
        questions: {
          route: expect.objectContaining({
            criteria: {
              agent: "Generalist root agent.",
              specialist: "Specialist agent.",
            },
          }),
        },
      }),
    );
  });
});
