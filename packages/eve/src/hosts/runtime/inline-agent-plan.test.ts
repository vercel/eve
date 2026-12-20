import { describe, expect, it } from "vitest";
import { z } from "zod";

import { defineAgent as defineAuthoredAgent } from "#definitions/authoring/agent.js";
import { defineChannel } from "#definitions/authoring/channel.js";
import { defineRemoteAgent } from "#definitions/authoring/remote-agent.js";
import { defineSchedule } from "#definitions/authoring/schedule.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { defineDynamic } from "#dynamic/definition.js";
import {
  resolveRemoteAgentStreamHeaders,
  respondToRemoteAgentSession,
} from "#execution/agent-sessions/remote.js";
import {
  cancelRemoteSessionTurn,
  endRemoteSession,
  sendRemoteSessionMessage,
  startRemoteSession,
} from "#execution/agent-sessions/remote-session.js";
import { holdSessionAgent } from "#execution/session/session-agent.js";
import { remoteReplyHookToken } from "#execution/callback-hook-tokens.js";
import { REMOTE_AGENT_PROTOCOL_VERSION } from "#protocol/remote-agent-protocol.js";
import { toCoreAgentInput } from "#hosts/runtime/blueprint.js";
import { createChannelHandler } from "#hosts/runtime/channel-route.js";
import { memory as runtimeMemory } from "#hosts/runtime/fenced-strategy.js";
import { toServerCoreAgentInput } from "#hosts/runtime/inline-agent-plan.js";
import { createScheduleHandler } from "#hosts/runtime/schedule-handler.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { sessionAgentFromConfig } from "#hosts/runtime/session-agent-from-config.js";
import { createPreparedRuntimeSubagentTool } from "#subagents/registry.js";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const defineAgent = <T>(def: T): T => def;

describe("inline-agent-plan convergence", () => {
  it("preserves user defineAgent({ harness }) in both toServerCoreAgentInput and toCoreAgentInput", async () => {
    let requestSeen = false;
    let callSeen = false;

    const userHarness = defineHarness({
      async call(_ctx, below) {
        callSeen = true;
        return await below();
      },
      async instructions(_ctx, below) {
        return [...(await below()), { text: "INLINE_HARNESS_MARKER" }];
      },
      async request(_ctx, below) {
        requestSeen = true;
        return await below();
      },
    });

    const scripted = createScriptedModel([
      "Hello from browser embedded.",
      "Hello from experimental.",
      "Hello from inline harness.",
    ]);
    const agent = defineAgent({
      defaultTools: false,
      harness: userHarness,
      instructions: "Base inline instruction.",
      model: scripted.model,
    });

    const embedded = toCoreAgentInput(agent, "inline-embedded");
    const embeddedSession = createCoreSession({
      agent: embedded,
      storage: memory(),
    });
    try {
      const embeddedResult = await embeddedSession.send("Hi browser");
      expect(embeddedResult.exit).toMatchObject({ kind: "settled" });
      expect(requestSeen).toBe(true);
      expect(callSeen).toBe(true);
      expect(JSON.stringify(scripted.calls[0]?.prompt ?? [])).toContain("INLINE_HARNESS_MARKER");
    } finally {
      embeddedSession.close();
    }
    requestSeen = false;
    callSeen = false;

    const experimentalAgent = defineAgent({
      experimental: { harness: userHarness },
      instructions: "Base inline instruction.",
      model: scripted.model,
    });
    expect(toCoreAgentInput(experimentalAgent, "inline-exp-embedded").harness).toBeDefined();
    const expServerInput = toServerCoreAgentInput(experimentalAgent, "inline-exp-server");
    const expSession = createCoreSession({
      agent: expServerInput,
      storage: memory(),
    });
    try {
      const expResult = await expSession.send("Hi experimental");
      expect(expResult.exit).toMatchObject({ kind: "settled" });
      expect(requestSeen).toBe(true);
      expect(callSeen).toBe(true);
      expect(JSON.stringify(scripted.calls[1]?.prompt ?? [])).toContain("INLINE_HARNESS_MARKER");
    } finally {
      await expSession.close();
    }
    requestSeen = false;
    callSeen = false;

    const serverInput = toServerCoreAgentInput(agent, "inline-server");
    const session = createCoreSession({
      agent: serverInput,
      storage: memory(),
    });
    try {
      const result = await session.send("Hi");
      expect(result.exit).toMatchObject({ kind: "settled" });
      expect(requestSeen).toBe(true);
      expect(callSeen).toBe(true);
      const firstPrompt = JSON.stringify(scripted.calls.at(-1)?.prompt ?? []);
      expect(firstPrompt).toContain("Base inline instruction.");
      expect(firstPrompt).toContain("INLINE_HARNESS_MARKER");
    } finally {
      session.close();
    }
  });

  it("honors { replace: harness } on inline defineAgent({ harness }) identically to disk-compiled agents", async () => {
    const scripted = createScriptedModel(["Naked reply."]);
    const agent = defineAgent({
      defaultTools: false,
      harness: {
        replace: defineHarness({
          instructions: "CUSTOM_NAKED_INSTRUCTION",
        }),
      },
      instructions: "Authored floor instruction.",
      model: scripted.model,
      skills: [
        {
          content: "Deploy steps.",
          description: "Deploy runbook.",
          name: "deploy-runbook",
        },
      ],
      tools: {
        hidden_ping: defineTool({
          deferred: true,
          description: "Deferred ping.",
          execute: () => ({ pong: true }),
          inputSchema: z.object({}),
        }),
      },
    });

    const serverInput = toServerCoreAgentInput(agent, "inline-naked");
    const core = createCoreAgent(serverInput);
    expect(core.harness.naked).toBe(true);

    const session = createCoreSession({
      agent: serverInput,
      storage: memory(),
    });
    try {
      const result = await session.send("Ping");
      expect(result.exit).toMatchObject({ kind: "settled" });

      const tools = (scripted.calls[0]?.tools ?? []).map((t) => t.name);
      expect(tools).toEqual(["hidden_ping"]);
      expect(tools).not.toContain(SEARCH_TOOL_NAME);
      expect(tools).not.toContain(CALL_TOOL_NAME);
      expect(tools).not.toContain(SKILL_TOOL_NAME);
      expect(tools).not.toContain(TASK_WAIT_TOOL_NAME);
      expect(tools).not.toContain(TASK_CANCEL_TOOL_NAME);

      const prompt = JSON.stringify(scripted.calls[0]?.prompt ?? []);
      expect(prompt).toContain("Authored floor instruction.");
      expect(prompt).toContain("CUSTOM_NAKED_INSTRUCTION");
      expect(prompt).not.toContain("deploy-runbook");
    } finally {
      session.close();
    }
  });

  it("offers eve__search and eve__tool automatically for browser agents with deferred tools", async () => {
    const scripted = createScriptedModel(["Done without calling deferred tool."]);
    const browserInput = toCoreAgentInput(
      {
        defaultTools: false,
        model: scripted.model,
        tools: {
          hidden_lookup: defineTool({
            deferred: true,
            description: "Hidden lookup tool.",
            execute: () => ({ ok: true }),
            inputSchema: z.object({}),
          }),
        },
      },
      "browser-deferred",
    );
    const session = createCoreSession({
      agent: browserInput,
      storage: memory(),
    });
    try {
      const result = await session.send("Hello");
      expect(result.exit).toMatchObject({ kind: "settled" });
      const offered = (scripted.calls[0]?.tools ?? []).map((t) => t.name);
      expect(offered).toContain(SEARCH_TOOL_NAME);
      expect(offered).toContain(CALL_TOOL_NAME);
      expect(offered).not.toContain("hidden_lookup");
    } finally {
      session.close();
    }
  });

  it("mounts AgentConfig channels with composite createChannelHandler and cross-channel to()", async () => {
    const received: string[] = [];
    const scripted = createScriptedModel(["Channel reply."]);
    const beta = defineChannel({
      receive: async (input, ctx) => {
        received.push(String(input.message));
        return await ctx.from(String(input.target.room)).send(input.message, { auth: input.auth });
      },
      routes: [
        {
          handler: async () => Response.json({ from: "beta", ok: true }),
          method: "GET",
          path: "/beta",
        },
      ],
    });
    const alpha = defineChannel({
      routes: [
        {
          handler: async (_req, args) => {
            await args.to(beta, { room: "ops" }).send("ping from alpha", { auth: null });
            return Response.json({ from: "alpha", ok: true });
          },
          method: "POST",
          path: "/alpha",
        },
      ],
    });

    const runtime = createAgent(
      {
        channels: { alpha, beta },
        defaultTools: false,
        model: scripted.model,
      },
      { storage: runtimeMemory() },
    );
    try {
      const handler = createChannelHandler(runtime);
      const resAlpha = await handler(new Request("http://localhost/alpha", { method: "POST" }));
      expect(resAlpha.status).toBe(200);
      expect(await resAlpha.json()).toEqual({ from: "alpha", ok: true });
      expect(received).toEqual(["ping from alpha"]);

      const resBeta = await handler(new Request("http://localhost/beta", { method: "GET" }));
      expect(resBeta.status).toBe(200);
      expect(await resBeta.json()).toEqual({ from: "beta", ok: true });

      const res405 = await handler(new Request("http://localhost/beta", { method: "POST" }));
      expect(res405.status).toBe(405);
    } finally {
      await runtime.close();
    }
  });

  it("dispatches AgentConfig schedules via createScheduleHandler and flattens extensions", async () => {
    const ran: string[] = [];
    const scripted = createScriptedModel([
      { toolCall: { id: "c_ext", input: { value: "hi" }, name: "ops__echo" } },
      "Scheduled done.",
    ]);
    const runtime = createAgent(
      {
        defaultTools: false,
        extensions: {
          ops: {
            instructions: "EXT_INSTRUCTION_MARKER",
            tools: {
              echo: defineTool({
                description: "Echo from extension.",
                execute: async ({ value }: { readonly value: string }) => ({ echoed: value }),
                inputSchema: z.object({ value: z.string() }),
              }),
            },
          },
        },
        model: scripted.model,
        schedules: {
          digest: defineSchedule({
            content: "Run daily digest.",
            cron: "0 9 * * *",
          }),
          ping: defineSchedule({
            cron: "*/5 * * * *",
            run: () => {
              ran.push("ping");
            },
          }),
        },
      },
      { storage: runtimeMemory() },
    );
    try {
      const scheduleHandler = createScheduleHandler(runtime, { secret: "test-cron-secret" });
      const pingRes = await scheduleHandler(
        new Request("http://localhost/ping", {
          headers: { authorization: "Bearer test-cron-secret" },
          method: "POST",
        }),
      );
      expect(pingRes.status).toBe(200);
      expect(await pingRes.json()).toMatchObject({ ok: true, scheduleId: "ping" });
      expect(ran).toEqual(["ping"]);

      const bg: Promise<unknown>[] = [];
      const digestRes = await scheduleHandler(
        new Request("http://localhost/digest", {
          headers: { authorization: "Bearer test-cron-secret" },
          method: "POST",
        }),
        { waitUntil: (p) => void bg.push(p) },
      );
      expect(digestRes.status).toBe(200);
      const digestBody = (await digestRes.json()) as { readonly sessionIds: readonly string[] };
      expect(digestBody.sessionIds).toHaveLength(1);
      await Promise.all(bg);
      expect(JSON.stringify(scripted.calls[0]?.prompt ?? [])).toContain("EXT_INSTRUCTION_MARKER");
    } finally {
      await runtime.close();
    }
  });

  it("mounts static remote subagent tools (eager and deferred) and resolves function RemoteAgentUrl", async () => {
    const scripted = createScriptedModel(["ok"]);
    const config = {
      defaultTools: false,
      model: scripted.model,
      name: "coordinator",
      subagents: {
        billing: defineRemoteAgent({
          description: "Handles billing questions.",
          headers: { "x-billing-key": "secret" },
          url: () => "https://billing.example.test",
        }),
        legal: defineRemoteAgent({
          description: "Handles legal reviews.",
          tool: "deferred" as const,
          url: async () => "https://legal.example.test",
        }),
      },
    };
    const session = createCoreSession({
      agent: toServerCoreAgentInput(config, "coordinator"),
      storage: memory(),
    });
    await session.send("Hi");
    const advertisedNames = (scripted.calls[0]?.tools ?? [])
      .map((tool) => ("name" in tool ? tool.name : ""))
      .filter(Boolean);
    expect(advertisedNames).toContain("billing");
    expect(advertisedNames).not.toContain("legal");
    expect(advertisedNames).toContain(SEARCH_TOOL_NAME);
    expect(advertisedNames).toContain(CALL_TOOL_NAME);

    const sessionAgent = sessionAgentFromConfig(config, { name: "coordinator" });
    const subagentRegistry = sessionAgent.roster({}).remote!;
    const billingNode = subagentRegistry.subagentsByName.get("billing")?.definition;
    expect(billingNode?.kind).toBe("remote");
    if (billingNode?.kind === "remote") {
      expect(typeof billingNode.resolveUrl).toBe("function");
      const fetchedUrls: string[] = [];
      const originalFetch = globalThis.fetch;
      const releaseAgent = holdSessionAgent(sessionAgent);
      globalThis.fetch = (async (input: string | URL | Request) => {
        const href =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        fetchedUrls.push(href);
        if (href.endsWith("/session")) {
          return Response.json({
            deliveryId: "d-start",
            ok: true,
            protocolVersion: REMOTE_AGENT_PROTOCOL_VERSION,
            sessionId: "remote-s-1",
          });
        }
        if (href.endsWith("/cancel")) {
          return Response.json({ ok: true, status: "no_active_turn" });
        }
        if (href.endsWith("/reset")) {
          return Response.json({ ok: true, previousSessionId: "remote-s-1", status: "reset" });
        }
        return Response.json({ deliveryId: "d-cont", ok: true, sessionId: "remote-s-1" });
      }) as typeof fetch;
      try {
        const context = {
          agent: sessionAgent.reference,
          capabilities: { requestInput: true },
          dynamicSelections: {},
          parent: { callId: "call-1", sessionId: "parent-1" },
          schedule: undefined,
          trace: { conversationId: "conv-1" },
        } as never;
        const started = await startRemoteSession(
          {
            auth: { current: null, initiator: null },
            context,
            key: "k-1",
            replyTo: remoteReplyHookToken("1"),
            roster: sessionAgent.roster({}),
            target: {
              action: {
                callId: "call-1",
                description: "Handles billing questions.",
                input: { message: "Check invoice." },
                kind: "remote-agent-call",
                name: "billing",
                nodeId: billingNode.nodeId,
                remoteAgentName: "billing",
              },
              kind: "remote",
            },
          },
          { callbackBaseUrl: "https://parent.example.test", operationId: "op-1" },
        );
        expect(started.address.kind).toBe("remote");
        if (started.address.kind === "remote") {
          expect(started.address.url).toBe("https://billing.example.test");

          const streamHeaders = await resolveRemoteAgentStreamHeaders({
            name: started.address.name,
            resolverId: started.address.resolverId,
            subagentRegistry,
            url: started.address.url,
          });
          expect(streamHeaders).toEqual({ "x-billing-key": "secret" });

          await respondToRemoteAgentSession({
            auth: null,
            headers: streamHeaders,
            remote: {
              name: started.address.name,
              resolverId: started.address.resolverId,
              sessionId: started.address.sessionId,
              url: started.address.url,
            },
            responses: [{ interactionId: "i-1", text: "Approved" }],
          });
          await sendRemoteSessionMessage(
            {
              address: started.address,
              auth: { current: null, initiator: null },
              context,
              key: "k-1",
              message: "Follow up.",
              replyTo: remoteReplyHookToken("2"),
            },
            "idem-1",
          );
          await cancelRemoteSessionTurn(context, started.address);
          await endRemoteSession(context, started.address);
        }
      } finally {
        releaseAgent();
        globalThis.fetch = originalFetch;
      }
      expect(fetchedUrls).toEqual([
        "https://billing.example.test/eve/v1/session",
        "https://billing.example.test/eve/v1/session/remote-s-1",
        "https://billing.example.test/eve/v1/session/remote-s-1",
        "https://billing.example.test/eve/v1/session/remote-s-1/cancel",
        "https://billing.example.test/eve/v1/session/remote-s-1/reset",
      ]);
    }
  });

  it("aligns dynamic subagent nodeIds between inline-agent-plan and sessionAgentFromConfig roster and creates dynamic child runtimes", async () => {
    const scripted = createScriptedModel(["ok"]);
    const config = {
      defaultTools: false,
      model: scripted.model,
      name: "parent-agent",
      subagents: {
        helper: defineDynamic(() =>
          defineAuthoredAgent({
            description: "Dynamic helper subagent.",
            model: "openai/gpt-5.4-mini",
            modelContextWindowTokens: 128_000,
          }),
        ),
      },
    };
    const session = createCoreSession({
      agent: toServerCoreAgentInput(config, "parent-agent"),
      storage: memory(),
    });
    await session.send("Hi");
    const advertisedNames = (scripted.calls[0]?.tools ?? [])
      .map((tool) => ("name" in tool ? tool.name : ""))
      .filter(Boolean);
    expect(advertisedNames).toContain("helper");

    const agent = sessionAgentFromConfig(config, { name: "parent-agent" });
    const harness = await agent.harness();
    const dynamicLayer = harness.layers.find((layer) => layer.id === "subagent:subagents/helper");
    expect(dynamicLayer).toBeDefined();

    const prepared = createPreparedRuntimeSubagentTool({
      description: "Dynamic helper subagent.",
      exportName: "default",
      kind: "subagent",
      logicalPath: "subagents/helper.ts",
      name: "helper",
      nodeId: "subagents/helper",
      sourceId: "inline:parent-agent:subagent:helper",
      sourceKind: "module",
    });
    const roster = agent.roster({
      "subagents/helper": {
        agentConfig: {
          description: "Dynamic helper subagent.",
          model: { id: "openai/gpt-5.4-mini" },
        },
        kind: "subagent",
        prepared,
      },
    });
    const action = roster.resolveAction("call-1", { message: "Help out", target: "helper" });
    expect(action.kind).toBe("subagent-call");
    if (action.kind === "subagent-call") {
      expect(action.nodeId).toBe("subagents/helper");
      const target = roster.startTarget(action, true);
      expect(target.kind).toBe("local");
      if (target.kind === "local") {
        const childRuntime = roster.childRuntime(target, undefined);
        expect(childRuntime.agent).toBeDefined();
        expect(childRuntime.agent?.name).toBe("helper");
        expect(childRuntime.agent?.nodeId).toBe("subagents/helper");
      }
    }
  });
});
