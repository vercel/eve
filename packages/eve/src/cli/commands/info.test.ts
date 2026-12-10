import { describe, expect, test, vi } from "vitest";
import { z } from "zod";

import { COMPILE_METADATA_KIND, COMPILE_METADATA_VERSION } from "#compiler/artifact-contract.js";
import type { CompileAgentResult } from "#compiler/compile-agent.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { defineSchedule } from "#definitions/authoring/schedule.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { getApplicationInfo } from "#internal/application/paths.js";
import type { ResolvedToolDefinition } from "#runtime/types.js";
import { inspectApplication } from "#services/inspect-application.js";
import { defineTool } from "#tools/definition.js";

import { buildApplicationInfoJson, printApplicationInfo } from "./info.js";

vi.mock("#services/inspect-application.js", () => ({ inspectApplication: vi.fn() }));

const MESSAGING = {
  createSessionRoutePath: "/eve/v1/session",
  sessionMessagesRoutePattern: "/eve/v1/session/:sessionId",
  streamRoutePattern: "/eve/v1/session/:sessionId/stream",
};
const APP_ROOT = "/virtual/app";
const AGENT_ROOT = `${APP_ROOT}/agent`;

async function makeCompiledState(): Promise<CompileAgentResult> {
  const { graph, hostMetadata } = await compileFromMemory({
    agentRoot: AGENT_ROOT,
    appRoot: APP_ROOT,
    model: "openai/gpt-5.4",
    instructions: {
      rules: defineInstructions({ content: "Standing rules.", role: "system" }),
    },
    schedules: {
      "morning-digest": defineSchedule({ cron: "0 9 * * *", content: "Run the digest." }),
    },
    tools: {
      create_ticket: defineTool({
        description: "Create a triage ticket.",
        execute: () => ({ ok: true }),
        inputSchema: { additionalProperties: true, type: "object" },
      }),
      lookup_order: defineTool({
        description: "Look up an order.",
        execute: () => null,
        inputSchema: z.object({ id: z.string() }),
      }),
    },
    name: "triage-bot",
  });
  const digest = { path: "x", sha256: "a".repeat(64) };
  return {
    diagnostics: [],
    graph,
    hostMetadata,
    metadata: {
      compile: { agentEntry: digest },
      discovery: {
        diagnostics: digest,
        manifest: digest,
        sourceGraphHash: "a".repeat(64),
        summary: { errors: 0, warnings: 0 },
      },
      generator: { name: "eve", version: "0.0.0-test" },
      kind: COMPILE_METADATA_KIND,
      status: "ready",
      version: COMPILE_METADATA_VERSION,
    },
    paths: {
      agentEntryPath: `${APP_ROOT}/.eve/compile/agent-entry.mjs`,
      appRoot: APP_ROOT,
      compileDirectoryPath: `${APP_ROOT}/.eve/compile`,
      compileMetadataPath: `${APP_ROOT}/.eve/compile/compile-metadata.json`,
      diagnosticsPath: `${APP_ROOT}/.eve/discovery/diagnostics.json`,
      modelMetadataPath: `${APP_ROOT}/.eve/compile/model-metadata.json`,
      discoveryManifestPath: `${APP_ROOT}/.eve/discovery/agent-discovery-manifest.json`,
      discoveryDirectoryPath: `${APP_ROOT}/.eve/discovery`,
      sandboxPreparedArtifactsPath: `${APP_ROOT}/.eve/compile/sandbox-prepared-artifacts.json`,
    },
    project: { agentRoot: AGENT_ROOT, appRoot: APP_ROOT, layout: "nested" },
  };
}

describe("buildApplicationInfoJson", () => {
  test("projects the effective compiled graph into the JSON contract", async () => {
    const json = buildApplicationInfoJson({
      application: getApplicationInfo(APP_ROOT),
      compiledState: await makeCompiledState(),
      messaging: MESSAGING,
    });

    expect(json).toMatchObject({
      diagnostics: { errors: 0, warnings: 0 },
      instructions: "instructions/rules.ts (system)",
      model: "openai/gpt-5.4",
      schedules: ["morning-digest"],
      status: "ready",
    });
    expect(json.tools).toContain("create_ticket");
    expect(json.toolInputSchemas.root.lookup_order).toEqual({
      additionalProperties: false,
      properties: { id: { type: "string" } },
      required: ["id"],
      type: "object",
    });
    expect(json.toolInputSchemas.root.create_ticket).toEqual({
      additionalProperties: true,
      type: "object",
    });
  });

  test("keys subagent tool input schemas by path so same-named nested subagents stay distinct", async () => {
    const compiledState = await makeCompiledState();
    const toolNamed = (name: string) =>
      compiledState.graph.root.agent.tools.find((tool) => tool.name === name)!;
    const nodesByNodeId = new Map(compiledState.graph.nodesByNodeId);
    const subagent = (name: string, parentNodeId: string, tools: ResolvedToolDefinition[]) => {
      const nodeId = parentNodeId === "__root__" ? name : `${parentNodeId}::${name}`;
      nodesByNodeId.set(nodeId, {
        ...compiledState.graph.root,
        agent: { ...compiledState.graph.root.agent, tools },
        nodeId,
      });
      return { name, nodeId, parentNodeId };
    };
    const json = buildApplicationInfoJson({
      application: getApplicationInfo(APP_ROOT),
      compiledState: {
        ...compiledState,
        graph: { ...compiledState.graph, nodesByNodeId },
        hostMetadata: {
          ...compiledState.hostMetadata,
          subagents: [
            subagent("billing", "__root__", []),
            subagent("red_team", "billing", [toolNamed("lookup_order")]),
            subagent("support", "__root__", []),
            subagent("red_team", "support", [toolNamed("create_ticket")]),
          ] as never,
        },
      },
      messaging: MESSAGING,
    });

    expect(json.toolInputSchemas.subagents).toEqual({
      billing: {},
      "billing/red_team": { lookup_order: toolNamed("lookup_order").modelInputSchema },
      support: {},
      "support/red_team": { create_ticket: toolNamed("create_ticket").modelInputSchema },
    });
    expect(json.channels).toContainEqual(
      expect.objectContaining({ method: "GET", urlPath: "/eve/v1/health" }),
    );
    expect(json.messaging.create).toBe("/eve/v1/session");
    expect(json.artifacts?.agentEntry).toContain("agent-entry.mjs");
  });

  // Regression for #7549: expected failure until `eveVersion` is part of the JSON contract.
  test.fails("includes the installed eve version", () => {
    const json = buildApplicationInfoJson({
      application: getApplicationInfo(APP_ROOT),
      compiledState: null,
      messaging: MESSAGING,
    });

    expect(json).toMatchObject({ eveVersion: resolveInstalledPackageInfo().version });
  });

  test("reports an unavailable contract when the project is not compiled", () => {
    const json = buildApplicationInfoJson({
      application: getApplicationInfo(APP_ROOT),
      compiledState: null,
      messaging: MESSAGING,
    });

    expect(json).toMatchObject({
      appRoot: APP_ROOT,
      artifacts: null,
      channels: [],
      diagnostics: null,
      model: null,
      status: "unavailable",
      tools: [],
    });
  });
});

describe("printApplicationInfo", () => {
  test("reports the effective compiled tool count", async () => {
    const compiledState = await makeCompiledState();
    vi.mocked(inspectApplication).mockResolvedValue({
      application: getApplicationInfo(APP_ROOT),
      compiledState,
      messaging: MESSAGING,
    });
    const output: string[] = [];

    await printApplicationInfo({ log: (message) => output.push(message) }, APP_ROOT);

    expect(output).toHaveLength(1);
    expect(output[0]).toMatch(
      new RegExp(`Tools\\s+${compiledState.graph.root.agent.tools.length} tools?`),
    );
  });
});
