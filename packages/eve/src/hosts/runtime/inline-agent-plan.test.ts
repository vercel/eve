import { describe, expect, it } from "vitest";
import { z } from "zod";

import { defineChannel, disableRoute } from "#definitions/authoring/channel.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { toCoreAgentInput } from "#hosts/runtime/blueprint.js";
import {
  flattenAgentConfigExtensions,
  resolveChannelsFromConfig,
  toServerCoreAgentInput,
} from "#hosts/runtime/lower-agent-config.js";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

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
    expect(embedded.harness).toBeDefined();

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
      expect(JSON.stringify(scripted.calls[0]?.prompt ?? [])).toContain("INLINE_HARNESS_MARKER");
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

  it("flattens extensions idempotently while preserving named instruction slots", () => {
    const scripted = createScriptedModel(["ok"]);
    const raw = defineAgent({
      extensions: {
        acme: {
          instructions: { rules: "From Acme extension." },
        },
      },
      instructions: { persona: "Base persona." },
      model: scripted.model,
    });
    const once = flattenAgentConfigExtensions(raw);
    const twice = flattenAgentConfigExtensions(once);
    expect(twice).toBe(once);
    expect(once.extensions).toBeUndefined();
    expect(once.instructions).toEqual({
      acme__rules: "From Acme extension.",
      persona: "Base persona.",
    });
  });

  it("gates default agent tool to root only and preserves rootOnly on workflow tools", () => {
    const scripted = createScriptedModel(["ok"]);
    const rootCore = createCoreAgent(
      toServerCoreAgentInput(
        {
          model: scripted.model,
          name: "root-agent",
          subagents: { helper: { description: "Helper.", model: scripted.model } },
        },
        "root-agent",
        undefined,
        undefined,
        { workflowRuns: true },
      ),
    );
    expect(rootCore.harness.layers.some((l) => l.staticTools?.has("agent"))).toBe(true);

    const childCore = createCoreAgent(
      toServerCoreAgentInput(
        { description: "Helper.", model: scripted.model },
        "helper",
        undefined,
        "inline:root-agent/subagent:helper",
        { workflowRuns: true },
      ),
    );
    expect(childCore.harness.layers.some((l) => l.staticTools?.has("agent"))).toBe(false);

    const disabledRootCore = createCoreAgent(
      toServerCoreAgentInput(
        { model: scripted.model, name: "disabled-root", tool: false },
        "disabled-root",
        undefined,
        undefined,
        { workflowRuns: true },
      ),
    );
    expect(disabledRootCore.harness.layers.some((l) => l.staticTools?.has("agent"))).toBe(false);

    const wfTool = defineWorkflowTool({
      availableInSubagents: false,
      description: "Root-only workflow tool.",
      execute: async () => "ok",
      inputSchema: z.object({}),
    });
    const wfCore = createCoreAgent(
      toServerCoreAgentInput(
        { model: scripted.model, tools: { root_only_wf: wfTool } },
        "wf-agent",
        undefined,
        undefined,
        { workflowRuns: true },
      ),
    );
    const entry = wfCore.harness.layers
      .find((l) => l.staticTools?.has("root_only_wf"))
      ?.staticTools?.get("root_only_wf");
    expect(entry?.definition.availableInSubagents).toBe(false);
    expect(entry?.definition.rootOnly).toBe(true);
  });

  it("skips disableRoute() sentinels in resolveChannelsFromConfig while keeping active channels", () => {
    const active = defineChannel({
      routes: [
        {
          method: "POST",
          path: "/eve/v1/active",
          handler: async () => new Response("ok"),
        },
      ],
    });
    const resolved = resolveChannelsFromConfig(
      {
        board: disableRoute() as never,
        active,
      },
      "factory",
    );
    expect(resolved.map((c) => c.name)).toEqual(["active"]);
    expect(resolved[0]?.urlPath).toBe("/eve/v1/active");
  });
});
