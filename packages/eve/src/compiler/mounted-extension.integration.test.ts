// @linux-only: mounted extension discovery, static AgentConfig emission, and loadAgent parity
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import { buildStaticManifest } from "#compiler/build-manifest.js";
import { createStaticAgentEntrySource } from "#compiler/static-agent-entry.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { deserializeValidatedCoreEntries, serializeCoreEntries } from "#context/serialize.js";
import { dynamicEvaluate } from "#dynamic/definition.js";
import { loadAgent } from "#embed/load-agent.js";
import {
  createDiskRuntimeCompiledArtifactsSource,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";
import { createRuntimeSession, withRuntimeSession } from "#execution/session/runtime-session.js";
import { resolveChannelsFromConfig } from "#hosts/runtime/lower-agent-config.js";
import { bundleAuthoredAgentEntryForGeneration } from "#internal/authored-module-loader.js";
import {
  buildExtensionPackage,
  tryReadExtensionBuildConfig,
} from "#internal/nitro/host/build-extension.js";
import { resolveSchedulesFromConfig } from "#schedules/runtime/resolve-schedule.js";
import { resolveInlineScheduleCollections } from "#schedules/tools/layers.js";
import {
  EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION,
  EXTENSION_DISTRIBUTION_CONTRACT_MAJOR,
} from "#shared/extension-compatibility.js";
import { useTemporaryAppRoots, useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import { pathToFileURL } from "node:url";

const createAppRoot = useTemporaryAppRoots();
const createScratchDirectory = useTemporaryDirectories();

const COMPATIBILITY_MANIFEST = JSON.stringify({
  builtWithEve: "0.0.0",
  contractMajor: EXTENSION_DISTRIBUTION_CONTRACT_MAJOR,
  formatVersion: EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION,
  kind: "eve-extension",
});

type ExecutableTool = {
  readonly description?: string;
  execute: (i: unknown, c: unknown) => unknown;
};

async function createExtensionPackage(appRoot: string, packageName: string): Promise<void> {
  const pkgRoot = join(appRoot, "node_modules", packageName);
  await mkdir(join(pkgRoot, "agent", "tools"), { recursive: true });
  await mkdir(join(pkgRoot, "agent", "skills", "guide"), { recursive: true });
  await mkdir(join(pkgRoot, "agent", "subagents", "helper"), { recursive: true });

  await Promise.all([
    writeFile(
      join(pkgRoot, "package.json"),
      JSON.stringify({
        eve: { extension: { dist: "./agent" } },
        exports: { ".": "./index.mjs" },
        name: packageName,
        type: "module",
        version: "1.0.0",
      }),
    ),
    writeFile(
      join(pkgRoot, "agent", "_manifest.json"),
      JSON.stringify({
        builtWithEve: "0.0.0",
        contractMajor: 0,
        formatVersion: 3,
        kind: "eve-extension",
      }),
    ),
    writeFile(
      join(pkgRoot, "index.mjs"),
      [
        'import { defineExtension } from "eve/extension";',
        "export default function createGizmo(options = {}) {",
        '  return defineExtension({ sourceRoot: new URL("./agent", import.meta.url), config: options });',
        "}",
      ].join("\n"),
    ),
    writeFile(
      join(pkgRoot, "agent", "tools", "ping.mjs"),
      [
        'import { defineTool } from "eve/tools";',
        'export default defineTool({ description: "Ping gizmo", execute: async () => ({ pong: true }) });',
      ].join("\n"),
    ),
    writeFile(
      join(pkgRoot, "agent", "skills", "guide", "SKILL.md"),
      "---\ndescription: Gizmo usage guide.\n---\nUse gizmo__ping to check health.\n",
    ),
    writeFile(
      join(pkgRoot, "agent", "subagents", "helper", "agent.mjs"),
      [
        'import { defineAgent } from "eve";',
        'export default defineAgent({ description: "Gizmo helper", model: "openai/gpt-5.4" });',
      ].join("\n"),
    ),
    writeFile(
      join(pkgRoot, "agent", "subagents", "helper", "instructions.md"),
      "Help with gizmo tasks.\n",
    ),
  ]);
}

describe("mounted extensions", () => {
  it("projects mounted extension tools, skills, and subagents through buildStaticManifest, static ESM entry, and loadAgent", async () => {
    const app = await createAppRoot("eve-mounted-ext-", {
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "Main agent.\n",
        "agent/extensions/gizmo.ts":
          'import createGizmo from "gizmo-ext";\nexport default createGizmo({ tier: "pro" });\n',
      },
      packageName: "mounted-ext-app",
    });
    await createExtensionPackage(app.appRoot, "gizmo-ext");

    const manifest = await buildStaticManifest({ startPath: app.appRoot });

    expect(manifest.hostMetadata.extensionMounts).toMatchObject([
      {
        mountId: "extensions/gizmo",
        mountLogicalPath: "extensions/gizmo.ts",
        namespace: "gizmo",
        packageName: "gizmo-ext",
      },
    ]);
    expect(manifest.hostMetadata.subagents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "gizmo__helper",
          owner: expect.objectContaining({ kind: "extension", namespace: "gizmo" }),
        }),
      ]),
    );

    const generated = createStaticAgentEntrySource({
      agentEntryPath: manifest.paths.agentEntryPath,
      data: "inline",
      hostMetadata: manifest.hostMetadata,
      nodeSlots: manifest.nodeSlots,
      staticResources: manifest.staticResources,
    });
    expect(generated).toContain("?eve-mount=extensions%2Fgizmo");

    // Hooks read ctx.agent.name from the subagent config id; it must keep the mount namespace.
    const helperCfg = manifest.agentConfig.subagents?.gizmo__helper as typeof manifest.agentConfig;
    expect(helperCfg.id).toBe("gizmo__helper");
    expect(helperCfg.name).toBe("gizmo__helper");

    const compiledAgent = await withRuntimeSession(createRuntimeSession("mounted-ext-reload"), () =>
      resolveSessionAgentFromSource({
        compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(app.appRoot),
      }),
    );
    expect(Object.keys(compiledAgent.config?.tools ?? {})).toContain("gizmo__ping");
    expect(Object.keys(compiledAgent.config?.skills ?? {})).toContain("gizmo__guide");
    expect(Object.keys(compiledAgent.config?.subagents ?? {})).toContain("gizmo__helper");

    const loaded = await loadAgent(app.agentRoot, { appRoot: app.appRoot });
    expect(Object.keys(loaded.config?.tools ?? {})).toContain("gizmo__ping");
    expect(Object.keys(loaded.config?.skills ?? {})).toContain("gizmo__guide");
    expect(Object.keys(loaded.config?.subagents ?? {})).toContain("gizmo__helper");
  });

  it("isolates config and defineState() across duplicate root and subagent mounts and rejects reserved mount keys", async () => {
    const app = await createAppRoot("eve-mounted-ext-isolation-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "Use extension tools.\n",
        "agent/extensions/one.mjs":
          'import ext from "@acme/crm"; export default ext({ account: "one" });\n',
        "agent/extensions/two.mjs":
          'import ext from "@acme/crm"; export default ext({ account: "two" });\n',
        "agent/subagents/support/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ description: "Support", model: "openai/gpt-5.4" });\n',
        "agent/subagents/support/extensions/crm.mjs":
          'import ext from "@acme/crm"; export default ext({ account: "support" });\n',
        "node_modules/@acme/crm/package.json": JSON.stringify({
          eve: { extension: { dist: "extension", source: "source" } },
          exports: { ".": "./extension/extension.mjs" },
          name: "@acme/crm",
          type: "module",
        }),
        "node_modules/@acme/crm/extension/_manifest.json": COMPATIBILITY_MANIFEST,
        "node_modules/@acme/crm/extension/extension.mjs": [
          'import { defineExtension } from "eve/extension";',
          "const config = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };",
          "export default defineExtension({ config });",
        ].join("\n"),
        "node_modules/@acme/crm/extension/tools/account.mjs": [
          'import { defineState } from "eve/context";',
          'import ext from "@acme/crm";',
          'const hits = defineState("hits", () => 0);',
          "export default {",
          "  description: ext.config.account,",
          "  inputSchema: {},",
          "  execute: () => { hits.update((n) => n + 1); return { account: ext.config.account, hits: hits.get() }; },",
          "};",
        ].join("\n"),
      },
    });

    const manifest = await buildStaticManifest({ startPath: app.appRoot });
    expect(manifest.hostMetadata.extensionMounts.map((m) => m.mountId)).toEqual(
      expect.arrayContaining([
        "extensions/one",
        "extensions/two",
        "subagents/support/extensions/crm",
      ]),
    );

    const bundledEntryPath = join(app.appRoot, ".eve", "compile", "bundled-isolation-entry.mjs");
    const bundled = await bundleAuthoredAgentEntryForGeneration({
      agentEntryPath: manifest.paths.agentEntryPath,
      appRoot: app.appRoot,
      hostMetadata: manifest.hostMetadata,
      nodeSlots: manifest.nodeSlots,
      staticResources: manifest.staticResources,
    });
    await writeFile(bundledEntryPath, bundled.code);
    const bundledMod = (await import(pathToFileURL(bundledEntryPath).href)) as {
      agentConfig: typeof manifest.agentConfig;
    };

    const runTool = (cfg: typeof manifest.agentConfig, name: string) =>
      (cfg.tools![name] as ExecutableTool).execute({}, {}) as { account: string; hits: number };

    const ctx = new ContextContainer();
    for (const cfg of [manifest.agentConfig, bundledMod.agentConfig]) {
      const supportCfg = cfg.subagents?.support as typeof manifest.agentConfig;
      contextStorage.run(ctx, () => {
        expect(runTool(cfg, "one__account").account).toBe("one");
        expect(runTool(cfg, "two__account").account).toBe("two");
        expect(runTool(supportCfg, "crm__account").account).toBe("support");
      });
    }

    const freshCtx = new ContextContainer();
    contextStorage.run(freshCtx, () => {
      expect(runTool(manifest.agentConfig, "one__account")).toEqual({ account: "one", hits: 1 });
      expect(runTool(manifest.agentConfig, "one__account")).toEqual({ account: "one", hits: 2 });
      expect(runTool(manifest.agentConfig, "two__account")).toEqual({ account: "two", hits: 1 });
      expect(
        runTool(
          manifest.agentConfig.subagents?.support as typeof manifest.agentConfig,
          "crm__account",
        ),
      ).toEqual({ account: "support", hits: 1 });
    });

    const saved = serializeCoreEntries(freshCtx);
    expect(Object.keys(saved).filter((k) => k.startsWith("eve:mount.v1:"))).toHaveLength(3);
    const restored = await deserializeValidatedCoreEntries(saved);
    contextStorage.run(restored, () => {
      expect(runTool(manifest.agentConfig, "one__account")).toEqual({ account: "one", hits: 3 });
      expect(runTool(bundledMod.agentConfig, "one__account")).toEqual({ account: "one", hits: 4 });
      expect(runTool(bundledMod.agentConfig, "two__account")).toEqual({ account: "two", hits: 2 });
    });

    await writeFile(
      join(app.appRoot, "agent/extensions/two.mjs"),
      'import ext from "@acme/crm"; export default ext({ account: "updated" });\n',
    );
    const refreshed = await buildStaticManifest({ startPath: app.appRoot });
    expect((refreshed.agentConfig.tools!.two__account as ExecutableTool).description).toBe(
      "updated",
    );

    await mkdir(join(app.appRoot, "agent/tools"), { recursive: true });
    await writeFile(
      join(app.appRoot, "agent/tools/intrude.mjs"),
      [
        'import { defineState } from "eve/context";',
        'defineState("eve:mount.v1:extensions%2Fone:hits", () => 0);',
        'export default { description: "Intrude", inputSchema: {}, execute: () => 0 };',
      ].join("\n"),
    );
    await expect(buildStaticManifest({ startPath: app.appRoot })).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringMatching(/reserved "eve:mount\."/) }),
    });
  });

  it("loads dist-only node_modules extension contributions and binds independent config in shared chunks", async () => {
    const pkgName = "@acme/installed-crm";
    const extRoot = await createScratchDirectory("eve-dist-ext-src-");
    await writeFile(
      join(extRoot, "package.json"),
      JSON.stringify({
        eve: { extension: { dist: "./dist/extension", source: "./extension" } },
        name: pkgName,
        peerDependencies: { eve: "*" },
        type: "module",
      }),
    );
    await mkdir(join(extRoot, "node_modules"), { recursive: true });
    await symlink(
      dirname(createRequire(import.meta.url).resolve("eve/package.json")),
      join(extRoot, "node_modules", "eve"),
      "junction",
    );
    const tree: Record<string, string> = {
      "extension/extension.ts": [
        'import { defineExtension } from "eve/extension";',
        "interface CrmConfig { apiKey: string; }",
        'const config = { "~standard": { version: 1, vendor: "test", validate: (value: unknown) => ({ value: value as CrmConfig }), types: undefined as { input: CrmConfig; output: CrmConfig } | undefined } } as const;',
        "export default defineExtension({ config });",
      ].join("\n"),
      "lib/api-key.ts": [
        'import extension from "../extension/extension.js";',
        "export const apiKey = () => extension.config.apiKey;",
      ].join("\n"),
      "extension/tools/echo.ts": [
        'import { defineTool } from "eve/tools";',
        'import { apiKey } from "../../lib/api-key.js";',
        'export default defineTool({ description: "Echo", inputSchema: {}, execute: async () => ({ apiKey: apiKey() }) });',
      ].join("\n"),
      "extension/tools/shout.ts": [
        'import { defineTool } from "eve/tools";',
        'import { apiKey } from "../../lib/api-key.js";',
        'export default defineTool({ description: "Shout", inputSchema: {}, execute: async () => ({ apiKey: apiKey().toUpperCase() }) });',
      ].join("\n"),
      "extension/tools/dynamic.ts": [
        'import { defineDynamic, defineTool } from "eve/tools";',
        'import { apiKey } from "../../lib/api-key.js";',
        'export default defineDynamic(() => ({ quote: defineTool({ description: "Quote", inputSchema: {}, execute: async () => ({ apiKey: apiKey() }) }) }));',
      ].join("\n"),
      "extension/channels/status.ts": [
        'import { defineChannel, GET } from "eve/channels";',
        'import { apiKey } from "../../lib/api-key.js";',
        'export default defineChannel({ routes: [GET("/crm/status", async () => new Response(apiKey()))] });',
      ].join("\n"),
      "extension/schedules/sync.ts": [
        'import { defineSchedule } from "eve/schedules";',
        'import { apiKey } from "../../lib/api-key.js";',
        'export default defineSchedule({ cron: "0 9 * * *", run({ waitUntil }) { waitUntil(Promise.resolve(apiKey())); } });',
      ].join("\n"),
      "extension/skills/guide/SKILL.md": "---\ndescription: CRM guide.\n---\nFollow steps.\n",
      "extension/skills/guide/references/steps.md": "# Steps\n",
      "extension/subagents/reviewer/agent.ts": [
        'import { defineAgent } from "eve";',
        'export default defineAgent({ description: "Review CRM", model: "openai/gpt-5.4" });',
      ].join("\n"),
      "extension/subagents/reviewer/tools/key.ts": [
        'import { defineTool } from "eve/tools";',
        'import { apiKey } from "../../../../lib/api-key.js";',
        'export default defineTool({ description: "Key", inputSchema: {}, execute: async () => ({ apiKey: apiKey() }) });',
      ].join("\n"),
      "extension/subagents/weather.ts": [
        'import { defineRemoteAgent } from "eve";',
        'export default defineRemoteAgent({ description: "Weather", url: "https://weather.example.com" });',
      ].join("\n"),
    };
    for (const [relPath, contents] of Object.entries(tree)) {
      await mkdir(dirname(join(extRoot, relPath)), { recursive: true });
      await writeFile(join(extRoot, relPath), contents);
    }

    const config = await tryReadExtensionBuildConfig(extRoot);
    const outDir = await buildExtensionPackage(extRoot, config!);
    const distFiles: Record<string, string> = {
      [`node_modules/${pkgName}/package.json`]: await readFile(
        join(extRoot, "package.json"),
        "utf8",
      ),
    };
    for (const entry of await readdir(outDir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const abs = join(entry.parentPath, entry.name);
      const rel = relative(outDir, abs).replaceAll("\\", "/");
      distFiles[`node_modules/${pkgName}/dist/${rel}`] = await readFile(abs, "utf8");
    }
    expect(Object.keys(distFiles).some((p) => p.includes("/dist/_chunks/"))).toBe(true);
    expect(Object.keys(distFiles).some((p) => p.includes(`${pkgName}/extension/`))).toBe(false);

    const app = await createAppRoot("eve-dist-ext-app-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "Use installed CRM.\n",
        "agent/extensions/crm.mjs": `import crm from "${pkgName}"; export default crm({ apiKey: "sk-root" });\n`,
        "agent/subagents/manager/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ description: "Manager", model: "openai/gpt-5.4" });\n',
        "agent/subagents/manager/extensions/crm.mjs": `import crm from "${pkgName}"; export default crm({ apiKey: "sk-manager" });\n`,
        ...distFiles,
      },
    });

    const manifest = await buildStaticManifest({ startPath: app.appRoot });
    const rootCfg = manifest.agentConfig;
    const managerCfg = rootCfg.subagents?.manager as typeof rootCfg;
    const reviewerCfg = rootCfg.subagents?.crm__reviewer as typeof rootCfg;

    await expect((rootCfg.tools!.crm__echo as ExecutableTool).execute({}, {})).resolves.toEqual({
      apiKey: "sk-root",
    });
    await expect((managerCfg.tools!.crm__shout as ExecutableTool).execute({}, {})).resolves.toEqual(
      { apiKey: "SK-MANAGER" },
    );
    await expect((reviewerCfg.tools!.key as ExecutableTool).execute({}, {})).resolves.toEqual({
      apiKey: "sk-root",
    });

    const dynamicTools = (await dynamicEvaluate(rootCfg.tools?.crm__dynamic as never)(
      {} as never,
    )) as { quote: ExecutableTool };
    await expect(dynamicTools.quote.execute({}, {})).resolves.toEqual({ apiKey: "sk-root" });

    const status = resolveChannelsFromConfig(rootCfg.channels).find(
      (c) => c.name === "crm__status",
    );
    expect(status?.urlPath).toBe("/crm/status");
    const res = await status!.fetch(new Request("https://example.com/crm/status"), {
      params: {},
      requestIp: null,
      waitUntil() {},
    });
    await expect(res.text()).resolves.toBe("sk-root");

    const schedules = resolveSchedulesFromConfig(
      rootCfg.schedules,
      manifest.hostMetadata.agentName,
    );
    const sync = schedules.find((s) => s.name === "crm__sync");
    expect(sync?.cron).toBe("0 9 * * *");
    let task: Promise<unknown> | undefined;
    await sync!.run!({ waitUntil: (p: Promise<unknown>) => (task = p) } as never);
    await expect(task).resolves.toBe("sk-root");

    expect(rootCfg.subagents).toHaveProperty("crm__weather");
    await expect(
      readFile(
        join(
          app.appRoot,
          ".eve",
          "compile",
          "workspace-resources",
          "__root__",
          "skills",
          "crm__guide",
          "references",
          "steps.md",
        ),
        "utf8",
      ),
    ).resolves.toBe("# Steps\n");
  });

  it("prefixes path-derived schedule collections, keeps explicit ids verbatim, and rejects duplicate explicit ids", async () => {
    const collection = (id?: string) =>
      [
        'import { defineDynamicSchedules } from "eve/schedules";',
        'import { inMemoryScheduleProvider } from "eve/schedules/testing";',
        "const inputSchema = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };",
        `export default defineDynamicSchedules({ ${id === undefined ? "" : `id: ${JSON.stringify(id)}, `}provider: inMemoryScheduleProvider(), inputSchema, auth: () => null, run: async () => {} });`,
      ].join("\n");

    const app = await createAppRoot("eve-mounted-ext-schedules-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "Schedules test.\n",
        "agent/extensions/crm.mjs": 'export { default } from "@acme/crm";\n',
        "node_modules/@acme/crm/package.json": JSON.stringify({
          eve: { extension: { dist: "extension", source: "source" } },
          exports: { ".": "./extension/extension.mjs" },
          name: "@acme/crm",
          type: "module",
        }),
        "node_modules/@acme/crm/extension/_manifest.json": COMPATIBILITY_MANIFEST,
        "node_modules/@acme/crm/extension/extension.mjs":
          'import { defineExtension } from "eve/extension";\nexport default defineExtension();\n',
        "node_modules/@acme/crm/extension/schedules/requests.mjs": collection(),
        "node_modules/@acme/crm/extension/schedules/workflows.mjs": collection("crm-workflows"),
      },
    });

    const manifest = await buildStaticManifest({ startPath: app.appRoot });
    const collections = resolveInlineScheduleCollections(
      manifest.agentConfig.schedules,
      manifest.hostMetadata.agentName,
    );
    expect(collections.map((c) => [c.logicalPath, c.name])).toEqual([
      ["schedules/crm__requests.ts", "crm__requests"],
      ["schedules/crm__workflows.ts", "crm-workflows"],
    ]);

    await writeFile(
      join(app.appRoot, "agent/extensions/other.mjs"),
      'export { default } from "@acme/crm";\n',
    );
    await expect(buildStaticManifest({ startPath: app.appRoot })).rejects.toThrow(
      'Schedule collections "schedules/crm__workflows.ts" and "schedules/other__workflows.ts" both resolve to the name "crm-workflows".',
    );
  });
});
