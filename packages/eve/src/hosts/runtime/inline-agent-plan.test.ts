import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { defineInlineAgent as defineAgent, toCoreAgentInput } from "#hosts/runtime/blueprint.js";
import { toServerCoreAgentInput } from "#hosts/runtime/inline-agent-plan.js";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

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

    const scripted = createScriptedModel(["Hello from inline harness."]);
    const agent = defineAgent({
      defaultTools: false,
      harness: userHarness,
      instructions: "Base inline instruction.",
      model: scripted.model,
    });

    const embedded = toCoreAgentInput(agent, "inline-embedded");
    expect(embedded.harness).toBe(userHarness);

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
      const firstPrompt = JSON.stringify(scripted.calls[0]?.prompt ?? []);
      expect(firstPrompt).toContain("Base inline instruction.");
      expect(firstPrompt).toContain("INLINE_HARNESS_MARKER");
    } finally {
      session.close();
    }
  });

  it("honors extends: false on inline defineAgent({ harness }) identically to disk-compiled agents", async () => {
    const scripted = createScriptedModel(["Naked reply."]);
    const agent = defineAgent({
      defaultTools: false,
      harness: defineHarness({
        extends: false,
        instructions: "CUSTOM_NAKED_INSTRUCTION",
      }),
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

  it("throws a clear error when experimental.compaction is combined with an extends: false harness", () => {
    const agent = defineAgent({
      defaultTools: false,
      experimental: {
        compaction: () => undefined,
      },
      harness: defineHarness({
        extends: false,
        instructions: "Naked harness.",
      }),
      model: createScriptedModel(["ok"]).model,
    });

    expect(() => toServerCoreAgentInput(agent, "inline-conflict")).toThrow(
      /experimental\.compaction.*extends: false/u,
    );
  });
});
