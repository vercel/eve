import { describe, expect, test, vi } from "vitest";
import { z } from "zod";

import type { BuildManifestResult } from "#compiler/build-manifest.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { defineSchedule } from "#definitions/authoring/schedule.js";
import { defineDynamic } from "#dynamic/definition.js";
import { getApplicationInfo } from "#internal/application/paths.js";
import { inspectApplication } from "#services/inspect-application.js";
import { COMPILE_METADATA_KIND, COMPILE_METADATA_VERSION } from "#shared/compile-artifact.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";
import { defineTool, disableTool } from "#tools/definition.js";
import { webSearch } from "#tools/provided/web-search.js";

import { buildApplicationInfoJson, printApplicationInfo } from "./info.js";

vi.mock("#services/inspect-application.js", () => ({ inspectApplication: vi.fn() }));

const MESSAGING = {
  createSessionRoutePath: "/eve/v1/session",
  sessionMessagesRoutePattern: "/eve/v1/session/:sessionId",
  streamRoutePattern: "/eve/v1/session/:sessionId/stream",
};
const APP_ROOT = "/virtual/app";
const AGENT_ROOT = `${APP_ROOT}/agent`;

async function makeCompiledState(): Promise<BuildManifestResult> {
  const { agentConfig, hostMetadata, modelMetadata } = await compileFromMemory({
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
    agentConfig,
    diagnostics: [],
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
    modelMetadata,
    nodeSlots: {},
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
    staticResources: {},
  };
}

describe("buildApplicationInfoJson", () => {
  test("projects the effective compiled manifest into the JSON contract", async () => {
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
    expect(json.toolInputSchemas.root).not.toHaveProperty("web_search");
  });

  test("omits disabled tools, dynamic tools, and provider-managed web_search from toolInputSchemas and excludes disabled/dynamic tools from tools", async () => {
    const compiledState = await makeCompiledState();
    const lookupTool = compiledState.agentConfig.tools!.lookup_order!;
    const json = buildApplicationInfoJson({
      application: getApplicationInfo(APP_ROOT),
      compiledState: {
        ...compiledState,
        agentConfig: {
          ...compiledState.agentConfig,
          disabledTools: ["disabled_by_list"],
          subagents: {
            researcher: {
              model: "openai/gpt-5.4",
              name: "researcher",
              tools: {
                bash: disableTool() as never,
                lookup_order: lookupTool,
                web_search: webSearch({ provider: "native" }),
              },
            },
          },
          tools: {
            ...compiledState.agentConfig.tools,
            bash: disableTool() as never,
            disabled_by_list: lookupTool,
            dynamic_lookup: defineDynamic(() => lookupTool),
            web_search: webSearch({ provider: "native" }),
          },
        },
        hostMetadata: {
          ...compiledState.hostMetadata,
          subagents: [
            { name: "researcher", nodeId: "researcher", parentNodeId: "__root__" },
          ] as never,
        },
      },
      messaging: MESSAGING,
    });

    expect(json.tools).toContain("web_search");
    expect(json.tools).toContain("lookup_order");
    expect(json.tools).not.toContain("bash");
    expect(json.tools).not.toContain("disabled_by_list");
    expect(json.tools).not.toContain("dynamic_lookup");
    expect(json.toolInputSchemas.root).not.toHaveProperty("bash");
    expect(json.toolInputSchemas.root).not.toHaveProperty("disabled_by_list");
    expect(json.toolInputSchemas.root).not.toHaveProperty("dynamic_lookup");
    expect(json.toolInputSchemas.root).not.toHaveProperty("web_search");
    expect(json.toolInputSchemas.root).toHaveProperty("lookup_order");
    expect(json.toolInputSchemas.subagents.researcher).toEqual({
      lookup_order: json.toolInputSchemas.root.lookup_order,
    });
  });

  test("keys subagent tool input schemas by path so same-named nested subagents stay distinct", async () => {
    const compiledState = await makeCompiledState();
    const lookupTool = compiledState.agentConfig.tools!.lookup_order!;
    const ticketTool = compiledState.agentConfig.tools!.create_ticket!;
    const json = buildApplicationInfoJson({
      application: getApplicationInfo(APP_ROOT),
      compiledState: {
        ...compiledState,
        agentConfig: {
          ...compiledState.agentConfig,
          subagents: {
            billing: {
              model: "openai/gpt-5.4",
              name: "billing",
              subagents: {
                red_team: {
                  model: "openai/gpt-5.4",
                  name: "red_team",
                  tools: { lookup_order: lookupTool },
                },
              },
            },
            support: {
              model: "openai/gpt-5.4",
              name: "support",
              subagents: {
                red_team: {
                  model: "openai/gpt-5.4",
                  name: "red_team",
                  tools: { create_ticket: ticketTool },
                },
              },
            },
          },
        },
        hostMetadata: {
          ...compiledState.hostMetadata,
          subagents: [
            { name: "billing", nodeId: "billing", parentNodeId: "__root__" },
            { name: "red_team", nodeId: "billing::red_team", parentNodeId: "billing" },
            { name: "support", nodeId: "support", parentNodeId: "__root__" },
            { name: "red_team", nodeId: "support::red_team", parentNodeId: "support" },
          ] as never,
        },
      },
      messaging: MESSAGING,
    });

    expect(json.toolInputSchemas.subagents).toEqual({
      billing: {},
      "billing/red_team": { lookup_order: json.toolInputSchemas.root.lookup_order },
      support: {},
      "support/red_team": { create_ticket: json.toolInputSchemas.root.create_ticket },
    });
    expect(json.messaging.create).toBe("/eve/v1/session");
    expect(json.artifacts?.agentEntry).toContain("agent-entry.mjs");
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
      new RegExp(`Tools\\s+${Object.keys(compiledState.agentConfig.tools ?? {}).length} tools?`),
    );
  });
});
