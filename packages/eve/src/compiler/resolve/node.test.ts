import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { CHANNEL_SENTINEL, type CompiledChannel } from "#channel/compiled-channel.js";
import { defineSandbox } from "#definitions/authoring/sandbox.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { defineMemory } from "#memory/index.js";
import {
  collectToolFileSlots,
  createBundledAgentEntry,
  resolveNodeFromModules,
  type StaticNodeDescriptor,
} from "#compiler/resolve/node.js";
import { ResolveAgentError } from "#compiler/resolve/values.js";
import { defineSandboxProvider } from "#sandbox/provider.js";
import { defineDynamicSchedules } from "#schedules/subscription.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import type { AgentSourceOwner, ProgrammaticModuleNamespace } from "#shared/agent-source.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";
import { disableTool } from "#tools/definition.js";
import { webSearch } from "#tools/provided/web-search.js";

const APP_OWNER: AgentSourceOwner = { kind: "application" };

function moduleRef(logicalPath: string): ModuleSourceRef {
  return {
    logicalPath,
    sourceId: logicalPath,
    sourceKind: "module",
  };
}

function sandboxResource() {
  return {
    inheritsParent: true,
    kind: "sandbox" as const,
    owner: APP_OWNER,
    revisionHash: "rev-sandbox",
    source: moduleRef("sandbox.ts"),
  };
}

function baseDescriptor(overrides: Partial<StaticNodeDescriptor> = {}): StaticNodeDescriptor {
  return {
    agentId: "test-agent",
    agentRoot: "/app/agent",
    appRoot: "/app",
    diagnosticsSummary: { errors: 0, warnings: 0 },
    nodeId: ROOT_COMPILED_AGENT_NODE_ID,
    resources: [sandboxResource()],
    workspaceResourceRoot: { logicalPath: "workspace", rootEntries: [] },
    ...overrides,
  };
}

function createLoaders(
  exportsBySourceId: Readonly<Record<string, unknown>> = {},
  namespacesBySourceId: Readonly<Record<string, ProgrammaticModuleNamespace>> = {},
) {
  return {
    loadExport: async (source: ModuleSourceRef) => {
      if (!(source.sourceId in exportsBySourceId)) {
        throw new Error(`Missing test export "${source.sourceId}"`);
      }
      return exportsBySourceId[source.sourceId];
    },
    loadNamespace: async (source: ModuleSourceRef) => {
      if (!(source.sourceId in namespacesBySourceId)) {
        throw new Error(`Missing test namespace "${source.sourceId}"`);
      }
      return namespacesBySourceId[source.sourceId]!;
    },
  };
}

describe("resolveNodeFromModules", () => {
  it("throws when a node has no selected sandbox source", async () => {
    await expect(
      resolveNodeFromModules(baseDescriptor({ resources: [] }), createLoaders()),
    ).rejects.toThrow(/has no selected sandbox source/);
  });

  it("processes schedules before tools so onDisabledTool sees pending schedule collections", async () => {
    const onDisabledTool = vi.fn();
    const alerts = defineDynamicSchedules({
      auth: () => ({}),
      id: "alerts",
      inputSchema: z.object({}),
      run: async () => {},
    } as never);

    await resolveNodeFromModules(
      baseDescriptor({
        resources: [
          { kind: "tool", owner: APP_OWNER, source: moduleRef("tools/alerts.ts") },
          { kind: "schedule", owner: APP_OWNER, source: moduleRef("schedules/alerts.ts") },
          sandboxResource(),
        ],
      }),
      {
        ...createLoaders({
          "schedules/alerts.ts": alerts,
          "tools/alerts.ts": disableTool(),
        }),
        getDisabledTools: () => ["alerts"],
        onDisabledTool,
      },
    );

    expect(onDisabledTool).toHaveBeenCalledTimes(1);
    const [, toolName, pendingCollections] = onDisabledTool.mock.calls[0]!;
    expect(toolName).toBe("alerts");
    expect(pendingCollections).toHaveLength(1);
    expect(pendingCollections[0]?.name).toBe("alerts");
  });

  it("defers memory and schedule collection offersTools until tool slots are collected", async () => {
    const memory = defineMemory({
      provider: {
        recall: {
          "turn.started": async () => undefined,
        },
      },
      scope: "session",
    });
    const alerts = defineDynamicSchedules({
      auth: () => ({}),
      id: "alerts",
      inputSchema: z.object({}),
      run: async () => {},
    } as never);

    const result = await resolveNodeFromModules(
      baseDescriptor({
        disabledTools: ["schedule__alerts"],
        resources: [
          { kind: "memory", owner: APP_OWNER, source: moduleRef("memory/notes.ts") },
          { kind: "schedule", owner: APP_OWNER, source: moduleRef("schedules/alerts.ts") },
          { kind: "tool", owner: APP_OWNER, source: moduleRef("tools/notes.ts") },
          sandboxResource(),
        ],
      }),
      createLoaders({
        "memory/notes.ts": memory,
        "schedules/alerts.ts": alerts,
        "tools/notes.ts": { description: "notes", execute: async () => "ok" },
      }),
    );

    const memDef = result.agent.definitions.find((d) => d.kind === "memory");
    const schedDef = result.agent.definitions.find((d) => d.kind === "schedules");
    expect(memDef && "offersTools" in memDef ? memDef.offersTools : undefined).toBeUndefined();
    expect(
      schedDef && "offersTools" in schedDef ? schedDef.offersTools : undefined,
    ).toBeUndefined();
    expect(
      collectToolFileSlots(result.agent.tools, result.agent.definitions, ["schedule__alerts"]),
    ).toEqual(new Set(["notes", "schedule__alerts"]));
  });

  it("rejects web_search configured by an extension source", async () => {
    const extensionOwner: AgentSourceOwner = {
      kind: "extension",
      mountId: "extensions/ext",
      namespace: "ext",
      packageName: "@acme/ext",
    };

    await expect(
      resolveNodeFromModules(
        baseDescriptor({
          resources: [
            { kind: "tool", owner: extensionOwner, source: moduleRef("tools/web_search.ts") },
            sandboxResource(),
          ],
        }),
        createLoaders({
          "tools/web_search.ts": webSearch({ provider: "exa" }),
        }),
      ),
    ).rejects.toThrow(/Web search cannot be configured by an extension source/);
  });

  it("rejects experimental_events connections on subagent nodes", async () => {
    const connection = defineMcpClientConnection({
      auth: {
        getToken: async () => ({ token: "tok" }),
        vercelConnect: {
          connector: "slack",
          experimental_events: {
            createAdapter: () => ({}),
            verify: async () => true,
          },
        },
      } as never,
      description: "Slack MCP",
      experimental: {
        events: {
          onEvent: async () => {},
        },
      },
      url: "https://mcp.example.com",
    });

    await expect(
      resolveNodeFromModules(
        baseDescriptor({
          nodeId: "subagents/worker",
          resources: [
            {
              kind: "connection",
              owner: APP_OWNER,
              source: { ...moduleRef("connections/slack.ts"), connectionName: "slack" },
            },
            sandboxResource(),
          ],
        }),
        createLoaders({
          "connections/slack.ts": connection,
        }),
      ),
    ).rejects.toThrow(/experimental_events currently requires a root-agent connection/);
  });

  it("rejects schedule collection name colliding with a static schedule", async () => {
    const collection = defineDynamicSchedules({
      auth: () => ({}),
      id: "daily",
      inputSchema: z.object({}),
      run: async () => {},
    } as never);

    await expect(
      resolveNodeFromModules(
        baseDescriptor({
          resources: [
            { kind: "schedule", owner: APP_OWNER, source: moduleRef("schedules/daily.ts") },
            { kind: "schedule", owner: APP_OWNER, source: moduleRef("schedules/col.ts") },
            sandboxResource(),
          ],
        }),
        createLoaders({
          "schedules/col.ts": collection,
          "schedules/daily.ts": { cron: "0 9 * * *", run: async () => {} },
        }),
      ),
    ).rejects.toThrow(/both resolve to the name "daily"/);
  });

  it("rejects duplicate skill names in a node", async () => {
    await expect(
      resolveNodeFromModules(
        baseDescriptor({
          resources: [
            { kind: "skill", owner: APP_OWNER, source: moduleRef("skills/review.ts") },
            { kind: "skill", owner: APP_OWNER, source: moduleRef("skills/review.mts") },
            sandboxResource(),
          ],
        }),
        createLoaders({
          "skills/review.mts": { content: "b", description: "b" },
          "skills/review.ts": { content: "a", description: "a" },
        }),
      ),
    ).rejects.toThrow(/Duplicate skill name "review"/);
  });

  it("wraps loader errors in ResolveAgentError only when wrapErrors is true", async () => {
    const descriptor = baseDescriptor({
      resources: [
        { kind: "tool", owner: APP_OWNER, source: moduleRef("tools/broken.ts") },
        sandboxResource(),
      ],
    });
    const failingLoaders = {
      loadExport: async () => {
        throw new Error("boom");
      },
      loadNamespace: async () => ({}),
    };

    await expect(resolveNodeFromModules(descriptor, failingLoaders)).rejects.toThrow("boom");

    let caught: unknown;
    try {
      await resolveNodeFromModules(descriptor, { ...failingLoaders, wrapErrors: true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ResolveAgentError);
    expect((caught as ResolveAgentError).logicalPath).toBe("tools/broken.ts");
    expect((caught as ResolveAgentError).sourceId).toBe("tools/broken.ts");
  });

  it("throws ResolveAgentError when an effective channel route has no resolved handler", async () => {
    await expect(
      resolveNodeFromModules(
        baseDescriptor({
          effectiveChannelRoutes: [
            {
              kind: "channel",
              logicalPath: "channels/missing.ts",
              method: "POST",
              name: "missing",
              sourceId: "channels/missing.ts",
              sourceKind: "module",
              urlPath: "/hooks/missing",
            },
          ],
        }),
        createLoaders(),
      ),
    ).rejects.toThrow(ResolveAgentError);
  });
});

describe("createBundledAgentEntry", () => {
  it("throws ResolveAgentError when a root node or compiled module namespace is missing", async () => {
    const emptyMetadata: HostBuildMetadata = {
      agentName: "test-agent",
      agentRoot: "/app/agent",
      appRoot: "/app",
      diagnosticsSummary: { errors: 0, warnings: 0 },
      extensionMounts: [],
      externalDependencies: [],
      nodes: {},
      subagents: [],
    };
    const missingNodeEntry = createBundledAgentEntry({
      hostMetadata: emptyMetadata,
      nodes: {},
    });
    await expect(missingNodeEntry.buildGraph()).rejects.toThrow(/Missing bundled agent node/);

    const metadataWithTool: HostBuildMetadata = {
      agentName: "test-agent",
      agentRoot: "/app/agent",
      appRoot: "/app",
      diagnosticsSummary: { errors: 0, warnings: 0 },
      extensionMounts: [],
      externalDependencies: [],
      nodes: {
        [ROOT_COMPILED_AGENT_NODE_ID]: {
          agentRoot: "/app/agent",
          appRoot: "/app",
          bindings: {},
          channelRoutes: { effective: [], preflight: [], shadowed: [] },
          extensionMounts: [],
          externalDependencies: [],
          remoteAgents: [],
          sandboxWorkspaces: [],
          sourceComposition: { entries: [] },
          workspaceResourceRoot: { logicalPath: "workspace", rootEntries: [] },
        },
      },
      subagents: [],
    };
    const missingModuleEntry = createBundledAgentEntry({
      hostMetadata: metadataWithTool,
      nodes: {
        [ROOT_COMPILED_AGENT_NODE_ID]: {
          modules: {},
          resources: [
            { kind: "tool", owner: APP_OWNER, source: moduleRef("tools/echo.ts") },
            sandboxResource(),
          ],
        },
      },
    });
    await expect(missingModuleEntry.buildGraph()).rejects.toThrow(
      /Missing compiled module namespace/,
    );
  });

  it("builds a bundled graph repeatedly from a frozen channel without mutating adapterKind", async () => {
    const frozenAdapter = Object.freeze({ kind: "slack" });
    const frozenChannel: CompiledChannel = Object.freeze({
      __kind: CHANNEL_SENTINEL,
      adapter: frozenAdapter,
      routes: [
        {
          handler: async () => new Response("ok"),
          method: "POST" as const,
          path: "/hooks/bundled-slack",
        },
      ],
    });
    const hostMetadata: HostBuildMetadata = {
      agentName: "test-agent",
      agentRoot: "/app/agent",
      appRoot: "/app",
      diagnosticsSummary: { errors: 0, warnings: 0 },
      extensionMounts: [],
      externalDependencies: [],
      nodes: {
        [ROOT_COMPILED_AGENT_NODE_ID]: {
          agentRoot: "/app/agent",
          appRoot: "/app",
          bindings: {},
          channelRoutes: {
            effective: [
              {
                adapterKind: "slack",
                kind: "channel",
                logicalPath: "channels/slack.ts",
                method: "POST",
                name: "slack",
                sourceId: "channels/slack.ts",
                sourceKind: "module",
                urlPath: "/hooks/bundled-slack",
              },
            ],
            preflight: [],
            shadowed: [],
          },
          extensionMounts: [],
          externalDependencies: [],
          remoteAgents: [],
          sandboxWorkspaces: [],
          sourceComposition: { entries: [] },
          workspaceResourceRoot: { logicalPath: "workspace", rootEntries: [] },
        },
      },
      subagents: [],
    };
    const environment = defineSandboxProvider({
      environment: () => ({
        onSessionEnd: async () => {},
        prepare: async () => null,
        resume: async () => {
          throw new Error("unused");
        },
        start: async () => {
          throw new Error("unused");
        },
      }),
      name: "test-sandbox",
    }).environment();
    const entry = createBundledAgentEntry({
      hostMetadata,
      nodes: {
        [ROOT_COMPILED_AGENT_NODE_ID]: {
          config: {
            compaction: {},
            model: { id: "openai/gpt-5.4" },
            name: "test-agent",
            source: moduleRef("agent.ts"),
          },
          modules: {
            "channels/slack.ts": { default: frozenChannel },
            "sandbox.ts": {
              default: defineSandbox(async () => {
                throw new Error("unused");
              }),
              environment,
            },
          },
          resources: [
            { kind: "channel", owner: APP_OWNER, source: moduleRef("channels/slack.ts") },
            {
              kind: "sandbox",
              owner: APP_OWNER,
              revisionHash: "rev-sandbox",
              source: moduleRef("sandbox.ts"),
            },
          ],
        },
      },
    });

    const first = await entry.buildGraph();
    const second = await entry.buildGraph();

    expect(frozenAdapter.kind).toBe("slack");
    expect(first.root.agent.channels[0]?.adapter?.kind).toBe("channel:slack");
    expect(second.root.agent.channels[0]?.adapter?.kind).toBe("channel:slack");
  });
});
