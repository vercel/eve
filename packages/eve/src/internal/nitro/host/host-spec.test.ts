import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveRuntimeCompilerArtifactPaths as resolveCompilerArtifactPaths } from "#execution/session/runtime-artifacts-source.js";
import type { HostBuildMetadata } from "#shared/host-metadata.js";
import { createHostSpec, type HostMode } from "#internal/nitro/host/host-spec.js";
import { createRuntimePluginSource } from "#internal/nitro/host/runtime-plugin.js";
import type { PreparedApplicationHost } from "#internal/nitro/host/types.js";
import {
  EVE_WORKFLOW_FLOW_ROUTE_PATH,
  EVE_WORLD_ACTOR_QUEUE_ROUTE_PATH,
} from "#internal/nitro/host/vercel-build-output-config.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { defineChannel, WS } from "#definitions/authoring/channel.js";
import { defineSandbox } from "#definitions/authoring/sandbox.js";
import { defineDynamicSchedules } from "#schedules/subscription.js";
import { HostSandbox } from "#sandbox/providers/host.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { VercelSandbox } from "#sandbox/providers/vercel.js";
import { defineTool } from "#tools/definition.js";
import { defineDynamic as defineDynamicTool } from "#tools/dynamic.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";
import { attachWorkflowProgramOptions } from "#tools/workflow-program-input.js";
import { z } from "zod";

const APP_ROOT = "/tmp/weather-agent";
const PRODUCTION: HostMode = { preset: undefined };
const VERCEL: HostMode = { preset: "vercel" };

interface AgentVariant {
  readonly externalDependencies?: readonly string[];
  readonly sandbox?: "host" | "just-bash" | "vercel";
  readonly tool?: "dynamic" | "ordinary" | "workflow" | "workflow-program";
  readonly websocket?: boolean;
  readonly dynamicSchedules?: boolean;
}

async function compileAgent(variant: AgentVariant = {}, name = "weather-agent") {
  const agentRoot = `${APP_ROOT}/agent`;
  const sandbox =
    variant.sandbox === undefined
      ? undefined
      : (() => {
          const provider =
            variant.sandbox === "host"
              ? HostSandbox
              : variant.sandbox === "just-bash"
                ? JustBashSandbox
                : VercelSandbox;
          const environment = provider.environment();
          return { environment, default: defineSandbox(() => environment.open()) };
        })();
  const channels =
    variant.websocket === true
      ? { voice: defineChannel({ routes: [WS("/eve/v1/voice/ws", async () => ({ open() {} }))] }) }
      : undefined;
  const schedules =
    variant.dynamicSchedules === true
      ? {
          reminders: defineDynamicSchedules({
            auth: () => null,
            inputSchema: z.object({ task: z.string() }),
            run: async () => {},
            tool: false,
          }),
        }
      : undefined;
  const tools: Record<string, unknown> = {};
  if (variant.tool === "ordinary") {
    tools.weather = defineTool({
      description: "Check the weather.",
      execute: async () => null,
      inputSchema: {},
    });
  }
  if (variant.tool === "dynamic") {
    tools.workflow = defineDynamicTool(() => null);
  }
  if (variant.tool === "workflow" || variant.tool === "workflow-program") {
    const definition = defineWorkflowTool({
      description: "Run a workflow.",
      execute: Object.assign(async () => null, {
        workflowId: "workflow//agent/tools/run-program//execute",
      }),
      inputSchema: {},
    });
    tools["run-program"] =
      variant.tool === "workflow-program"
        ? attachWorkflowProgramOptions(definition, { maxSubagents: 4 })
        : definition;
  }
  const { agentConfig, hostMetadata } = await compileFromMemory({
    agentRoot,
    appRoot: APP_ROOT,
    agent: {
      model: "openai/gpt-5.4",
      ...(variant.externalDependencies && {
        build: { externalDependencies: [...variant.externalDependencies] },
      }),
    },
    ...(channels !== undefined && { channels }),
    model: "openai/gpt-5.4",
    name,
    ...(sandbox !== undefined && { sandbox }),
    ...(schedules !== undefined && { schedules }),
    ...(Object.keys(tools).length > 0 && { tools }),
  });
  return { agentConfig, hostMetadata };
}

type CompiledAgentFixture = {
  readonly agentConfig: RuntimeAgentDefinition;
  readonly hostMetadata: HostBuildMetadata;
};

function withSubagent(
  root: CompiledAgentFixture,
  child: CompiledAgentFixture,
): CompiledAgentFixture {
  const childMeta = child.hostMetadata.nodes.__root__!;
  return {
    agentConfig: {
      ...root.agentConfig,
      subagents: {
        ...root.agentConfig.subagents,
        researcher: {
          ...child.agentConfig,
          description: child.agentConfig.description ?? "Researches questions.",
        },
      },
    },
    hostMetadata: {
      ...root.hostMetadata,
      externalDependencies: [
        ...new Set([
          ...root.hostMetadata.externalDependencies,
          ...child.hostMetadata.externalDependencies,
        ]),
      ],
      nodes: { ...root.hostMetadata.nodes, "root:subagents/researcher": childMeta },
      subagents: [
        {
          description: "Researches questions.",
          entryPath: "subagents/researcher",
          logicalPath: "subagents/researcher/agent.ts",
          name: "researcher",
          nodeId: "root:subagents/researcher",
          owner: { kind: "application" },
          parentNodeId: "__root__",
          rootPath: `${APP_ROOT}/agent/subagents/researcher`,
          sourceId: "subagents/researcher/agent.ts",
          sourceKind: "module",
        },
      ],
    },
  };
}

function spec(
  compiled: CompiledAgentFixture,
  mode: HostMode,
  options: { readonly instrumented?: boolean } = {},
) {
  const host: PreparedApplicationHost = {
    appRoot: APP_ROOT,
    compileResult: {
      agentConfig: compiled.agentConfig,
      hostMetadata: compiled.hostMetadata,
      paths: resolveCompilerArtifactPaths(APP_ROOT),
    } as PreparedApplicationHost["compileResult"],
    compiledArtifacts: {
      bootstrapPath: `${APP_ROOT}/.eve/bootstrap.mjs`,
      workflowWorldPluginPath: `${APP_ROOT}/.eve/workflow-world.mjs`,
      ...(options.instrumented === true && {
        instrumentationPluginPath: `${APP_ROOT}/.eve/instrumentation.mjs`,
      }),
    },
    scheduleRegistrations: [],
    schedules: [],
    workflowBuildDir: `${APP_ROOT}/.eve/workflow`,
  };
  return createHostSpec(host, mode, {
    buildDir: `${APP_ROOT}/.eve/nitro`,
    outputDir: `${APP_ROOT}/.output`,
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("createHostSpec", () => {
  it("adds instrumentation runtime plugin when authored instrumentation is present", async () => {
    const instrumented = spec(await compileAgent(), PRODUCTION, { instrumented: true });
    expect(instrumented.runtimePlugins).toContain("instrumentation");
  });

  it("adds embedded skill files and sandbox shutdown to production hosts", async () => {
    const manifest = await compileAgent();
    const production = spec(manifest, PRODUCTION);

    expect(production.runtimePlugins).toEqual([
      "skill-files",
      "sandbox-shutdown",
      "connection-drain",
    ]);
    expect(spec(manifest, VERCEL).runtimePlugins).not.toContain("connection-drain");
  });

  it.each([
    ["an ordinary tool", "ordinary", false],
    ["a workflow tool", "workflow", false],
    ["a generated-program tool", "workflow-program", true],
    ["a dynamic tool", "dynamic", true],
  ] as const)(
    "installs the workflow sandbox runtime for %s: %s",
    async (_label, tool, expected) => {
      const { runtime } = spec(await compileAgent({ tool }), PRODUCTION);
      expect(runtime.workflowSandbox).toBe(expected);
    },
  );

  it("keeps the workflow sandbox runtime disabled when only dynamic schedules are declared", async () => {
    const { runtime } = spec(await compileAgent({ dynamicSchedules: true }), PRODUCTION);
    expect(runtime.workflowSandbox).toBe(false);
  });

  it.each([
    ["a generated-program tool", "workflow-program"],
    ["a dynamic tool", "dynamic"],
  ] as const)("installs the workflow sandbox runtime for a subagent's %s", async (_label, tool) => {
    const manifest = withSubagent(await compileAgent(), await compileAgent({ tool }, "researcher"));
    expect(spec(manifest, PRODUCTION).runtime.workflowSandbox).toBe(true);
  });

  it.each([
    ["Vercel without a sandbox", VERCEL, undefined, true],
    ["Vercel with Vercel Sandbox", VERCEL, "vercel", true],
    ["Vercel with host sandbox", VERCEL, "host", false],
    ["Vercel with just-bash", VERCEL, "just-bash", false],
    ["a self-hosted build", PRODUCTION, undefined, false],
  ] as const)(
    "prunes local sandbox providers from %s: %s",
    async (_label, mode, sandbox, expected) => {
      const externals = spec(await compileAgent({ sandbox }), mode).externals;
      expect(externals.pruneSandboxProviders).toBe(expected);
    },
  );

  it("traces a configured optional engine and keeps unconfigured ones external and untraced", async () => {
    const configured = spec(await compileAgent({ sandbox: "just-bash" }), PRODUCTION).externals;
    const unconfigured = spec(await compileAgent(), PRODUCTION).externals;

    expect(configured.traceDeps).toEqual(["just-bash"]);
    expect(configured.untracedExternals).toEqual([]);
    expect(unconfigured.traceDeps).toEqual([]);
    expect(unconfigured.untracedExternals).toEqual(["just-bash"]);
  });

  it("traces configured externals from root and subagent configs once in production, never eve itself", async () => {
    const manifest = withSubagent(
      await compileAgent({ externalDependencies: ["fixture-external", "sharp", "sharp", "eve"] }),
      await compileAgent({ externalDependencies: ["subagent-external", "sharp"] }, "researcher"),
    );
    const externals = spec(manifest, PRODUCTION).externals;

    expect(externals.traceDeps).toEqual(["fixture-external*", "sharp*", "subagent-external*"]);
    expect(externals.checkedExternals).toEqual(
      expect.arrayContaining(["fixture-external", "sharp", "subagent-external"]),
    );
  });

  it("fully traces mounted extensions' dependencies in production", async () => {
    const compiled = await compileAgent({ externalDependencies: ["sharp"] });
    const withMount: CompiledAgentFixture = {
      ...compiled,
      hostMetadata: {
        ...compiled.hostMetadata,
        extensionMounts: [
          {
            externalDependencies: ["zod", "sharp"],
            mountId: "extensions/layout",
            mountLogicalPath: "extensions/layout.ts",
            mountSourceId: "extensions/layout.ts",
            mountSourcePath: `${APP_ROOT}/node_modules/layout-extension/dist/extension.mjs`,
            namespace: "layout",
            packageName: "layout-extension",
            sourceRoot: `${APP_ROOT}/node_modules/layout-extension/dist/extension`,
            specifier: "layout-extension",
          },
        ],
      },
    };

    expect(spec(withMount, PRODUCTION).externals.traceDeps).toEqual(["sharp*", "zod*"]);
  });

  it("enables WebSocket support for production hosts that declare a WebSocket route", async () => {
    const plain = await compileAgent();
    expect(spec(plain, VERCEL).websocket).toBe(false);
    expect(spec(await compileAgent({ websocket: true }), VERCEL).websocket).toBe(true);
  });

  it("enables lazy workflow world installation only for Vercel builds and registers WorldActor queue boot only off Vercel", async () => {
    const manifest = await compileAgent();
    const vercel = spec(manifest, VERCEL);
    const production = spec(manifest, PRODUCTION);

    expect(vercel.runtime.lazyWorkflowWorld).toBe(true);
    expect(vercel.runtime.worldActorQueue).toBe(false);
    expect(production.runtime.lazyWorkflowWorld).toBe(false);
    expect(production.runtime.worldActorQueue).toBe(true);

    const productionPlugin = createRuntimePluginSource(
      production.runtime,
      production.locations.compiledArtifacts,
    );
    const vercelPlugin = createRuntimePluginSource(
      vercel.runtime,
      vercel.locations.compiledArtifacts,
    );
    expect(productionPlugin).toContain("registerWorldActorQueueRoute(routeConfig)");
    expect(vercelPlugin).not.toContain("registerWorldActorQueueRoute");
  });

  it("configures Vercel build output, including the queue-triggered flow and WorldActor functions, only on Vercel", async () => {
    const manifest = await compileAgent();
    const vercel = spec(manifest, VERCEL);

    expect(vercel.preset).toBe("vercel");
    expect(vercel.vercel?.functionRules[EVE_WORKFLOW_FLOW_ROUTE_PATH]).toMatchObject({
      experimentalTriggers: [expect.objectContaining({ type: "queue/v2beta" })],
      maxDuration: "max",
    });
    expect(vercel.vercel?.functionRules[EVE_WORLD_ACTOR_QUEUE_ROUTE_PATH]).toMatchObject({
      experimentalTriggers: [expect.objectContaining({ type: "queue/v2beta" })],
      maxDuration: "max",
    });
    expect(spec(manifest, PRODUCTION).vercel).toBeUndefined();
  });

  it("derives collision-free agentId only for workspace or prefixed multi-agent builds, never standalone vercelService", async () => {
    const manifest = await compileAgent({}, "alpha");

    expect(spec(manifest, PRODUCTION).agentId).toBeUndefined();
    expect(spec(manifest, VERCEL).agentId).toBeUndefined();
    expect(spec(manifest, { preset: "vercel", vercelService: true }).agentId).toBeUndefined();
    expect(spec(manifest, { preset: "vercel", workspaceMember: true }).agentId).toBe(
      "workspace:alpha",
    );
    expect(spec(manifest, { preset: "vercel", publicRoutePrefix: "/eve/sales" }).agentId).toBe(
      "route:/eve/sales",
    );
    expect(spec(manifest, { preset: "vercel", publicRoutePrefix: "/sales" }).agentId).toBe(
      "route:/sales",
    );
  });
});
