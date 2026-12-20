import { describe, expect, it } from "vitest";

import {
  assembleNodeConfig,
  createChannelsEntrySource,
  createCompileMetadata,
  createRemoteAgentMetadataIfRemote,
  createStaticAgentEntrySource,
  extractSandboxProviderName,
  type StaticNodeSlotMap,
} from "#compiler/static-agent-entry.js";
import { defineRemoteAgent } from "#definitions/authoring/remote-agent.js";
import { defineSandbox } from "#definitions/authoring/sandbox.js";
import { resolveRuntimeCompilerArtifactPaths } from "#execution/session/runtime-artifacts-source.js";
import { HostSandbox } from "#sandbox/providers/host.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { BUNDLE_FORMAT_VERSION } from "#shared/bundle-format.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";

function minimalHostMetadata(
  overrides: Partial<HostBuildMetadata["nodes"][string]> = {},
): HostBuildMetadata {
  return {
    agentName: "weather",
    agentRoot: "/app/agent",
    appRoot: "/app",
    diagnosticsSummary: { errors: 0, warnings: 0 },
    extensionMounts: [],
    externalDependencies: [],
    nodes: {
      [ROOT_COMPILED_AGENT_NODE_ID]: {
        agentRoot: "/app/agent",
        appRoot: "/app",
        bindings: {
          "agent.ts": {
            backing: {
              externalDependencies: [],
              kind: "filesystem",
              sourcePath: "/app/agent/agent.ts",
            },
            logicalPath: "agent.ts",
            owner: { kind: "application" },
            usage: { compile: true, runtimeEntry: true },
          },
          "tools/forecast.ts": {
            backing: {
              externalDependencies: [],
              kind: "filesystem",
              sourcePath: "/app/agent/tools/forecast.ts",
            },
            logicalPath: "tools/forecast.ts",
            owner: { kind: "application" },
            usage: { compile: true, runtimeEntry: true },
          },
        },
        channelRoutes: { effective: [], preflight: [], shadowed: [] },
        extensionMounts: [],
        externalDependencies: [],
        remoteAgents: [],
        sandboxWorkspaces: [],
        sourceComposition: { entries: [] },
        workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
        ...overrides,
      },
    },
    subagents: [],
  };
}

function minimalSlots(overrides: Partial<StaticNodeSlotMap> = {}): StaticNodeSlotMap {
  return {
    channels: {},
    configSourceId: "agent.ts",
    connections: {},
    hooks: {},
    instructions: [{ kind: "static", sourceId: "instructions.md" }],
    memory: {},
    name: "weather",
    schedules: {},
    skills: {},
    subagents: {},
    tools: { forecast: "tools/forecast.ts" },
    ...overrides,
  };
}

describe("static-agent-entry", () => {
  it("emits inline and factory static ESM entries with relative imports and tagged extension mounts", () => {
    const hostMetadata = minimalHostMetadata({
      bindings: {
        ...minimalHostMetadata().nodes[ROOT_COMPILED_AGENT_NODE_ID]!.bindings,
        "ext:gizmo:tools/ping.ts": {
          backing: {
            externalDependencies: [],
            kind: "filesystem",
            mountId: "extensions/gizmo",
            sourcePath: "/app/node_modules/gizmo/tools/ping.ts",
          },
          logicalPath: "tools/gizmo__ping.ts",
          owner: {
            kind: "extension",
            mountId: "extensions/gizmo",
            namespace: "gizmo",
            packageName: "gizmo",
          },
          usage: { compile: true, runtimeEntry: true },
        },
      },
    });
    const nodeSlots = {
      [ROOT_COMPILED_AGENT_NODE_ID]: minimalSlots({
        tools: { forecast: "tools/forecast.ts", gizmo__ping: "ext:gizmo:tools/ping.ts" },
      }),
    };
    const staticResources = { "instructions.md": { content: "Forecast weather." } };

    const inlineSource = createStaticAgentEntrySource({
      agentEntryPath: "/app/.eve/compile/agent-entry.mjs",
      data: "inline",
      hostMetadata,
      nodeSlots,
      staticResources,
    });
    expect(inlineSource).toContain(`export const bundleFormatVersion = ${BUNDLE_FORMAT_VERSION};`);
    expect(inlineSource).toContain('"../../agent/tools/forecast.ts"');
    expect(inlineSource).toContain("?eve-mount=extensions%2Fgizmo");
    expect(inlineSource).toContain("export const agentConfig =");
    expect(inlineSource).toContain("export const agentEntryData =");

    const factorySource = createStaticAgentEntrySource({
      agentEntryPath: "/app/.eve/compile/agent-entry.mjs",
      data: "factory",
      hostMetadata,
      nodeSlots,
      staticResources,
    });
    expect(factorySource).toContain("export const createAgentEntry = (data) =>");
    expect(factorySource).not.toContain("Forecast weather.");
  });

  it("emits channel-only ESM entry importing only root channel bindings", () => {
    const hostMetadata = minimalHostMetadata({
      bindings: {
        "channels/slack.ts": {
          backing: {
            externalDependencies: [],
            kind: "filesystem",
            sourcePath: "/app/agent/channels/slack.ts",
          },
          logicalPath: "channels/slack.ts",
          owner: { kind: "application" },
          usage: { compile: true, runtimeEntry: true },
        },
      },
      channelRoutes: {
        effective: [
          {
            exportName: "default",
            kind: "channel",
            logicalPath: "channels/slack.ts",
            method: "POST",
            name: "slack",
            sourceId: "channels/slack.ts",
            sourceKind: "module",
            urlPath: "/eve/v1/slack",
          },
        ],
        preflight: [],
        shadowed: [],
      },
    });
    const channelsSource = createChannelsEntrySource({
      agentEntryPath: "/app/.eve/compile/channels-entry.mjs",
      channelsLoaderImportSpecifier: "eve/internal/bundled-channels-loader",
      hostMetadata,
    });
    expect(channelsSource).toContain('"../../agent/channels/slack.ts"');
    expect(channelsSource).toContain("export const createRootChannels = (data) =>");
  });

  it("assembles node configs, sandbox providers, remote agent metadata, and deterministic compile metadata", () => {
    const hostEnv = HostSandbox.environment();
    const selector = defineSandbox(() => hostEnv.open());
    const config = assembleNodeConfig(
      minimalSlots({ sandboxSourceId: "sandbox.ts" }),
      new Map([
        ["agent.ts", { default: { model: "openai/gpt-5.4", name: "weather" } }],
        ["tools/forecast.ts", { default: { description: "Forecast", execute: () => "sunny" } }],
        ["sandbox.ts", { default: selector, environment: hostEnv }],
      ]),
      { "instructions.md": { content: "Be concise." } },
      new Map(),
    );
    expect(config.name).toBe("weather");
    expect(config.tools).toHaveProperty("forecast");
    expect(config.instructions).toEqual([{ content: "Be concise." }]);
    expect(extractSandboxProviderName(config.sandbox)).toBe("host");
    expect(extractSandboxProviderName(hostEnv)).toBe("host");

    const remote = createRemoteAgentMetadataIfRemote({
      binding: minimalHostMetadata().nodes[ROOT_COMPILED_AGENT_NODE_ID]!.bindings["agent.ts"]!,
      childId: "subagents/billing",
      exportedValue: defineRemoteAgent({
        description: "Handles billing",
        url: "https://billing.example.com",
      }),
      logicalPath: "subagents/billing.ts",
      owner: { kind: "application" },
      parentNodeId: ROOT_COMPILED_AGENT_NODE_ID,
      sourceId: "subagents/billing.ts",
      subagentId: "billing",
    });
    expect(remote).toMatchObject({
      description: "Handles billing",
      name: "billing",
      url: "https://billing.example.com",
    });

    const paths = resolveRuntimeCompilerArtifactPaths("/app");
    const metadata = createCompileMetadata({
      agentEntrySource: "export const x = 1;\n",
      appRoot: "/app",
      diagnosticsArtifactJson: "{}\n",
      diagnosticsSummary: { errors: 0, warnings: 0 },
      discoveryManifestJson: "{}\n",
      paths,
    });
    expect(metadata.bundleFormatVersion).toBe(BUNDLE_FORMAT_VERSION);
    expect(metadata.status).toBe("ready");
    expect(metadata.compile.agentEntry.path).toBe(".eve/compile/agent-entry.mjs");
  });
});
