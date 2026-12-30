import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { buildStaticManifest } from "#compiler/build-manifest.js";
import type { StaticAgentEntry } from "#execution/session/runtime-artifacts-source.js";
import { getInstrumentationProviders } from "#instrumentation/providers.js";
import {
  writeCompiledArtifactsData,
  writeCompiledArtifactsFiles,
} from "#internal/nitro/host/compiled-artifacts.js";
import {
  EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION,
  EXTENSION_DISTRIBUTION_CONTRACT_MAJOR,
} from "#shared/extension-compatibility.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

const createAppRoot = useTemporaryAppRoots();

describe("writeCompiledArtifactsFiles", () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__eveChannelFactoryCalls;
    delete (globalThis as Record<string, unknown>).__eveMountCalls;
    delete (globalThis as Record<string, unknown>).__eveToolLoaded;
    delete (globalThis as Record<string, unknown>).__eveProviderSetups;
    (globalThis as { __eve_globals__?: Map<string, unknown> }).__eve_globals__?.delete(
      "eve.harness-instrumentation-providers",
    );
  });

  it("emits a dedicated Nitro instrumentation plugin, registers providers per file, supports default no-file builds, and surfaces import errors", async () => {
    const providerApp = await createAppRoot("eve-compiled-artifacts-providers-", {
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "Instrumentation test.\n",
        "agent/instrumentation/local.ts": [
          'import { defineInstrumentation } from "eve/instrumentation";',
          "const g = globalThis as Record<string, unknown>;",
          "export default defineInstrumentation({ setup(ctx) { g.__eveProviderSetups = [...((g.__eveProviderSetups as string[] | undefined) ?? []), `local:${ctx.agentName}`]; } });",
        ].join("\n"),
        "agent/instrumentation/otel.ts": [
          'import { defineInstrumentation } from "eve/instrumentation";',
          "const g = globalThis as Record<string, unknown>;",
          "export default defineInstrumentation({ setup(ctx) { g.__eveProviderSetups = [...((g.__eveProviderSetups as string[] | undefined) ?? []), `otel:${ctx.agentName}`]; } });",
        ].join("\n"),
      },
      packageName: "compiled-artifacts-providers",
    });

    const outDir = join(providerApp.appRoot, ".workflow-build");
    const compileResult = await buildStaticManifest({ startPath: providerApp.appRoot });
    const generated = await writeCompiledArtifactsFiles({
      compileResult,
      defaultWorkflowWorld: "local",
      outDir,
    });

    expect(generated.instrumentationPluginPath).toBeDefined();
    expect(generated.instrumentationSourcePaths).toEqual([
      join(outDir, "compiled-artifacts-instrumentation-local.mjs"),
      join(outDir, "compiled-artifacts-instrumentation-otel.mjs"),
    ]);
    const bootstrapSource = await readFile(generated.bootstrapPath, "utf8");
    expect(bootstrapSource).not.toContain("__eveProviderSetups");

    await import(pathToFileURL(generated.instrumentationPluginPath!).href);
    expect((globalThis as Record<string, unknown>).__eveProviderSetups).toEqual([
      "local:compiled-artifacts-providers",
      "otel:compiled-artifacts-providers",
    ]);
    expect(getInstrumentationProviders().map((entry) => entry.slot)).toEqual(["local", "otel"]);

    const emptyApp = await createAppRoot("eve-compiled-artifacts-no-inst-", {
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "No instrumentation.\n",
      },
    });
    const emptyGenerated = await writeCompiledArtifactsFiles({
      compileResult: await buildStaticManifest({ startPath: emptyApp.appRoot }),
      defaultWorkflowWorld: "local",
      outDir: join(emptyApp.appRoot, ".workflow-build"),
    });
    expect(emptyGenerated.instrumentationSourcePaths).toEqual([]);

    const brokenApp = await createAppRoot("eve-compiled-artifacts-broken-inst-", {
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "Broken instrumentation.\n",
        "agent/instrumentation/broken.ts": 'throw new Error("instrumentation boom");\n',
      },
    });
    const brokenGenerated = await writeCompiledArtifactsFiles({
      compileResult: await buildStaticManifest({ startPath: brokenApp.appRoot }),
      defaultWorkflowWorld: "local",
      outDir: join(brokenApp.appRoot, ".workflow-build"),
    });
    await expect(
      import(`${pathToFileURL(brokenGenerated.instrumentationPluginPath!).href}?case=throws`),
    ).rejects.toThrow("instrumentation boom");
  });

  it("shares root channel bindings between channels and agent entries without duplicating factories or loading tools on ingress", async () => {
    const app = await createAppRoot("eve-compiled-artifacts-shared-channel-", {
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "Channel ingress test.\n",
        "agent/channels/hook.ts": [
          'import { defineChannel, POST } from "eve/channels";',
          "const g = globalThis as Record<string, unknown>;",
          "g.__eveChannelFactoryCalls = ((g.__eveChannelFactoryCalls as number | undefined) ?? 0) + 1;",
          'export default defineChannel({ routes: [POST("/hook", async () => new Response("ok"))] });',
        ].join("\n"),
        "agent/tools/check.ts": [
          'import { defineTool } from "eve/tools";',
          "(globalThis as Record<string, unknown>).__eveToolLoaded = true;",
          'export default defineTool({ description: "Check", inputSchema: { type: "object" }, execute: async () => "ok" });',
        ].join("\n"),
      },
    });
    const outDir = join(app.appRoot, ".workflow-build");
    await writeCompiledArtifactsFiles({
      compileResult: await buildStaticManifest({ startPath: app.appRoot }),
      defaultWorkflowWorld: "local",
      outDir,
    });
    (globalThis as Record<string, unknown>).__eveChannelFactoryCalls = 0;
    (globalThis as Record<string, unknown>).__eveToolLoaded = false;

    const { agentEntryData } = JSON.parse(
      await readFile(join(outDir, "compiled-artifacts-data.json"), "utf8"),
    );
    const channelsEntry = (await import(
      pathToFileURL(join(outDir, "compiled-artifacts-channels-entry.mjs")).href
    )) as {
      createRootChannels: (data: unknown) => Promise<readonly { readonly name: string }[]>;
    };
    const rootChannels = await channelsEntry.createRootChannels(agentEntryData);
    expect(rootChannels.some((channel) => channel.name === "hook")).toBe(true);
    expect((globalThis as Record<string, unknown>).__eveChannelFactoryCalls).toBe(1);
    expect((globalThis as Record<string, unknown>).__eveToolLoaded).toBe(false);

    const agentEntry = (await import(
      pathToFileURL(join(outDir, "compiled-artifacts-agent-entry.mjs")).href
    )) as {
      createAgentEntry: (data: unknown) => StaticAgentEntry;
    };
    const entry = agentEntry.createAgentEntry(agentEntryData);
    expect(entry.agentConfig.channels).toHaveProperty("hook");
    expect((globalThis as Record<string, unknown>).__eveChannelFactoryCalls).toBe(1);
    expect((globalThis as Record<string, unknown>).__eveToolLoaded).toBe(true);
  });

  it("binds mounted extension config when a root channel imports an extension subpath before the agent entry loads", async () => {
    const app = await createAppRoot("eve-compiled-artifacts-ext-subpath-", {
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "Extension subpath test.\n",
        "agent/extensions/review.ts": [
          'import review from "@acme/review";',
          "const g = globalThis as Record<string, unknown>;",
          "g.__eveMountCalls = ((g.__eveMountCalls as number | undefined) ?? 0) + 1;",
          'export default review({ team: "vercel/eve" });',
        ].join("\n"),
        "agent/channels/github.ts": [
          'import { defineChannel, GET } from "eve/channels";',
          'import { readTeam } from "@acme/review/handlers";',
          'export default defineChannel({ routes: [GET("/github", async () => new Response(readTeam()))] });',
        ].join("\n"),
        "agent/tools/check.ts": [
          'import { defineTool } from "eve/tools";',
          "(globalThis as Record<string, unknown>).__eveToolLoaded = true;",
          'export default defineTool({ description: "Check", inputSchema: { type: "object" }, execute: async () => "ok" });',
        ].join("\n"),
        "node_modules/@acme/review/package.json": JSON.stringify({
          eve: { extension: { dist: "extension", source: "source" } },
          exports: { ".": "./index.mjs", "./handlers": "./extension/handlers.mjs" },
          name: "@acme/review",
          type: "module",
        }),
        "node_modules/@acme/review/index.mjs":
          'export { default } from "./extension/extension.mjs";\n',
        "node_modules/@acme/review/extension/_manifest.json": JSON.stringify({
          builtWithEve: "0.0.0",
          contractMajor: EXTENSION_DISTRIBUTION_CONTRACT_MAJOR,
          formatVersion: EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION,
          kind: "eve-extension",
        }),
        "node_modules/@acme/review/extension/extension.mjs": [
          'import { defineExtension } from "eve/extension";',
          'const config = { "~standard": { version: 1, vendor: "test", validate(value) { return typeof value?.team === "string" ? { value } : { issues: [{ message: "missing team" }] }; } } };',
          "export default defineExtension({ config });",
        ].join("\n"),
        "node_modules/@acme/review/extension/handlers.mjs": [
          'import extension from "./extension.mjs";',
          "export function readTeam() { return extension.config.team; }",
        ].join("\n"),
      },
    });
    const outDir = join(app.appRoot, ".workflow-build");
    await writeCompiledArtifactsFiles({
      compileResult: await buildStaticManifest({ startPath: app.appRoot }),
      defaultWorkflowWorld: "local",
      outDir,
    });
    (globalThis as Record<string, unknown>).__eveMountCalls = 0;
    (globalThis as Record<string, unknown>).__eveToolLoaded = false;

    const { agentEntryData } = JSON.parse(
      await readFile(join(outDir, "compiled-artifacts-data.json"), "utf8"),
    );
    const channelsEntry = (await import(
      pathToFileURL(join(outDir, "compiled-artifacts-channels-entry.mjs")).href
    )) as {
      createRootChannels: (data: unknown) => Promise<
        readonly {
          readonly name: string;
          readonly definition?: {
            readonly routes?: readonly {
              readonly handler: (request: Request, args: unknown) => Promise<Response>;
            }[];
          };
        }[]
      >;
    };
    const rootChannels = await channelsEntry.createRootChannels(agentEntryData);
    const github = rootChannels.find((channel) => channel.name === "github");
    expect(github).toBeDefined();
    const response = await github!.definition!.routes![0]!.handler(
      new Request("https://example.com/github"),
      {},
    );
    expect(await response.text()).toBe("vercel/eve");
    expect((globalThis as Record<string, unknown>).__eveMountCalls).toBe(1);
    expect((globalThis as Record<string, unknown>).__eveToolLoaded).toBe(false);

    const agentEntry = (await import(
      pathToFileURL(join(outDir, "compiled-artifacts-agent-entry.mjs")).href
    )) as {
      createAgentEntry: (data: unknown) => StaticAgentEntry;
    };
    expect(agentEntry.createAgentEntry(agentEntryData).agentConfig.channels).toHaveProperty(
      "github",
    );
    expect((globalThis as Record<string, unknown>).__eveMountCalls).toBe(1);
    expect((globalThis as Record<string, unknown>).__eveToolLoaded).toBe(true);
  });

  it("stages packaged skill files so compiled artifacts survive authored agent tree removal", async () => {
    const app = await createAppRoot("eve-compiled-artifacts-skills-", {
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "Skill staging test.\n",
        "agent/skills/research/SKILL.md":
          "---\ndescription: Research requests.\n---\nUse references/checklist.md.\n",
        "agent/skills/research/references/checklist.md": "# Checklist\n- Verify sources\n",
      },
    });
    const outDir = join(app.appRoot, ".workflow-build");
    const compileResult = await buildStaticManifest({ startPath: app.appRoot });
    await writeCompiledArtifactsFiles({
      compileResult,
      defaultWorkflowWorld: "local",
      outDir,
    });
    await writeCompiledArtifactsData({
      compileResult,
      hostedAgentId: "workspace:skills-agent",
      hostedLegacyAgentNames: ["skills-agent"],
      outDir,
    });
    await rm(app.agentRoot, { force: true, recursive: true });

    const stagedChecklist = join(
      compileResult.paths.compileDirectoryPath,
      "workspace-resources",
      "__root__",
      "skills",
      "research",
      "references",
      "checklist.md",
    );
    await expect(readFile(stagedChecklist, "utf8")).resolves.toBe(
      "# Checklist\n- Verify sources\n",
    );
    const { agentEntryData, hostedAgentId, hostedLegacyAgentNames } = JSON.parse(
      await readFile(join(outDir, "compiled-artifacts-data.json"), "utf8"),
    );
    expect(hostedAgentId).toBe("workspace:skills-agent");
    expect(hostedLegacyAgentNames).toEqual(["skills-agent"]);
    const agentEntry = (await import(
      pathToFileURL(join(outDir, "compiled-artifacts-agent-entry.mjs")).href
    )) as {
      createAgentEntry: (data: unknown) => StaticAgentEntry;
    };
    expect(agentEntry.createAgentEntry(agentEntryData).agentConfig.skills).toHaveProperty(
      "research",
    );
  });
});
