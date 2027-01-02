import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { buildStaticManifest } from "#compiler/build-manifest.js";
import type { StaticAgentEntry } from "#execution/session/runtime-artifacts-source.js";
import { getInstrumentationProviders } from "#instrumentation/providers.js";
import {
  COMPILED_ARTIFACTS_AGENT_ENTRY_ID,
  COMPILED_ARTIFACTS_CHANNELS_ENTRY_ID,
  COMPILED_ARTIFACTS_DATA_ID,
  prepareCompiledArtifacts,
  refreshCompiledArtifactsData,
  type PreparedCompiledArtifacts,
} from "#internal/build/host/compiled-artifacts.js";
import {
  EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION,
  EXTENSION_DISTRIBUTION_CONTRACT_MAJOR,
} from "#shared/extension-compatibility.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

const createAppRoot = useTemporaryAppRoots();

async function materializeVirtualModules(
  outDir: string,
  artifacts: PreparedCompiledArtifacts,
): Promise<ReadonlyMap<string, string>> {
  await mkdir(outDir, { recursive: true });
  const paths = new Map<string, string>();
  for (const id of artifacts.virtualModules.keys()) {
    const fileName = id.startsWith("#eve/") ? id.slice("#eve/".length) : id;
    paths.set(id, join(outDir, fileName));
  }
  await Promise.all(
    [...artifacts.virtualModules.entries()].map(async ([id, source]) => {
      let linked = source;
      for (const [virtualId, filePath] of paths) {
        linked = linked.replaceAll(
          JSON.stringify(virtualId),
          JSON.stringify(pathToFileURL(filePath).href),
        );
      }
      await writeFile(paths.get(id)!, linked);
    }),
  );
  return paths;
}

describe("prepareCompiledArtifacts", () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__eveChannelFactoryCalls;
    delete (globalThis as Record<string, unknown>).__eveMountCalls;
    delete (globalThis as Record<string, unknown>).__eveToolLoaded;
    delete (globalThis as Record<string, unknown>).__eveProviderSetups;
    (globalThis as { __eve_globals__?: Map<string, unknown> }).__eve_globals__?.delete(
      "eve.harness-instrumentation-providers",
    );
  });

  it("emits a dedicated instrumentation module, registers providers per file, supports default no-file builds, and surfaces import errors", async () => {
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
    const generated = await prepareCompiledArtifacts({
      compileResult,
      defaultWorkflowWorld: "local",
    });

    expect(generated.instrumentationId).toBeDefined();
    expect(generated.instrumentationSlots).toEqual(["local", "otel"]);
    const bootstrapSource = generated.virtualModules.get(generated.bootstrapId)!;
    expect(bootstrapSource).not.toContain("__eveProviderSetups");

    const paths = await materializeVirtualModules(outDir, generated);
    await import(pathToFileURL(paths.get(generated.instrumentationId!)!).href);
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
    const emptyGenerated = await prepareCompiledArtifacts({
      compileResult: await buildStaticManifest({ startPath: emptyApp.appRoot }),
      defaultWorkflowWorld: "local",
    });
    expect(emptyGenerated.instrumentationSlots).toEqual([]);

    const brokenApp = await createAppRoot("eve-compiled-artifacts-broken-inst-", {
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "Broken instrumentation.\n",
        "agent/instrumentation/broken.ts": 'throw new Error("instrumentation boom");\n',
      },
    });
    const brokenGenerated = await prepareCompiledArtifacts({
      compileResult: await buildStaticManifest({ startPath: brokenApp.appRoot }),
      defaultWorkflowWorld: "local",
    });
    const brokenPaths = await materializeVirtualModules(
      join(brokenApp.appRoot, ".workflow-build"),
      brokenGenerated,
    );
    await expect(
      import(
        `${pathToFileURL(brokenPaths.get(brokenGenerated.instrumentationId!)!).href}?case=throws`
      ),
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
    const generated = await prepareCompiledArtifacts({
      compileResult: await buildStaticManifest({ startPath: app.appRoot }),
      defaultWorkflowWorld: "local",
    });
    const paths = await materializeVirtualModules(outDir, generated);
    (globalThis as Record<string, unknown>).__eveChannelFactoryCalls = 0;
    (globalThis as Record<string, unknown>).__eveToolLoaded = false;

    const { default: data } = (await import(
      pathToFileURL(paths.get(COMPILED_ARTIFACTS_DATA_ID)!).href
    )) as { default: { agentEntryData: unknown } };
    const channelsEntry = (await import(
      pathToFileURL(paths.get(COMPILED_ARTIFACTS_CHANNELS_ENTRY_ID)!).href
    )) as {
      createRootChannels: (data: unknown) => Promise<readonly { readonly name: string }[]>;
    };
    const rootChannels = await channelsEntry.createRootChannels(data.agentEntryData);
    expect(rootChannels.some((channel) => channel.name === "hook")).toBe(true);
    expect((globalThis as Record<string, unknown>).__eveChannelFactoryCalls).toBe(1);
    expect((globalThis as Record<string, unknown>).__eveToolLoaded).toBe(false);

    const agentEntry = (await import(
      pathToFileURL(paths.get(COMPILED_ARTIFACTS_AGENT_ENTRY_ID)!).href
    )) as {
      createAgentEntry: (data: unknown) => StaticAgentEntry;
    };
    const entry = agentEntry.createAgentEntry(data.agentEntryData);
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
    const generated = await prepareCompiledArtifacts({
      compileResult: await buildStaticManifest({ startPath: app.appRoot }),
      defaultWorkflowWorld: "local",
    });
    const paths = await materializeVirtualModules(outDir, generated);
    (globalThis as Record<string, unknown>).__eveMountCalls = 0;
    (globalThis as Record<string, unknown>).__eveToolLoaded = false;

    const { default: data } = (await import(
      pathToFileURL(paths.get(COMPILED_ARTIFACTS_DATA_ID)!).href
    )) as { default: { agentEntryData: unknown } };
    const channelsEntry = (await import(
      pathToFileURL(paths.get(COMPILED_ARTIFACTS_CHANNELS_ENTRY_ID)!).href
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
    const rootChannels = await channelsEntry.createRootChannels(data.agentEntryData);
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
      pathToFileURL(paths.get(COMPILED_ARTIFACTS_AGENT_ENTRY_ID)!).href
    )) as {
      createAgentEntry: (data: unknown) => StaticAgentEntry;
    };
    expect(agentEntry.createAgentEntry(data.agentEntryData).agentConfig.channels).toHaveProperty(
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
    const generated = await prepareCompiledArtifacts({
      compileResult,
      defaultWorkflowWorld: "local",
    });
    await refreshCompiledArtifactsData(generated, {
      compileResult,
      hostedAgentId: "workspace:skills-agent",
      hostedLegacyAgentNames: ["skills-agent"],
    });
    const paths = await materializeVirtualModules(outDir, generated);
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
    const { default: data } = (await import(
      pathToFileURL(paths.get(COMPILED_ARTIFACTS_DATA_ID)!).href
    )) as {
      default: {
        agentEntryData: unknown;
        hostedAgentId?: string;
        hostedLegacyAgentNames?: readonly string[];
      };
    };
    expect(data.hostedAgentId).toBe("workspace:skills-agent");
    expect(data.hostedLegacyAgentNames).toEqual(["skills-agent"]);
    const agentEntry = (await import(
      pathToFileURL(paths.get(COMPILED_ARTIFACTS_AGENT_ENTRY_ID)!).href
    )) as {
      createAgentEntry: (data: unknown) => StaticAgentEntry;
    };
    expect(agentEntry.createAgentEntry(data.agentEntryData).agentConfig.skills).toHaveProperty(
      "research",
    );
  });
});
