// @linux-only: filesystem discovery + static AgentConfig build & load round-trip
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildStaticManifest, loadAgentConfigFromDirectory } from "#compiler/build-manifest.js";
import { resolveCompiledRuntimeModelCatalogCachePath } from "#compiler/model-catalog.js";
import { ContextContainer } from "#context/container.js";
import { chooseModel } from "#definitions/harness/stack.js";
import { discoverAgent } from "#discover/discover-agent.js";
import {
  createDiskRuntimeCompiledArtifactsSource,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";
import { createRuntimeSession, withRuntimeSession } from "#execution/session/runtime-session.js";
import { buildVercelAgentSummary } from "#internal/nitro/host/build-vercel-agent-summary.js";
import { buildAgentInfoResponse } from "#internal/nitro/routes/agent-info/build-agent-info-response.js";
import { toServerCoreAgentInput } from "#hosts/runtime/lower-agent-config.js";
import { resolveRuntimeModelSelection } from "#models/resolve-model.js";
import { loadResolvedCompiledSchedules } from "#schedules/runtime/resolve-schedule.js";
import { DEFAULT_AGENT_MODEL_ID } from "#shared/default-agent-model.js";
import { buildMemoryAgentProject } from "#testing/memory-agent-source.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

const createAppRoot = useTemporaryAppRoots();

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("buildStaticManifest end-to-end", () => {
  it("compiles a full directory agent into static ESM AgentConfig, reloads via runtime-artifacts-source, and projects eve info + Vercel summary", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        models: [
          {
            slug: "openai/gpt-5.4",
            providers: [
              {
                provider: "openai",
                providerModelId: "gpt-5.4",
                contextWindowTokens: 400_000,
                maxOutputTokens: 32_000,
              },
            ],
          },
        ],
        providerAliases: {},
      }),
    );

    const app = await createAppRoot("eve-build-manifest-full-", {
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          'export default defineAgent({ description: "Release ops", model: "openai/gpt-5.4" });',
        ].join("\n"),
        "agent/instructions.md": "Help with release checks.\n",
        "agent/tools/check.ts": [
          'import { defineTool } from "eve/tools";',
          'export default defineTool({ description: "Check status", execute: async () => ({ ok: true }) });',
        ].join("\n"),
        "agent/channels/webhook.ts": [
          'import { defineChannel, POST } from "eve/channels";',
          'export default defineChannel({ routes: [POST("/hooks/release", async () => new Response("ok"))] });',
        ].join("\n"),
        "agent/schedules/nightly.md": "---\ncron: '0 2 * * *'\n---\nRun nightly audit.\n",
        "agent/skills/triage/SKILL.md":
          "---\ndescription: Triage release blockers.\n---\nFollow triage steps.\n",
        "agent/skills/triage/references/checklist.md": "# Checklist\n",
        "agent/hooks/audit.ts": 'export default { events: { async "turn.settled"() {} } };\n',
        "agent/subagents/reviewer/agent.ts": [
          'import { defineAgent } from "eve";',
          'export default defineAgent({ description: "Reviews PRs", model: "openai/gpt-5.4" });',
        ].join("\n"),
        "agent/subagents/reviewer/instructions.md": "Review diffs carefully.\n",
        "agent/subagents/reviewer/hooks/subagent-only.ts":
          'export default { events: { async "*"() {} } };\n',
        "agent/subagents/billing.ts": [
          'import { defineRemoteAgent } from "eve";',
          'export default defineRemoteAgent({ description: "Billing service", url: "https://billing.example.com" });',
        ].join("\n"),
      },
      packageName: "release-ops",
    });

    const manifest = await buildStaticManifest({ startPath: app.appRoot });

    expect(manifest.hostMetadata.agentName).toBe("release-ops");
    expect(manifest.hostMetadata.subagents.map((s) => s.name)).toEqual(["reviewer"]);
    expect(manifest.hostMetadata.nodes.__root__!.remoteAgents.map((r) => r.name)).toEqual([
      "billing",
    ]);
    expect(manifest.hostMetadata.nodes.__root__!.channelRoutes.effective).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: "POST", name: "webhook", urlPath: "/hooks/release" }),
      ]),
    );

    const cache = JSON.parse(
      await readFile(resolveCompiledRuntimeModelCatalogCachePath(app.appRoot), "utf8"),
    );
    expect(cache.kind).toBe("eve-model-catalog-cache");

    const source = createDiskRuntimeCompiledArtifactsSource(app.appRoot);
    await withRuntimeSession(createRuntimeSession("build-manifest-reload"), async () => {
      const rootAgent = await resolveSessionAgentFromSource({ compiledArtifactsSource: source });
      expect(rootAgent.config?.name).toBe("release-ops");
      expect(Object.keys(rootAgent.config?.tools ?? {})).toContain("check");
      expect(Object.keys(rootAgent.config?.skills ?? {})).toContain("triage");
      expect(Object.keys(rootAgent.config?.hooks ?? {})).toEqual(["audit"]);

      const reviewerAgent = await resolveSessionAgentFromSource({
        compiledArtifactsSource: source,
        nodeId: manifest.hostMetadata.subagents[0]!.nodeId,
      });
      expect(Object.keys(reviewerAgent.config?.hooks ?? {})).toEqual(["subagent-only"]);

      const schedules = await loadResolvedCompiledSchedules({ compiledArtifactsSource: source });
      expect(schedules.map((s) => ({ cron: s.cron, name: s.name }))).toEqual([
        { cron: "0 2 * * *", name: "nightly" },
      ]);

      const info = buildAgentInfoResponse(
        { agentConfig: rootAgent.config!, hostMetadata: manifest.hostMetadata, schedules },
        { gatewayCredentials: { apiKey: true, oidc: false }, mode: "production" },
      );
      expect(info.agent.name).toBe("release-ops");
      expect(info.tools.static.map((t) => t.name)).toContain("check");
      expect(info.subagents.local.map((s) => s.name)).toContain("reviewer");

      const summary = buildVercelAgentSummary({
        agentConfig: rootAgent.config!,
        generatorVersion: "1.0.0",
        hostMetadata: manifest.hostMetadata,
      });
      expect(summary.agent.name).toBe("release-ops");
      expect(summary.tools.map((t) => t.name)).toContain("check");
    });
  });

  it("records a model-metadata warning when the catalog is unavailable and still loads dynamic/direct models", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));

    const app = await createAppRoot("eve-build-manifest-offline-", {
      files: {
        "agent/agent.ts": [
          'import { defineAgent, defineDynamic } from "eve";',
          'export default defineAgent({ model: defineDynamic(() => "openai/gpt-5.4") });',
        ].join("\n"),
        "agent/instructions.md": "Offline test.\n",
      },
      packageName: "offline-agent",
    });

    const manifest = await buildStaticManifest({ startPath: app.appRoot });
    expect(manifest.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "compile/model-metadata-unavailable",
        severity: "warning",
      }),
    );

    const agent = await withRuntimeSession(createRuntimeSession("offline-reload"), () =>
      resolveSessionAgentFromSource({
        compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(app.appRoot),
      }),
    );
    expect(agent.config?.model).toBeDefined();
  });

  it("excludes built-in default tools when defaultTools is false while keeping authored tools", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));

    const app = await createAppRoot("eve-default-tools-false-", {
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          'export default defineAgent({ defaultTools: false, model: "openai/gpt-5.4" });',
        ].join("\n"),
        "agent/instructions.md": "Minimal tool surface.\n",
        "agent/tools/custom_lookup.ts": [
          'import { defineTool } from "eve/tools";',
          'export default defineTool({ description: "Custom lookup", execute: async () => ({ ok: true }) });',
        ].join("\n"),
      },
      packageName: "no-default-tools",
    });

    const manifest = await buildStaticManifest({ startPath: app.appRoot });
    const defaultToolNames = [
      "bash",
      "read_file",
      "write_file",
      "edit_file",
      "web_fetch",
      "web_search",
    ];
    for (const toolName of defaultToolNames) {
      expect(manifest.nodeSlots.__root__!.tools).not.toHaveProperty(toolName);
    }
    expect(manifest.nodeSlots.__root__!.tools).toHaveProperty("custom_lookup");

    const agent = await withRuntimeSession(createRuntimeSession("no-default-tools-reload"), () =>
      resolveSessionAgentFromSource({
        compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(app.appRoot),
      }),
    );
    expect(agent.config?.defaultTools).toBe(false);
    for (const toolName of defaultToolNames) {
      expect(agent.config?.tools).not.toHaveProperty(toolName);
    }
    expect(agent.config?.tools).toHaveProperty("custom_lookup");
  });

  it("rejects authored hook filenames that violate the hook charset at discovery time", async () => {
    const project = buildMemoryAgentProject({
      agentFiles: {
        "hooks/1bad.mjs": 'export default { events: { async "turn.settled"() {} } };\n',
        "instructions.md": "You are a precise agent.\n",
      },
      packageName: "hooks-invalid-name",
    });
    const discovered = await discoverAgent({
      agentRoot: project.agentRoot,
      appRoot: project.appRoot,
      source: project.source,
    });
    expect(discovered.diagnostics).toContainEqual(
      expect.objectContaining({
        message: expect.stringMatching(/hook/i),
        severity: "error",
      }),
    );
  });

  it("hydrates -thinking model and compaction limits from model-metadata.json and falls back to authored modelContextWindowTokens offline", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        models: [
          {
            providers: [
              {
                contextWindowTokens: 300_000,
                maxOutputTokens: 32_000,
                provider: "openai",
                providerModelId: "gpt-5.4",
              },
            ],
            slug: "openai/gpt-5.4",
          },
        ],
        providerAliases: {},
      }),
    );

    const onlineApp = await createAppRoot("eve-compaction-hydrate-", {
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          'export default defineAgent({ model: "openai/gpt-5.4-thinking", compaction: { model: "openai/gpt-5.4", threshold: 70 } });',
        ].join("\n"),
        "agent/instructions.md": "Compaction test.\n",
      },
    });
    const onlineManifest = await buildStaticManifest({ startPath: onlineApp.appRoot });
    expect(onlineManifest.modelMetadata.models.map((m) => m.slug)).toContain("openai/gpt-5.4");
    const onlineAgent = await withRuntimeSession(createRuntimeSession("compaction-online"), () =>
      resolveSessionAgentFromSource({
        compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(onlineApp.appRoot),
      }),
    );
    expect(onlineAgent.settings.compaction?.thresholdPercent).toBe(70);
    expect(onlineAgent.settings.compaction?.model?.id).toBe("openai/gpt-5.4");
    const onlineStack = await onlineAgent.harness();
    const onlineCtx = new ContextContainer();
    const onlineTurnChoice = await chooseModel(onlineStack, onlineCtx, {
      container: onlineCtx,
      mode: "evaluate",
      where: { model: { purpose: "turn" } },
    });
    expect(onlineTurnChoice?.reference).toMatchObject({
      contextWindowTokens: 300_000,
      id: "openai/gpt-5.4-thinking",
      maxOutputTokens: 32_000,
    });
    const onlineCompactionChoice = await chooseModel(onlineStack, onlineCtx, {
      container: onlineCtx,
      mode: "evaluate",
      where: { model: { purpose: "compaction" } },
    });
    expect(onlineCompactionChoice?.reference).toMatchObject({
      contextWindowTokens: 300_000,
      id: "openai/gpt-5.4",
      maxOutputTokens: 32_000,
    });
    const hydratedMain = await resolveRuntimeModelSelection({
      durability: "durable",
      modelMetadata: onlineAgent.modelMetadata!,
      selection: onlineAgent.config!.model as string,
    });
    expect(hydratedMain.reference).toMatchObject({
      contextWindowTokens: 300_000,
      id: "openai/gpt-5.4-thinking",
      maxOutputTokens: 32_000,
    });

    vi.mocked(fetch).mockRejectedValue(new Error("offline"));
    const offlineApp = await createAppRoot("eve-compaction-offline-", {
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          'export default defineAgent({ model: "custom/private", modelContextWindowTokens: 96_000, compaction: { model: "custom/compact", modelContextWindowTokens: 48_000, threshold: 75 } });',
        ].join("\n"),
        "agent/instructions.md": "Offline fallback test.\n",
      },
    });
    const offlineManifest = await buildStaticManifest({ startPath: offlineApp.appRoot });
    expect(offlineManifest.diagnostics).toContainEqual(
      expect.objectContaining({ code: "compile/model-metadata-unavailable", severity: "warning" }),
    );
    const offlineAgent = await withRuntimeSession(createRuntimeSession("compaction-offline"), () =>
      resolveSessionAgentFromSource({
        compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(offlineApp.appRoot),
      }),
    );
    const fallbackMain = await resolveRuntimeModelSelection({
      durability: "durable",
      modelMetadata: offlineAgent.modelMetadata!,
      selection: {
        model: offlineAgent.config!.model as string,
        modelContextWindowTokens: offlineAgent.config!.modelContextWindowTokens,
      },
    });
    expect(fallbackMain.reference.contextWindowTokens).toBe(96_000);
    expect(offlineAgent.settings.compaction?.model?.contextWindowTokens).toBe(48_000);
  });

  it("resolves source-backed NodeNext TypeScript models per root/child scope and never serializes provider API keys", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("OPENAI_API_KEY", "compile-must-not-capture-this-key");
    const modelSource = (marker: string) =>
      [
        "export const customModel = {",
        '  specificationVersion: "v3",',
        '  provider: "openai",',
        '  modelId: "gpt-4o-mini",',
        `  testMarker: ${JSON.stringify(marker)},`,
        "  supportedUrls: {},",
        '  async doGenerate() { throw new Error("unused"); },',
        '  async doStream() { throw new Error("unused"); },',
        "};",
      ].join("\n");

    const app = await createAppRoot("eve-source-backed-models-", {
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          'import { customModel } from "./lib/model.js";',
          "export default defineAgent({ model: customModel, modelContextWindowTokens: 128_000 });",
        ].join("\n"),
        "agent/instructions.md": "Root agent.\n",
        "agent/lib/model.ts": modelSource("root"),
        "agent/subagents/researcher/agent.ts": [
          'import { defineAgent } from "eve";',
          'import { customModel } from "./lib/model.js";',
          'export default defineAgent({ description: "Research", model: customModel, modelContextWindowTokens: 128_000 });',
        ].join("\n"),
        "agent/subagents/researcher/instructions.md": "Child agent.\n",
        "agent/subagents/researcher/lib/model.ts": modelSource("child"),
      },
    });

    const manifest = await buildStaticManifest({ startPath: app.appRoot });
    expect(manifest.agentConfig.model).toMatchObject({ testMarker: "root" });
    expect(
      (manifest.agentConfig.subagents?.researcher as { model?: unknown })?.model,
    ).toMatchObject({ testMarker: "child" });

    const helperApp = await createAppRoot("eve-helper-no-key-capture-", {
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          'import { openai } from "eve/models/openai";',
          "export default defineAgent({ model: openai(), modelContextWindowTokens: 100_000 });",
        ].join("\n"),
        "agent/instructions.md": "Helper model.\n",
      },
    });
    const helperManifest = await buildStaticManifest({ startPath: helperApp.appRoot });
    const entryText = await readFile(helperManifest.paths.agentEntryPath, "utf8");
    expect(entryText).not.toContain("compile-must-not-capture-this-key");
  });

  it("uses the framework default model when agent.ts is omitted and supports tool overrides, disableTool(), and tsconfig @/ aliases", async () => {
    const defaultApp = await createAppRoot("eve-omitted-agent-ts-", {
      files: { "agent/instructions.md": "Default model test.\n" },
      packageName: "default-model-agent",
    });
    const defaultManifest = await buildStaticManifest({ startPath: defaultApp.appRoot });
    expect(defaultManifest.agentConfig.model).toBe(DEFAULT_AGENT_MODEL_ID);
    expect(defaultManifest.agentConfig.reasoning).toBe("medium");
    expect(
      defaultManifest.hostMetadata.nodes.__root__?.bindings["eve:defaults:agent.ts"]?.owner,
    ).toEqual({ feature: "eve:defaults", kind: "framework" });

    const overrideApp = await createAppRoot("eve-tool-overrides-aliases-", {
      files: {
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            baseUrl: ".",
            paths: {
              "@/*": ["./agent/alias-root/*"],
              "@/lib/*": ["./agent/lib/*"],
            },
          },
        }),
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "Tool overrides and aliases.\n",
        "agent/lib/weather/response.ts":
          'export const formatWeather = (city: string, route: string) => ({ city, route, source: "alias-lib" });\n',
        "agent/alias-root/support/route.ts": 'export const aliasRoute = "@/ path alias";\n',
        "agent/tools/check_alias_paths.ts": [
          'import { defineTool } from "eve/tools";',
          'import { formatWeather } from "@/lib/weather/response.ts";',
          'import { aliasRoute } from "@/support/route.ts";',
          'export default defineTool({ description: "Check aliases", inputSchema: {}, execute: async () => formatWeather("NYC", aliasRoute) });',
        ].join("\n"),
        "agent/tools/bash.ts": [
          'import { defineTool } from "eve/tools";',
          'export default defineTool({ description: "Vetted bash wrapper", inputSchema: {}, execute: async () => ({ wrapped: true }) });',
        ].join("\n"),
        "agent/tools/write_file.ts": [
          'import { defineTool } from "eve/tools";',
          'export default defineTool({ description: "Replaced write_file", inputSchema: {}, execute: async () => ({ replaced: true }) });',
        ].join("\n"),
        "agent/tools/agent.ts":
          'import { disableTool } from "eve/tools";\nexport default disableTool();\n',
        "agent/tools/web_fetch.ts":
          'import { disableTool } from "eve/tools";\nexport default disableTool();\n',
        "agent/tools/web_search.ts":
          'import { disableTool } from "eve/tools";\nexport default disableTool();\n',
      },
    });
    const overrideManifest = await buildStaticManifest({ startPath: overrideApp.appRoot });
    const lowered = toServerCoreAgentInput(
      overrideManifest.agentConfig,
      overrideManifest.hostMetadata.agentName,
    );
    expect(lowered.tools).not.toHaveProperty("agent");
    expect(lowered.tools).not.toHaveProperty("web_fetch");
    expect(lowered.tools).not.toHaveProperty("web_search");
    expect(lowered.tools).toHaveProperty("bash");
    expect(lowered.tools).toHaveProperty("write_file");
    expect(lowered.tools).toHaveProperty("check_alias_paths");
    const info = buildAgentInfoResponse(
      {
        agentConfig: overrideManifest.agentConfig,
        hostMetadata: overrideManifest.hostMetadata,
        schedules: [],
      },
      { gatewayCredentials: { apiKey: true, oidc: false }, mode: "production" },
    );
    const infoToolNames = info.tools.static.map((t) => t.name);
    expect(infoToolNames).not.toContain("agent");
    expect(infoToolNames).not.toContain("web_fetch");
    expect(infoToolNames).not.toContain("web_search");
    expect(infoToolNames).toEqual(
      expect.arrayContaining(["bash", "write_file", "check_alias_paths"]),
    );
    expect((overrideManifest.agentConfig.tools!.bash as { description?: string }).description).toBe(
      "Vetted bash wrapper",
    );
    expect(
      (overrideManifest.agentConfig.tools!.write_file as { description?: string }).description,
    ).toBe("Replaced write_file");
    await expect(
      (
        overrideManifest.agentConfig.tools!.check_alias_paths as {
          execute: (i: unknown, c: unknown) => Promise<unknown>;
        }
      ).execute({}, {}),
    ).resolves.toEqual({ city: "NYC", route: "@/ path alias", source: "alias-lib" });
  });

  it("loads agent.ts first and forwards build.externalDependencies when compiling other authored modules", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));

    const app = await createAppRoot("eve-build-manifest-externals-", {
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          'export default defineAgent({ build: { externalDependencies: ["@acme/external-ws"] }, model: "openai/gpt-5.4" });',
        ].join("\n"),
        "agent/instructions.md": "External dependency test.\n",
        "agent/channels/webhook.ts": [
          'import { defineChannel, POST } from "eve/channels";',
          'import { marker } from "@acme/external-ws";',
          "export default defineChannel({ routes: [POST(`/hooks/${marker}`, async () => new Response(marker))] });",
        ].join("\n"),
        "agent/tools/check.ts": [
          'import { defineTool } from "eve/tools";',
          'import { marker } from "@acme/external-ws";',
          "export default defineTool({ description: `marker:${marker}`, execute: async () => ({ marker }) });",
        ].join("\n"),
      },
      packageName: "external-deps-agent",
    });
    const workspaceRoot = await mkdtemp(join(tmpdir(), "eve-build-manifest-externals-ws-"));

    try {
      const externalPkgRoot = join(workspaceRoot, "packages", "external-ws");
      await mkdir(externalPkgRoot, { recursive: true });
      await writeFile(
        join(externalPkgRoot, "package.json"),
        JSON.stringify({ exports: "./index.mjs", name: "@acme/external-ws", type: "module" }),
      );
      await writeFile(join(externalPkgRoot, "marker.txt"), "from-external-ws");
      await writeFile(
        join(externalPkgRoot, "index.mjs"),
        [
          'import { readFileSync } from "node:fs";',
          'export const marker = readFileSync(new URL("./marker.txt", import.meta.url), "utf8").trim();',
          "",
        ].join("\n"),
      );
      await mkdir(join(app.appRoot, "node_modules", "@acme"), { recursive: true });
      await symlink(
        externalPkgRoot,
        join(app.appRoot, "node_modules", "@acme", "external-ws"),
        "junction",
      );

      const manifest = await buildStaticManifest({ startPath: app.appRoot });
      expect(manifest.hostMetadata.externalDependencies).toContain("@acme/external-ws");
      expect((manifest.agentConfig.tools!.check as { description?: string }).description).toBe(
        "marker:from-external-ws",
      );
      expect(manifest.hostMetadata.nodes.__root__!.channelRoutes.effective).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            method: "POST",
            name: "webhook",
            urlPath: "/hooks/from-external-ws",
          }),
        ]),
      );
    } finally {
      await rm(workspaceRoot, { force: true, recursive: true });
    }
  });

  it("preserves cacheBust reloads and shared module state between root agent.ts and tools", async () => {
    vi.stubEnv("EVE_TEST_DYNAMIC_MODEL_MARKER", "first-load");
    const app = await createAppRoot("eve-build-manifest-shared-state-", {
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          'import { sharedState } from "./lib/state.js";',
          "sharedState.enabled = true;",
          'sharedState.marker = process.env.EVE_TEST_DYNAMIC_MODEL_MARKER ?? "missing";',
          "export default defineAgent({",
          "  model: sharedState.marker,",
          "});",
        ].join("\n"),
        "agent/instructions.md": "Shared state agent.\n",
        "agent/lib/state.ts": 'export const sharedState = { enabled: false, marker: "init" };\n',
        "agent/tools/check.ts": [
          'import { defineTool } from "eve/tools";',
          'import { sharedState } from "../lib/state.js";',
          "export default defineTool({",
          "  description: `enabled:${sharedState.enabled}:${sharedState.marker}`,",
          "  execute: async () => ({ ...sharedState }),",
          "});",
        ].join("\n"),
      },
      packageName: "shared-state-agent",
    });

    const agentRoot = join(app.appRoot, "agent");
    const first = await loadAgentConfigFromDirectory(agentRoot, {
      appRoot: app.appRoot,
      cacheBust: "rev-1",
    });
    expect(first.config.model).toBe("first-load");
    expect((first.config.tools!.check as { description?: string }).description).toBe(
      "enabled:true:first-load",
    );

    vi.stubEnv("EVE_TEST_DYNAMIC_MODEL_MARKER", "second-load");
    const second = await loadAgentConfigFromDirectory(agentRoot, {
      appRoot: app.appRoot,
      cacheBust: "rev-2",
    });
    expect(second.config.model).toBe("second-load");
    expect((second.config.tools!.check as { description?: string }).description).toBe(
      "enabled:true:second-load",
    );
  });

  it("preserves subdirectory prefixes for nested tools with colliding filenames", async () => {
    const app = await createAppRoot("eve-build-manifest-nested-tools-", {
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          'export default defineAgent({ model: "openai/gpt-5.4" });',
        ].join("\n"),
        "agent/instructions.md": "Nested tools agent.\n",
        "agent/tools/alpha/report.ts": [
          'import { defineTool } from "eve/tools";',
          'export default defineTool({ description: "Alpha report", execute: async () => "alpha" });',
        ].join("\n"),
        "agent/tools/beta/report.ts": [
          'import { defineTool } from "eve/tools";',
          'export default defineTool({ description: "Beta report", execute: async () => "beta" });',
        ].join("\n"),
        "agent/tools/alpha/nested/check.ts": [
          'import { defineTool } from "eve/tools";',
          'export default defineTool({ description: "Nested check", execute: async () => "ok" });',
        ].join("\n"),
      },
      packageName: "nested-tools-agent",
    });

    const loaded = await loadAgentConfigFromDirectory(join(app.appRoot, "agent"), {
      appRoot: app.appRoot,
    });
    const tools = loaded.config.tools ?? {};
    expect((tools["alpha-report"] as { description?: string } | undefined)?.description).toBe(
      "Alpha report",
    );
    expect((tools["beta-report"] as { description?: string } | undefined)?.description).toBe(
      "Beta report",
    );
    expect((tools["alpha-nested-check"] as { description?: string } | undefined)?.description).toBe(
      "Nested check",
    );
    expect(tools.report).toBeUndefined();
    expect(tools.check).toBeUndefined();
  });
});
