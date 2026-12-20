import { describe, expect, it } from "vitest";

import { toServerCoreAgentInput } from "#hosts/runtime/inline-agent-plan.js";
import { sessionAgentFromConfig } from "#hosts/runtime/session-agent-from-config.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

describe("sessionAgentFromConfig subagent inheritance and in-process delegation", () => {
  it("propagates root limits.sessionUsage to durable subagent sessions resolved by nodeId", () => {
    const rootLimit = ({ total }: { readonly total: { readonly inputTokens: number } }) =>
      total.inputTokens >= 1_000;
    const rootConfig = {
      id: "root-agent",
      limits: { sessionUsage: rootLimit },
      model: "openai/gpt-5.4",
      name: "root-agent",
      subagents: {
        worker: {
          description: "Background worker.",
          instructions: "Do work.",
          model: "openai/gpt-5.4",
          subagents: {
            leaf: {
              description: "Nested leaf.",
              instructions: "Finish leaf work.",
              model: "openai/gpt-5.4",
            },
          },
        },
      },
    } as const;

    const worker = sessionAgentFromConfig(rootConfig, {
      compiledArtifactsSource: { appRoot: "/virtual/app", kind: "disk" },
      nodeId: "subagents/worker",
    });
    expect(worker.settings.limits?.sessionUsage).toBe(rootLimit);

    const leaf = sessionAgentFromConfig(rootConfig, {
      compiledArtifactsSource: { appRoot: "/virtual/app", kind: "disk" },
      nodeId: "subagents/worker::subagents/leaf",
    });
    expect(leaf.settings.limits?.sessionUsage).toBe(rootLimit);
  });

  it("resolves in-process subagent childRuntime without double-lookup errors", async () => {
    const root = sessionAgentFromConfig({
      id: "root-agent",
      instructions: "root",
      model: "openai/gpt-5.4",
      name: "root-agent",
      subagents: {
        helper: {
          description: "Helps.",
          instructions: "child",
          model: "openai/gpt-5.4",
        },
      },
    });

    const childRuntime = await root.roster({}).childRuntime(
      {
        action: {
          callId: "call-1",
          description: "Helps.",
          input: {},
          kind: "subagent-call",
          name: "helper",
          nodeId: "subagents/helper",
          subagentName: "helper",
        },
        kind: "local",
        source: { description: "Helps.", type: "local" },
      },
      {},
    );
    expect(childRuntime).toBeDefined();
  });

  it("preserves root-only restrictions, workflowId, and endsTurn on compiled workflow tools", async () => {
    const compiledFn = Object.assign(async () => ({ ok: true }), {
      workflowId: "workflow//./agent/tools/deploy//execute",
    });
    const coreInput = toServerCoreAgentInput(
      {
        model: "openai/gpt-5.4",
        tools: {
          root_workflow: defineWorkflowTool({
            availableInSubagents: false,
            description: "Root-only compiled workflow tool.",
            endsTurn: true,
            execute: compiledFn,
            inputSchema: { properties: {}, type: "object" },
          }),
        },
      },
      "root-agent",
    );
    const layer = coreInput.postLayers?.find((l) => l.id === "inline:root-agent:web-search");
    expect(layer).toBeDefined();
    const resolved = await layer!.resolveTools!({} as never, async () => ({
      connections: [],
      entries: new Map(),
      skills: new Map(),
    }));
    const def = resolved.entries.get("root_workflow")?.definition;
    expect(def?.workflowId).toBe("workflow//./agent/tools/deploy//execute");
    expect(def?.availableInSubagents).toBe(false);
    expect(def?.rootOnly).toBe(true);
    expect(def?.behavior?.availability).toEqual(["root-session"]);
    expect(def?.endsTurn).toBe(true);
  });
});
