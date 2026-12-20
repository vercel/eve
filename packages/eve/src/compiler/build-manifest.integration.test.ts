// @linux-only: filesystem discovery + static AgentConfig build & load round-trip
import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildStaticManifest } from "#compiler/build-manifest.js";
import { resolveCompiledRuntimeModelCatalogCachePath } from "#compiler/model-catalog.js";
import { discoverAgent } from "#discover/discover-agent.js";
import {
  createDiskRuntimeCompiledArtifactsSource,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";
import { createRuntimeSession, withRuntimeSession } from "#execution/session/runtime-session.js";
import { buildVercelAgentSummary } from "#internal/nitro/host/build-vercel-agent-summary.js";
import { buildAgentInfoResponse } from "#internal/nitro/routes/agent-info/build-agent-info-response.js";
import { loadResolvedCompiledSchedules } from "#schedules/runtime/resolve-schedule.js";
import { buildMemoryAgentProject } from "#testing/memory-agent-source.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

const createAppRoot = useTemporaryAppRoots();

afterEach(() => {
  vi.restoreAllMocks();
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
});
