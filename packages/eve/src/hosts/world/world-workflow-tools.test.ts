import { describe, expect, it } from "vitest";
import { z } from "zod";

import { defineDynamic } from "#dynamic/definition.js";
import { createCoreAgent } from "#embed/core-agent.js";
import {
  registerHost,
  registerInProcessRemoteBinding,
  resumeRoutedHook,
} from "#execution/hosts.js";
import type { WorkflowToolRunInput } from "#execution/tools/workflow/types.js";
import { toServerCoreAgentInput } from "#hosts/runtime/lower-agent-config.js";
import { createRuntimeStepLifecycle } from "#hosts/runtime/step-lifecycle.js";
import { createRunIo } from "#hosts/world/world-actor-io.js";
import type { WorldPort, WorldQueueOptions } from "#hosts/world/world-port.js";
import { createWorldAgentRuntime } from "#hosts/world/world-subagents.js";
import {
  createWorldActorInboxRoute,
  createWorldWorkflowToolContinuationDriver,
  parseWorldActorInboxAddress,
  parseWorldActorInboxToken,
  WORLD_ACTOR_INBOX_PREFIX,
  worldActorInboxToken,
} from "#hosts/world/world-workflow-tools.js";
import { defineRemoteAgent } from "#shared/remote-agent.js";
import { HookNotFoundError } from "#shared/run-errors.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { createSimulatedWorld } from "#testing/simulated-world.js";
import { agentRouter } from "#tools/provided/agent-router.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

function createWorkflowToolHarness(input: {
  readonly followRouting?: boolean;
  readonly hookPrefix: string;
  readonly instructions: string;
  readonly model: ReturnType<typeof createScriptedModel>["model"];
  readonly name: string;
  readonly queueNamespace?: string;
  readonly runId: string;
  readonly startTime: number;
  readonly tools: NonNullable<Parameters<typeof toServerCoreAgentInput>[0]["tools"]>;
}) {
  let clock = input.startTime;
  const sim = createSimulatedWorld({ now: () => clock });
  const queueOptionsSeen: WorldQueueOptions[] = [];
  const baseWorld = sim.world as WorldPort;
  const world: WorldPort =
    input.followRouting === true
      ? {
          ...baseWorld,
          capabilities: { ...baseWorld.capabilities, queueFollowRouting: true },
          async queue(topic, message, options) {
            if (options !== undefined) queueOptionsSeen.push(options);
            return await baseWorld.queue(topic, message, options);
          },
        }
      : baseWorld;
  const io = createRunIo(
    {
      ...(input.queueNamespace !== undefined && { queueNamespace: input.queueNamespace }),
      world,
    },
    9,
  );
  const startedRuns: WorkflowToolRunInput[] = [];
  const lifecycle = createRuntimeStepLifecycle();
  const coreInput = toServerCoreAgentInput(
    {
      instructions: input.instructions,
      model: input.model,
      modelContextWindowTokens: 128_000,
      name: input.name,
      tools: input.tools,
    },
    input.name,
    lifecycle,
    undefined,
    { workflowTools: true },
  );
  const driver = createWorldWorkflowToolContinuationDriver({
    queueNamespace: input.queueNamespace,
    startRun: async (req) => {
      const hookToken = req.hookToken ?? `${input.hookPrefix}:${req.callId}`;
      startedRuns.push({ ...req, hookToken });
      return { hookToken, runId: input.runId };
    },
  });
  const runtime = createWorldAgentRuntime(coreInput, {
    extraContinuationDrivers: [driver],
    now: () => clock,
    ...(input.queueNamespace !== undefined && { queueNamespace: input.queueNamespace }),
    world,
  });
  const unregister = registerHost(
    createWorldActorInboxRoute({ io, queueNamespace: input.queueNamespace }),
  );
  return {
    advance(ms: number) {
      clock += ms;
    },
    async assistantTexts(sessionId: string) {
      const history = await runtime.history(sessionId);
      return history
        .filter((m) => m.role === "assistant")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
    },
    async close() {
      unregister();
      await lifecycle.close();
    },
    io,
    queueOptionsSeen,
    runtime,
    sim,
    startedRuns,
  };
}

describe("world-workflow-tools bridge", () => {
  it("formats and parses eve:actor:inbox: tokens unambiguously", () => {
    expect(WORLD_ACTOR_INBOX_PREFIX).toBe("eve:actor:inbox:");
    const token = worldActorInboxToken("sess-42");
    expect(token).toBe("eve:actor:inbox:sess-42");
    expect(parseWorldActorInboxToken(token)).toBe("sess-42");
    expect(parseWorldActorInboxAddress(token)).toEqual({ sessionId: "sess-42" });

    const withColons = worldActorInboxToken("tenant:thread:42");
    expect(withColons).toBe("eve:actor:inbox:tenant:thread:42");
    expect(parseWorldActorInboxAddress(withColons)).toEqual({ sessionId: "tenant:thread:42" });

    const namespaced = worldActorInboxToken("wrun_123", "eveactor61");
    expect(namespaced).toBe("eve:actor:inbox:ns=eveactor61:wrun_123");
    expect(parseWorldActorInboxToken(namespaced)).toBe("wrun_123");
    expect(parseWorldActorInboxAddress(namespaced)).toEqual({
      queueNamespace: "eveactor61",
      sessionId: "wrun_123",
    });

    const namespacedWithColons = worldActorInboxToken("tenant:sub:1", "custom-ns");
    expect(parseWorldActorInboxAddress(namespacedWithColons)).toEqual({
      queueNamespace: "custom-ns",
      sessionId: "tenant:sub:1",
    });

    expect(parseWorldActorInboxAddress("eve:actor:inbox:eveactor61:wrun_123")).toEqual({
      queueNamespace: "eveactor61",
      sessionId: "wrun_123",
    });

    expect(parseWorldActorInboxToken("eve:actor:inbox:")).toBeUndefined();
    expect(parseWorldActorInboxToken("eve:actor:inbox::wrun_123")).toBeUndefined();
    expect(parseWorldActorInboxToken("eve:actor:inbox:ns=:")).toBeUndefined();
    expect(parseWorldActorInboxToken("eve:actor:inbox:ns=foo:")).toBeUndefined();
    expect(parseWorldActorInboxToken("eve:actor:inbox:ns=foo")).toBeUndefined();
    expect(parseWorldActorInboxToken("eve:actor:inbox:eveactor61:")).toBeUndefined();
    expect(parseWorldActorInboxToken("eve:session:sess-42")).toBeUndefined();
  });

  it("falls back and caches pinned routing when Vqs-Routing: follow returns ForbiddenError", async () => {
    const sim = createSimulatedWorld({ now: () => 1_000_000 });
    const calls: WorldQueueOptions[] = [];
    const baseWorld = sim.world as WorldPort;
    const world: WorldPort = {
      ...baseWorld,
      capabilities: {
        ...baseWorld.capabilities,
        queueFollowRouting: true,
      },
      resolveLatestDeploymentId: async () => "dpl_latest_prod",
      async queue(topic, message, options) {
        if (options !== undefined) calls.push(options);
        if (options?.routing === "follow") {
          const err = new Error("Vqs-Routing: follow is not enabled for this project");
          err.name = "ForbiddenError";
          throw err;
        }
        return await baseWorld.queue(topic, message, options);
      },
    };
    const io = createRunIo({ world }, 9);
    const handle = await io.open("sess-fallback", true);
    expect(handle).toBeDefined();
    await io.enqueue(handle!, { eve: 1, reason: "drive", sessionId: "sess-fallback" });
    await io.enqueue(
      handle!,
      { eve: 1, reason: "drive", sessionId: "sess-fallback" },
      { routing: "follow" },
    );
    expect(calls.map((c) => ({ deploymentId: c.deploymentId, routing: c.routing }))).toEqual([
      { deploymentId: undefined, routing: "follow" },
      { deploymentId: "dpl_latest_prod", routing: undefined },
      { deploymentId: "dpl_latest_prod", routing: undefined },
    ]);
  });

  it("bridges foreground defineWorkflowTool runs through createWorldActorInboxRoute", async () => {
    const wfTool = defineWorkflowTool({
      description: "Compute a durable sum.",
      execute: async (input: { readonly a: number; readonly b: number }) => ({
        sum: input.a + input.b,
      }),
      inputSchema: z.object({ a: z.number(), b: z.number() }),
    });

    const harness = createWorkflowToolHarness({
      followRouting: true,
      hookPrefix: "eve:wf",
      instructions: "Use add_wf to add numbers.",
      model: createScriptedModel([
        { toolCall: { id: "call-add-1", input: { a: 7, b: 5 }, name: "add_wf" } },
        "The durable sum is 12.",
      ]).model,
      name: "wf-world-agent",
      runId: "wrun_wf_add_1",
      startTime: 1_000_000,
      tools: { add_wf: wfTool },
    });

    try {
      const parked = await harness.runtime.deliver("s-wf-fg", { message: "Add 7 and 5" });
      expect(parked.exit?.kind).toBe("waiting");
      expect(harness.startedRuns).toHaveLength(1);
      expect(harness.startedRuns[0]?.owner.inbox).toBe("eve:actor:inbox:s-wf-fg");
      expect(harness.startedRuns[0]?.toolName).toBe("add_wf");

      const started = harness.startedRuns[0]!;
      const beforeQueueCount = harness.sim.queued.length;
      await resumeRoutedHook(started.owner.inbox, {
        from: {
          callId: started.callId,
          input: started.input,
          runId: "wrun_wf_add_1",
          sequence: started.session.turn.sequence,
          stepIndex: started.stepIndex,
          toolName: started.toolName,
          turnId: started.session.turn.id,
        },
        kind: "outcome",
        result: { output: { sum: 12 }, status: "completed" },
      });

      expect(harness.sim.queued.length).toBeGreaterThan(beforeQueueCount);
      expect(harness.queueOptionsSeen.at(-1)?.routing).toBe("follow");

      const wakeMessage = harness.sim.queued.at(-1)!.message;
      harness.advance(100);
      await harness.runtime.handleQueueMessage(wakeMessage);

      expect(
        (await harness.assistantTexts("s-wf-fg")).some((t) => t.includes("The durable sum is 12.")),
      ).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it("bridges detached serve workflow-batch replies through eve:actor:inbox:", async () => {
    const serveTool = defineWorkflowTool({
      description: "Long-lived worker service.",
      inputSchema: z.object({ prompt: z.string() }),
      serve: async () => undefined,
    });

    const harness = createWorkflowToolHarness({
      hookPrefix: "eve:task",
      instructions: "Start the worker service.",
      model: createScriptedModel([
        { toolCall: { id: "call-serve-1", input: { prompt: "boot" }, name: "worker" } },
        "Worker started.",
        "Worker replied: ready.",
      ]).model,
      name: "serve-world-agent",
      runId: "wrun_wf_serve_1",
      startTime: 2_000_000,
      tools: { worker: serveTool },
    });

    try {
      const first = await harness.runtime.deliver("s-wf-serve", { message: "Boot worker" });
      expect(harness.startedRuns).toHaveLength(1);
      const started = harness.startedRuns[0]!;
      expect(started.owner.inbox).toBe("eve:actor:inbox:s-wf-serve");
      expect(started.entry.entryPoint).toBe("serve");
      const taskId = started.entry.entryPoint === "serve" ? started.entry.taskId : undefined;
      expect(taskId).toBeDefined();
      expect(first.exit?.kind).toBe("waiting");

      const from = {
        callId: started.callId,
        input: started.input,
        runId: "wrun_wf_serve_1",
        sequence: started.session.turn.sequence,
        stepIndex: started.stepIndex,
        taskId,
        toolName: started.toolName,
        turnId: started.session.turn.id,
      };
      await resumeRoutedHook(started.owner.inbox, {
        kind: "workflow-batch",
        messages: [
          { from, kind: "started" },
          { callIds: [started.callId], from, kind: "reply", output: "ready" },
        ],
      });

      const wakeMessage = harness.sim.queued.at(-1)!.message;
      harness.advance(100);
      await harness.runtime.handleQueueMessage(wakeMessage);

      expect(
        (await harness.assistantTexts("s-wf-serve")).some((t) =>
          t.includes("Worker replied: ready."),
        ),
      ).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it("ignores inbox tokens addressed to a different agent queueNamespace", async () => {
    const { world } = createSimulatedWorld({ now: () => 20_000 });
    const ioA = createRunIo({ queueNamespace: "eveactor61", world: world as WorldPort }, 9);
    const ioB = createRunIo({ queueNamespace: "eveactor62", world: world as WorldPort }, 9);
    await ioB.open("sess-b", true);

    const routeA = createWorldActorInboxRoute({ io: ioA, queueNamespace: "eveactor61" });
    const routeB = createWorldActorInboxRoute({ io: ioB, queueNamespace: "eveactor62" });

    const tokenForB = worldActorInboxToken("sess-b", "eveactor62");
    expect(await routeA.deliver(tokenForB, { callId: "c1" })).toBeUndefined();
    expect(await routeB.deliver(tokenForB, { callId: "c1" })).toBe("delivered");
  });

  it("returns gone for unknown sessions and ignores non-actor tokens", async () => {
    const { world } = createSimulatedWorld({ now: () => 10_000 });
    const io = createRunIo({ world: world as WorldPort }, 9);
    const route = createWorldActorInboxRoute({ io });

    expect(await route.deliver("eve:other:token", { kind: "started" })).toBeUndefined();

    const unregister = registerHost(route);
    try {
      await expect(
        resumeRoutedHook(worldActorInboxToken("missing-session"), {
          callId: "c1",
          payload: { ok: true },
        }),
      ).rejects.toThrow(HookNotFoundError);
    } finally {
      unregister();
    }
  });

  it("lowers defineRemoteAgent, self-agent, dynamic subagents, agent_router, and local subagents cleanly with workflowTools", async () => {
    const lifecycle = createRuntimeStepLifecycle();
    try {
      const model = createScriptedModel(["ok"]).model;
      const coreInput = toServerCoreAgentInput(
        {
          model,
          modelContextWindowTokens: 128_000,
          name: "router-root",
          subagents: {
            dyn: defineDynamic(() => ({
              description: "Dynamic helper.",
              model,
            })),
            local_helper: {
              description: "Local child session helper.",
              model,
            },
            remote_ext: defineRemoteAgent({
              description: "Remote specialist.",
              url: "https://remote.example.com",
            }),
          },
          tools: {
            agent_router: agentRouter(),
          },
        },
        "router-root",
        lifecycle,
        undefined,
        { workflowTools: true },
      );

      expect(coreInput.subagents).toBeDefined();
      expect(Object.keys(coreInput.subagents ?? {})).toEqual(["local_helper"]);

      const core = createCoreAgent(coreInput);
      const staticToolNames = new Set(
        core.harness.layers.flatMap((layer) => [...(layer.staticTools?.keys() ?? [])]),
      );
      expect(staticToolNames.has("agent")).toBe(true);
      expect(staticToolNames.has("agent_router")).toBe(true);
      expect(staticToolNames.has("remote_ext")).toBe(true);
      expect(core.harness.layers.some((layer) => layer.id === "subagent:subagents/dyn")).toBe(true);
    } finally {
      await lifecycle.close();
    }
  });

  it("resolves remote child bindings via WorldAgentRuntime.readChildBinding", async () => {
    const { world } = createSimulatedWorld({ now: () => 50_000 });
    const runtime = createWorldAgentRuntime(
      {
        model: createScriptedModel(["Hello."]).model,
        modelContextWindowTokens: 128_000,
        name: "binding-root",
      },
      { world: world as WorldPort },
    );

    await runtime.deliver("s-binding-parent", { message: "Hi" });
    const runId = await runtime.runIdOf("s-binding-parent");
    expect(runId).toBeDefined();

    const binding = {
      callId: "call-remote-1",
      childSessionId: "child-remote-1",
      name: "remote_ext",
      streamPath: "/api/eve/sessions/child-remote-1/stream",
      url: "https://remote.example.com",
    };
    registerInProcessRemoteBinding(runId!, "child-remote-1", binding);

    expect(await runtime.readChildBinding("s-binding-parent", "child-remote-1")).toEqual(binding);
    expect(await runtime.readChildBinding("s-binding-parent", "unknown-child")).toBeUndefined();
  });
});
