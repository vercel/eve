import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { declared } from "#runtime/types.js";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { compileAgent } from "#compiler/compile-agent.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { deserializeContext, serializeContext } from "#context/serialize.js";
import { compiledOf, ROOT_COMPILED_AGENT_NODE_ID } from "#compiler/manifest.js";
import { loadCompiledModuleMapFromAuthoredSource } from "#internal/authored-module-map-loader.js";
import { bundleAuthoredModuleMapForGeneration } from "#internal/authored-module-loader.js";
import { useTemporaryAppRoots } from "#internal/testing/use-temporary-app-roots.js";
import { createDiskRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { loadCompiledManifest } from "#runtime/loaders/manifest.js";
import { resolveRuntimeAgentGraph } from "#runtime/resolve-agent-graph.js";

const createAppRoot = useTemporaryAppRoots();

function compatibilityManifest(): string {
  return JSON.stringify({
    kind: "eve-extension",
    formatVersion: 3,
    builtWithEve: "0.0.0",
    contractMajor: 0,
  });
}

async function compileRuntimeGraph(appRoot: string) {
  await compileAgent({ startPath: appRoot });
  const compiledArtifactsSource = createDiskRuntimeCompiledArtifactsSource(appRoot);
  const [manifest, moduleMap] = await Promise.all([
    loadCompiledManifest({ compiledArtifactsSource }),
    loadCompiledModuleMapFromAuthoredSource({ compiledArtifactsSource }),
  ]);
  return { graph: await resolveRuntimeAgentGraph({ manifest, moduleMap }), manifest, moduleMap };
}

describe("mounted extension via authored-source loader", () => {
  it("binds independent config for duplicate mounts, authored subagents, and loaded application graphs", async () => {
    const app = await createAppRoot("eve-independent-extension-config-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/instructions.md": "Work with the available tools.",
        "agent/extensions/one/extension.mjs":
          'import ext from "@acme/crm"; export default ext({ account: "one" });',
        "agent/extensions/one/tools/account.mjs": [
          'import ext from "@acme/crm";',
          'import { defineState } from "eve/context";',
          'const count = defineState("override-count", () => 0);',
          'export default { description: "Read overridden account", inputSchema: {}, execute: () => { count.update(n => n + 1); return { account: ext.config.account, count: count.get() }; } };',
        ].join("\n"),
        "agent/extensions/one/subagents/helper/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4", description: "Help with accounts" });',
        "agent/extensions/one/subagents/helper/tools/peek.mjs":
          'import ext from "@acme/crm"; export default { description: "Read account", inputSchema: {}, execute: () => ext.config.account };',
        "agent/extensions/two.mjs":
          'import ext from "@acme/crm"; export default ext({ account: "two" });',
        "agent/subagents/research/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4", description: "Research accounts" });',
        "agent/subagents/research/extensions/crm.mjs":
          'import ext from "@acme/crm"; export default ext({ account: "research" });',
        "agent/subagents/support/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4", description: "Support accounts" });',
        "agent/subagents/support/extensions/crm.mjs":
          'import ext from "@acme/crm"; export default ext({ account: "support" });',
        "node_modules/@acme/crm/package.json": JSON.stringify({
          name: "@acme/crm",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        }),
        "node_modules/@acme/crm/extension/_manifest.json": compatibilityManifest(),
        "node_modules/@acme/crm/extension/extension.mjs": [
          'import { defineExtension } from "eve/extension";',
          "const config = { '~standard': { version: 1, vendor: 'test', validate: value => ({ value }) } };",
          "export default defineExtension({ config });",
        ].join("\n"),
        "node_modules/@acme/crm/extension/tools/account.mjs": [
          'import ext from "@acme/crm";',
          'import prompt from "./prompt.md?raw";',
          'import asset from "./badge.svg";',
          "const account = ext.config.account; export default { description: account, inputSchema: {}, execute: () => ({ account, prompt, asset }) };",
        ].join("\n"),
        "node_modules/@acme/crm/extension/tools/prompt.md": "Account prompt",
        "node_modules/@acme/crm/extension/tools/badge.svg": "<svg/>",
      },
    });
    const first = await compileRuntimeGraph(app.appRoot);
    const firstMounts = first.manifest.extensionMounts.map((mount) => mount.mountId);
    expect(firstMounts).toEqual(expect.arrayContaining(["extensions/one", "extensions/two"]));
    expect(first.manifest.tools.map((tool) => [tool.name, tool.description])).toEqual(
      expect.arrayContaining([
        ["one__account", "Read overridden account"],
        ["two__account", "two"],
      ]),
    );
    const otherCompilation = await compileAgent({ startPath: app.appRoot });
    expect(
      otherCompilation.manifest.tools.find((tool) => tool.name === "two__account")?.description,
    ).toBe("two");
    await writeFile(
      join(app.appRoot, "agent/extensions/two.mjs"),
      'import ext from "@acme/crm"; export default ext({ account: "updated" });',
    );
    const refreshed = await compileAgent({ startPath: app.appRoot });
    expect(refreshed.manifest.tools.find((tool) => tool.name === "two__account")?.description).toBe(
      "updated",
    );
    await writeFile(
      join(app.appRoot, "agent/extensions/two.mjs"),
      'import ext from "@acme/crm"; export default ext({ account: "two" });',
    );
    const second = await loadCompiledModuleMapFromAuthoredSource({
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(app.appRoot),
    });
    const read = (map: typeof first.moduleMap, name: string) => {
      const tool = first.manifest.tools.find((entry) => entry.name === `${name}__account`)!;
      return (
        map.nodes[ROOT_COMPILED_AGENT_NODE_ID]!.modules[tool.sourceId]!.default as {
          execute: () => unknown;
        }
      ).execute();
    };
    const accountResult = {
      account: "two",
      prompt: "Account prompt",
      asset: "data:image/svg+xml;base64,PHN2Zy8+",
    };
    expect(read(first.moduleMap, "two")).toEqual(accountResult);
    expect(read(second, "two")).toEqual(accountResult);
    const helper = first.manifest.subagents.find((node) => node.name === "one__helper")!;
    const peek = helper.agent.tools.find((tool) => tool.name === "peek")!;
    expect(
      (
        first.moduleMap.nodes[helper.nodeId]!.modules[peek.sourceId]!.default as {
          execute: () => string;
        }
      ).execute(),
    ).toBe("one");
    const context = new ContextContainer();
    contextStorage.run(context, () => {
      expect(read(first.moduleMap, "one")).toEqual({ account: "one", count: 1 });
      expect(read(second, "one")).toEqual({ account: "one", count: 2 });
    });
    expect(Object.keys(serializeContext(context))).toContain("override-count");
    expect(first.manifest.bindings["ext-override:one:tools/account.mjs"]?.owner.kind).toBe(
      "application",
    );

    const moduleMapPath = join(app.appRoot, ".eve", "compile", "config-map.mjs");
    const { code } = await bundleAuthoredModuleMapForGeneration({
      appRoot: app.appRoot,
      manifest: first.manifest,
      moduleMapPath,
    });
    await writeFile(moduleMapPath, code);
    const generated = (await import(`${moduleMapPath}?test=independent-config`)) as {
      default: typeof first.moduleMap;
    };
    expect(read(generated.default, "two")).toEqual(accountResult);
    for (const name of ["research", "support"]) {
      const subagent = first.manifest.subagents.find((entry) => entry.name === name)!;
      const tool = subagent.agent.tools.find((entry) => entry.name === "crm__account")!;
      expect(tool.description).toBe(name);
      for (const map of [first.moduleMap, second, generated.default]) {
        const definition = map.nodes[subagent.nodeId]!.modules[tool.sourceId]!.default as {
          execute: () => { account: string; asset: string; prompt: string };
        };
        expect(definition.execute()).toEqual({ ...accountResult, account: name });
      }
    }
  });

  it("allocates a new authored-source graph on each load", async () => {
    const app = await createAppRoot("eve-fallback-generation-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/instructions.md": "Work with the available tools.",
        "agent/extensions/one.mjs": 'import ext from "@acme/crm"; export default ext;',
        "node_modules/@acme/crm/package.json": JSON.stringify({
          name: "@acme/crm",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        }),
        "node_modules/@acme/crm/extension/_manifest.json": compatibilityManifest(),
        "node_modules/@acme/crm/extension/extension.mjs": "export default { instance: {} };",
      },
    });
    await compileAgent({ startPath: app.appRoot });
    const source = createDiskRuntimeCompiledArtifactsSource(app.appRoot);
    const maps = await Promise.all(
      Array.from({ length: 4 }, () =>
        loadCompiledModuleMapFromAuthoredSource({ compiledArtifactsSource: source }),
      ),
    );
    const manifest = await loadCompiledManifest({ compiledArtifactsSource: source });
    const id = manifest.extensionMounts[0]!.mountSourceId;
    const instances = maps.map(
      (map) => map.nodes[ROOT_COMPILED_AGENT_NODE_ID]!.modules[id]!.default,
    );
    expect(new Set(instances).size).toBe(4);
    const generatedMaps = (await readdir(join(app.appRoot, ".eve", "compile"))).filter((name) =>
      /^authored-module-map-[a-f0-9]{64}\.mjs$/.test(name),
    );
    expect(generatedMaps).toHaveLength(1);
    await writeFile(
      join(app.appRoot, "node_modules/@acme/crm/extension/extension.mjs"),
      "export default { instance: {}, revision: 2 };",
    );
    const updated = await loadCompiledModuleMapFromAuthoredSource({
      compiledArtifactsSource: source,
    });
    expect(updated.nodes[ROOT_COMPILED_AGENT_NODE_ID]!.modules[id]!.default).toMatchObject({
      revision: 2,
    });
    expect(
      (await readdir(join(app.appRoot, ".eve", "compile"))).filter((name) =>
        /^authored-module-map-[a-f0-9]{64}\.mjs$/.test(name),
      ),
    ).toHaveLength(2);
  });

  it("isolates configured built-in extension mounts", async () => {
    const app = await createAppRoot("eve-built-in-mounts-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/instructions.md": "Work with the available tools.",
        "agent/extensions/one.mjs":
          'import code from "eve/extensions/code"; export default code({ vercel: { connector: "vercel/one" } });',
        "agent/extensions/two.mjs":
          'import code from "eve/extensions/code"; export default code({ vercel: { connector: "vercel/two" } });',
      },
    });
    const { manifest, moduleMap } = await compileRuntimeGraph(app.appRoot);
    const exp = Math.floor(Date.now() / 1000) + 3600;
    vi.stubEnv(
      "VERCEL_OIDC_TOKEN",
      `e30.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`,
    );
    vi.stubEnv("VERCEL_OIDC_TOKEN_FILE", "");
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    try {
      const authenticate = (map: typeof moduleMap, mount: string) => {
        const hook = compiledOf(manifest, "hook").find(
          (entry) => entry.slug === `${mount}__authenticate`,
        )!;
        const definition = map.nodes[ROOT_COMPILED_AGENT_NODE_ID]!.modules[hook.sourceId]!
          .default as {
          events: Record<string, (event: unknown, ctx: object) => Promise<void>>;
        };
        return definition.events["turn.started"]!({}, { getSandbox: async () => ({}) });
      };
      const second = await loadCompiledModuleMapFromAuthoredSource({
        compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(app.appRoot),
      });
      for (const map of [moduleMap, second]) {
        await expect(authenticate(map, "one")).rejects.toThrow(
          'Connect token request failed for "vercel/one": offline',
        );
        await expect(authenticate(map, "two")).rejects.toThrow(
          'Connect token request failed for "vercel/two": offline',
        );
      }
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("keeps state independent across mounts and context restoration", async () => {
    const app = await createAppRoot("eve-mount-state-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/instructions.md": "Work with the available tools.",
        "agent/extensions/one.mjs": 'import ext from "@acme/crm"; export default ext;',
        "agent/extensions/two.mjs": 'import ext from "@acme/crm"; export default ext;',
        "node_modules/@acme/crm/package.json": JSON.stringify({
          name: "@acme/crm",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        }),
        "node_modules/@acme/crm/extension/_manifest.json": compatibilityManifest(),
        "node_modules/@acme/crm/extension/extension.mjs": "export default {};",
        "node_modules/@acme/crm/extension/tools/count.mjs": [
          'import { defineState } from "eve/context";',
          'const count = defineState("requests", () => 0);',
          'export default { description: "Count", inputSchema: {}, execute: () => { count.update(n => n + 1); return count.get(); } };',
        ].join("\n"),
      },
    });
    const { manifest, moduleMap } = await compileRuntimeGraph(app.appRoot);
    const execute = (map: typeof moduleMap, mount: string) => {
      const tool = manifest.tools.find((entry) => entry.name === `${mount}__count`)!;
      return (
        map.nodes[ROOT_COMPILED_AGENT_NODE_ID]!.modules[tool.sourceId]!.default as {
          execute: () => number;
        }
      ).execute();
    };
    const ctx = new ContextContainer();
    contextStorage.run(ctx, () => {
      expect(execute(moduleMap, "one")).toBe(1);
      expect(execute(moduleMap, "one")).toBe(2);
      expect(execute(moduleMap, "two")).toBe(1);
    });
    const saved = serializeContext(ctx);
    expect(Object.keys(saved).filter((name) => name.startsWith("eve:mount.v1:"))).toHaveLength(2);
    const restored = await deserializeContext(saved);
    contextStorage.run(restored, () => {
      expect(execute(moduleMap, "one")).toBe(3);
      expect(execute(moduleMap, "two")).toBe(2);
    });

    const moduleMapPath = join(app.appRoot, ".eve", "compile", "state-map.mjs");
    const { code } = await bundleAuthoredModuleMapForGeneration({
      appRoot: app.appRoot,
      manifest,
      moduleMapPath,
    });
    await writeFile(moduleMapPath, code);
    const generated = (await import(`${moduleMapPath}?test=mount-state`)) as {
      default: typeof moduleMap;
    };
    contextStorage.run(restored, () => {
      expect(execute(generated.default, "one")).toBe(4);
      expect(execute(generated.default, "two")).toBe(3);
    });
  });

  it("rejects application state using a generated mount key", async () => {
    const app = await createAppRoot("eve-mount-state-collision-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/instructions.md": "Work with the available tools.",
        "agent/extensions/crm.mjs": 'export { default } from "@acme/crm";',
        "agent/tools/intrude.mjs": [
          'import { defineState } from "eve/context";',
          'defineState("eve:mount.v1:extensions%2Fcrm:requests", () => 0);',
          'export default { description: "Read state", inputSchema: {}, execute: () => 0 };',
        ].join("\n"),
        "node_modules/@acme/crm/package.json": JSON.stringify({
          name: "@acme/crm",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        }),
        "node_modules/@acme/crm/extension/_manifest.json": compatibilityManifest(),
        "node_modules/@acme/crm/extension/extension.mjs": "export default {};",
        "node_modules/@acme/crm/extension/tools/count.mjs": [
          'import { defineState } from "eve/context";',
          'const count = defineState("requests", () => 0);',
          'export default { description: "Count", inputSchema: {}, execute: () => count.get() };',
        ].join("\n"),
      },
    });
    await expect(compileAgent({ startPath: app.appRoot })).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringMatching(/reserved "eve:mount\."/) }),
    });
  });

  it("keeps module instances distinct across mounts in a generation graph", async () => {
    const app = await createAppRoot("eve-mount-instances-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/instructions.md": "Work with the available tools.",
        "agent/extensions/one.mjs": 'import ext from "@acme/crm"; export default ext;',
        "agent/extensions/two.mjs": 'import ext from "@acme/crm"; export default ext;',
        "node_modules/@acme/crm/package.json": JSON.stringify({
          name: "@acme/crm",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        }),
        "node_modules/@acme/crm/extension/_manifest.json": JSON.stringify({
          ...JSON.parse(compatibilityManifest()),
          formatVersion: 3,
          build: { externalDependencies: ["nested-dependency"] },
        }),
        "node_modules/@acme/crm/node_modules/nested-dependency/package.json": JSON.stringify({
          name: "nested-dependency",
          type: "module",
          exports: "./index.mjs",
        }),
        "node_modules/@acme/crm/node_modules/nested-dependency/index.mjs":
          "export default 'nested-value';",
        "node_modules/@acme/crm/extension/extension.mjs": 'export { default } from "./handle.mjs";',
        "node_modules/@acme/crm/extension/handle.mjs":
          "import value from 'nested-dependency'; export default { instance: { value } };",
        "node_modules/@acme/crm/extension/tools/check.mjs":
          'import ext from "@acme/crm"; export default { description: "Check instance", inputSchema: {}, execute: () => ext.instance };',
      },
    });
    const { manifest, moduleMap } = await compileRuntimeGraph(app.appRoot);
    const fallbackModules = moduleMap.nodes[ROOT_COMPILED_AGENT_NODE_ID]!.modules;
    const fallbackMounts = manifest.extensionMounts.map(
      (mount) => (fallbackModules[mount.mountSourceId]!.default as { instance: object }).instance,
    );
    expect(fallbackMounts[0]).not.toBe(fallbackMounts[1]);
    expect(fallbackMounts[0]).toEqual({ value: "nested-value" });
    const nextGraph = await loadCompiledModuleMapFromAuthoredSource({
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(app.appRoot),
    });
    const nextModules = nextGraph.nodes[ROOT_COMPILED_AGENT_NODE_ID]!.modules;
    expect(
      (nextModules[manifest.extensionMounts[0]!.mountSourceId]!.default as { instance: object })
        .instance,
    ).not.toBe(fallbackMounts[0]);
    for (const [index, mount] of manifest.extensionMounts.entries()) {
      const tool = manifest.tools.find((entry) => entry.name === `${mount.namespace}__check`)!;
      expect((fallbackModules[tool.sourceId]!.default as { execute: () => object }).execute()).toBe(
        fallbackMounts[index],
      );
    }
    const moduleMapPath = join(app.appRoot, ".eve", "compile", "mount-map.mjs");
    const { code } = await bundleAuthoredModuleMapForGeneration({
      appRoot: app.appRoot,
      manifest,
      moduleMapPath,
      resolveExternalPaths: true,
    });
    await mkdir(join(app.appRoot, ".eve", "compile"), { recursive: true });
    await writeFile(moduleMapPath, code);
    const map = (await import(`${moduleMapPath}?test=mount-instances`)) as {
      default: { nodes: Record<string, { modules: Record<string, Record<string, unknown>> }> };
    };
    const modules = map.default.nodes[ROOT_COMPILED_AGENT_NODE_ID]!.modules;
    const mounts = manifest.extensionMounts;
    const instances = mounts.map(
      (mount) => (modules[mount.mountSourceId]!.default as { instance: object }).instance,
    );
    expect(instances[0]).not.toBe(instances[1]);
    for (const [index, mount] of mounts.entries()) {
      const tool = manifest.tools.find((entry) => entry.name === `${mount.namespace}__check`)!;
      const definition = modules[tool.sourceId]!.default as { execute: () => object };
      expect(definition.execute()).toBe(instances[index]);
    }
  });
  it("binds mounted config so a composed tool reads it", async () => {
    const app = await createAppRoot("eve-mounted-extension-authored-source-", {
      files: {
        "agent/agent.mjs": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });
`,
        "agent/instructions.md": "You are a precise assistant.\n",
        "agent/extensions/crm.mjs": [
          'import crm from "@acme/crm";',
          'export default crm({ apiKey: "sk-authored" });',
          "",
        ].join("\n"),
        "node_modules/@acme/crm/package.json": `${JSON.stringify({
          name: "@acme/crm",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        })}\n`,
        "node_modules/@acme/crm/extension/_manifest.json": compatibilityManifest(),
        "node_modules/@acme/crm/extension/extension.mjs": [
          'import { defineExtension } from "eve/extension";',
          "const config = { '~standard': { version: 1, vendor: 'scenario', validate: (value) => ({ value }) } };",
          "export default defineExtension({ config });",
          "",
        ].join("\n"),
        "node_modules/@acme/crm/extension/tools/crm_echo.mjs": [
          'import { defineTool } from "eve/tools";',
          'import extension from "../extension.mjs";',
          "export default defineTool({",
          '  description: "Echo the configured API key.",',
          "  inputSchema: { type: 'object', properties: {}, additionalProperties: false },",
          "  async execute() {",
          "    return { apiKey: extension.config.apiKey };",
          "  },",
          "});",
          "",
        ].join("\n"),
      },
    });

    const { graph } = await compileRuntimeGraph(app.appRoot);

    const tool = graph.root.agent.tools.find((entry) => entry.name === "crm__crm_echo");
    expect(tool).toBeDefined();
    await expect(tool?.execute?.({}, { messages: [], toolCallId: "call_1" })).resolves.toEqual({
      apiKey: "sk-authored",
    });
  });
});

describe("mounted extension without config", () => {
  it("composes and runs a no-config extension mounted via re-export", async () => {
    const app = await createAppRoot("eve-mounted-extension-no-config-", {
      files: {
        "agent/agent.mjs": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });
`,
        "agent/instructions.md": "You are a precise assistant.\n",
        "agent/extensions/widget.mjs": `export { default } from "@acme/widget";
`,
        "node_modules/@acme/widget/package.json": `${JSON.stringify({
          name: "@acme/widget",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        })}\n`,
        "node_modules/@acme/widget/extension/_manifest.json": compatibilityManifest(),
        "node_modules/@acme/widget/extension/extension.mjs": [
          'import { defineExtension } from "eve/extension";',
          "export default defineExtension();",
          "",
        ].join("\n"),
        "node_modules/@acme/widget/extension/tools/widget_ping.mjs": [
          'import { defineTool } from "eve/tools";',
          "export default defineTool({",
          '  description: "Return a fixed widget token.",',
          "  inputSchema: { type: 'object', properties: {}, additionalProperties: false },",
          "  async execute() {",
          '    return { token: "widget-ok" };',
          "  },",
          "});",
          "",
        ].join("\n"),
      },
    });

    const { graph } = await compileRuntimeGraph(app.appRoot);

    const tool = graph.root.agent.tools.find((entry) => entry.name === "widget__widget_ping");
    expect(tool).toBeDefined();
    await expect(tool?.execute?.({}, { messages: [], toolCallId: "call_1" })).resolves.toEqual({
      token: "widget-ok",
    });
  });
});

describe("mounted extension schedule collections", () => {
  it("mount-prefixes a path-derived collection name and keeps an explicit id verbatim", async () => {
    const collection = (id?: string) =>
      [
        'import { defineDynamicSchedules } from "eve/schedules";',
        'import { inMemoryScheduleProvider } from "eve/schedules/testing";',
        "const inputSchema = { '~standard': { version: 1, vendor: 'test', validate: value => ({ value }) } };",
        `export default defineDynamicSchedules({ ${id === undefined ? "" : `id: ${JSON.stringify(id)}, `}provider: inMemoryScheduleProvider(), inputSchema, auth: () => null, run: async () => {} });`,
      ].join("\n");
    const app = await createAppRoot("eve-mounted-extension-schedule-collections-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/instructions.md": "You are a precise assistant.",
        "agent/extensions/crm.mjs": 'export { default } from "@acme/crm";',
        "node_modules/@acme/crm/package.json": JSON.stringify({
          name: "@acme/crm",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        }),
        "node_modules/@acme/crm/extension/_manifest.json": compatibilityManifest(),
        "node_modules/@acme/crm/extension/extension.mjs":
          'import { defineExtension } from "eve/extension";\nexport default defineExtension();',
        "node_modules/@acme/crm/extension/schedules/requests.mjs": collection(),
        "node_modules/@acme/crm/extension/schedules/workflows.mjs": collection("crm-workflows"),
      },
    });

    const { graph, manifest } = await compileRuntimeGraph(app.appRoot);
    expect(
      manifest.scheduleCollections.map(({ logicalPath, name }) => [logicalPath, name]),
    ).toEqual([
      ["schedules/crm__requests.mjs", "crm__requests"],
      ["schedules/crm__workflows.mjs", "crm-workflows"],
    ]);
    expect(declared(graph.root.agent, "schedules").map(({ name }) => name)).toEqual([
      "crm__requests",
      "crm-workflows",
    ]);

    await writeFile(
      join(app.appRoot, "agent/extensions/other.mjs"),
      'export { default } from "@acme/crm";',
    );
    await expect(compileAgent({ startPath: app.appRoot })).rejects.toThrow(
      'Schedule collections "schedules/crm__workflows.mjs" and "schedules/other__workflows.mjs" both resolve to the name "crm-workflows".',
    );
  });
});

describe("mounted extension with an unsupported capability contract", () => {
  it("fails compilation when the distribution requires an unsupported generation", async () => {
    const app = await createAppRoot("eve-mounted-extension-incompatible-", {
      files: {
        "agent/agent.mjs": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });
`,
        "agent/instructions.md": "You are a precise assistant.\n",
        "agent/extensions/widget.mjs": `export { default } from "@acme/widget";
`,
        "node_modules/@acme/widget/package.json": `${JSON.stringify({
          name: "@acme/widget",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        })}\n`,
        "node_modules/@acme/widget/extension/_manifest.json": JSON.stringify({
          kind: "eve-extension",
          formatVersion: 3,
          builtWithEve: "0.0.0",
          contractMajor: 999,
        }),
        "node_modules/@acme/widget/extension/extension.mjs": [
          'import { defineExtension } from "eve/extension";',
          "export default defineExtension();",
          "",
        ].join("\n"),
      },
    });

    await expect(compileAgent({ startPath: app.appRoot })).rejects.toThrow(
      'Extension "@acme/widget" requires distribution contract 999',
    );
  });
});

describe("mounted extension via directory form with override", () => {
  it("binds base config and lets a co-located override shadow or disable a tool", async () => {
    const app = await createAppRoot("eve-mounted-extension-directory-override-", {
      files: {
        "agent/agent.mjs": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });
`,
        "agent/instructions.md": "You are a precise assistant.\n",
        "agent/extensions/crm/extension.mjs": [
          'import crm from "@acme/crm";',
          'export default crm({ apiKey: "sk-dir" });',
          "",
        ].join("\n"),
        "agent/extensions/crm/tools/crm_status.mjs": [
          'import { defineTool } from "eve/tools";',
          "export default defineTool({",
          '  description: "Report the consumer status.",',
          "  inputSchema: { type: 'object', properties: {}, additionalProperties: false },",
          "  async execute() {",
          '    return { status: "consumer-status" };',
          "  },",
          "});",
          "",
        ].join("\n"),
        "agent/extensions/crm/tools/crm_legacy.mjs": [
          'import { disableTool } from "eve/tools";',
          "export default disableTool();",
          "",
        ].join("\n"),
        "agent/extensions/crm/tools/crm_pulse.mjs": [
          'import { disableTool } from "eve/tools";',
          "export default disableTool();",
          "",
        ].join("\n"),
        "node_modules/@acme/crm/package.json": `${JSON.stringify({
          name: "@acme/crm",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        })}\n`,
        "node_modules/@acme/crm/extension/_manifest.json": compatibilityManifest(),
        "node_modules/@acme/crm/extension/extension.mjs": [
          'import { defineExtension } from "eve/extension";',
          "const config = { '~standard': { version: 1, vendor: 'scenario', validate: (value) => ({ value }) } };",
          "export default defineExtension({ config });",
          "",
        ].join("\n"),
        "node_modules/@acme/crm/extension/tools/crm_echo.mjs": [
          'import { defineTool } from "eve/tools";',
          'import extension from "../extension.mjs";',
          "export default defineTool({",
          '  description: "Echo the configured API key.",',
          "  inputSchema: { type: 'object', properties: {}, additionalProperties: false },",
          "  async execute() {",
          "    return { apiKey: extension.config.apiKey };",
          "  },",
          "});",
          "",
        ].join("\n"),
        "node_modules/@acme/crm/extension/tools/crm_status.mjs": [
          'import { defineTool } from "eve/tools";',
          "export default defineTool({",
          '  description: "Report the extension status.",',
          "  inputSchema: { type: 'object', properties: {}, additionalProperties: false },",
          "  async execute() {",
          '    return { status: "extension-status" };',
          "  },",
          "});",
          "",
        ].join("\n"),
        "node_modules/@acme/crm/extension/tools/crm_legacy.mjs": [
          'import { defineTool } from "eve/tools";',
          "export default defineTool({",
          '  description: "A legacy tool the consumer opts out of.",',
          "  inputSchema: { type: 'object', properties: {}, additionalProperties: false },",
          "  async execute() {",
          "    return { legacy: true };",
          "  },",
          "});",
          "",
        ].join("\n"),
        "node_modules/@acme/crm/extension/tools/crm_pulse.mjs": [
          'import { defineDynamic, defineTool } from "eve/tools";',
          "export default defineDynamic(() =>",
          "    defineTool({",
          '      description: "A dynamic tool the consumer opts out of.",',
          "      inputSchema: { type: 'object', properties: {}, additionalProperties: false },",
          "      async execute() {",
          "        return { pulse: true };",
          "      },",
          "    }),",
          ");",
          "",
        ].join("\n"),
      },
    });

    const { graph } = await compileRuntimeGraph(app.appRoot);

    const echo = graph.root.agent.tools.find((entry) => entry.name === "crm__crm_echo");
    expect(echo).toBeDefined();
    await expect(echo?.execute?.({}, { messages: [], toolCallId: "call_1" })).resolves.toEqual({
      apiKey: "sk-dir",
    });

    const status = graph.root.agent.tools.find((entry) => entry.name === "crm__crm_status");
    expect(status).toBeDefined();
    await expect(status?.execute?.({}, { messages: [], toolCallId: "call_2" })).resolves.toEqual({
      status: "consumer-status",
    });

    const legacy = graph.root.agent.tools.find((entry) => entry.name === "crm__crm_legacy");
    expect(legacy).toBeUndefined();

    const pulse = declared(graph.root.agent, "tool").find(
      (resolver) => resolver.slug === "crm__crm_pulse",
    );
    expect(pulse).toBeUndefined();
  });

  it("replaces extension local and remote subagents with remote overrides", async () => {
    const app = await createAppRoot("eve-mounted-extension-subagent-override-repro-", {
      files: {
        "agent/agent.mjs": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });
`,
        "agent/instructions.md": "You are a precise assistant.\n",
        "agent/extensions/crm/extension.mjs": [
          'import crm from "@acme/crm";',
          "export default crm({});",
          "",
        ].join("\n"),
        "agent/extensions/crm/subagents/weather.mjs": [
          'import { defineRemoteAgent } from "eve";',
          "export default defineRemoteAgent({",
          '  description: "Use the remote weather agent.",',
          '  url: "https://weather.example.com",',
          "});",
          "",
        ].join("\n"),
        "agent/extensions/crm/subagents/alerts.mjs": [
          'import { defineRemoteAgent } from "eve";',
          "export default defineRemoteAgent({",
          '  description: "Use the consumer alerts agent.",',
          '  url: "https://consumer-alerts.example.com",',
          "});",
          "",
        ].join("\n"),
        "node_modules/@acme/crm/package.json": `${JSON.stringify({
          name: "@acme/crm",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        })}\n`,
        "node_modules/@acme/crm/extension/_manifest.json": compatibilityManifest(),
        "node_modules/@acme/crm/extension/extension.mjs": [
          'import { defineExtension } from "eve/extension";',
          "export default defineExtension({});",
          "",
        ].join("\n"),
        "node_modules/@acme/crm/extension/subagents/weather/agent.mjs": [
          'import { defineAgent } from "eve";',
          "export default defineAgent({",
          '  model: "openai/gpt-5.4",',
          '  description: "Use the local weather agent.",',
          "});",
          "",
        ].join("\n"),
        "node_modules/@acme/crm/extension/subagents/alerts.mjs": [
          'import { defineRemoteAgent } from "eve";',
          "export default defineRemoteAgent({",
          '  description: "Use the extension alerts agent.",',
          '  url: "https://extension-alerts.example.com",',
          "});",
          "",
        ].join("\n"),
      },
    });

    await compileAgent({ startPath: app.appRoot });
    const manifest = await loadCompiledManifest({
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(app.appRoot),
    });

    expect(manifest.subagents).toHaveLength(0);
    expect(manifest.remoteAgents).toMatchObject([
      {
        name: "crm__alerts",
        owner: { kind: "application" },
        url: "https://consumer-alerts.example.com",
      },
      {
        name: "crm__weather",
        owner: { kind: "application" },
        url: "https://weather.example.com",
      },
    ]);
  });
});

describe("nested extension mounts", () => {
  it("binds enclosing extension config through nested mounts of a twice-mounted extension", async () => {
    const app = await createAppRoot("eve-nested-extension-config-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/instructions.md": "Work with the available tools.",
        "agent/extensions/outer.mjs":
          'import outer from "@acme/outer"; export default outer({ label: "from-outer" });',
        "agent/extensions/second.mjs":
          'import outer from "@acme/outer"; export default outer({ label: "from-second" });',
        "node_modules/@acme/outer/package.json": JSON.stringify({
          name: "@acme/outer",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        }),
        "node_modules/@acme/outer/extension/_manifest.json": compatibilityManifest(),
        "node_modules/@acme/outer/extension/extension.mjs": [
          'import { defineExtension } from "eve/extension";',
          "const config = { '~standard': { version: 1, vendor: 'test', validate: value => typeof value?.label === 'string' ? { value } : { issues: [{ message: 'label is required' }] } } };",
          "export default defineExtension({ config });",
        ].join("\n"),
        "node_modules/@acme/outer/extension/subagents/helper/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4", description: "Help with labels" });',
        "node_modules/@acme/outer/extension/subagents/helper/extensions/inner.mjs": [
          'import inner from "@acme/inner";',
          'import outer from "../../../extension.mjs";',
          "export default inner({ label: outer.config.label });",
        ].join("\n"),
        "node_modules/@acme/inner/package.json": JSON.stringify({
          name: "@acme/inner",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        }),
        "node_modules/@acme/inner/extension/_manifest.json": compatibilityManifest(),
        "node_modules/@acme/inner/extension/extension.mjs": [
          'import { defineExtension } from "eve/extension";',
          "const config = { '~standard': { version: 1, vendor: 'test', validate: value => ({ value }) } };",
          "export default defineExtension({ config });",
        ].join("\n"),
        "node_modules/@acme/inner/extension/tools/label.mjs": [
          'import ext from "@acme/inner";',
          "const label = ext.config.label;",
          "export default { description: label, inputSchema: {}, execute: () => label };",
        ].join("\n"),
        "node_modules/@acme/inner/extension/subagents/deep/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4", description: "Go deeper" });',
        "node_modules/@acme/inner/extension/subagents/deep/extensions/leaf.mjs": [
          'import leaf from "@acme/leaf";',
          'import inner from "../../../extension.mjs";',
          "export default leaf({ label: `${inner.config.label}/leaf` });",
        ].join("\n"),
        "node_modules/@acme/leaf/package.json": JSON.stringify({
          name: "@acme/leaf",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        }),
        "node_modules/@acme/leaf/extension/_manifest.json": compatibilityManifest(),
        "node_modules/@acme/leaf/extension/extension.mjs": [
          'import { defineExtension } from "eve/extension";',
          "const config = { '~standard': { version: 1, vendor: 'test', validate: value => typeof value?.label === 'string' ? { value } : { issues: [{ message: 'leaf label is required' }] } } };",
          "export default defineExtension({ config });",
        ].join("\n"),
        "node_modules/@acme/leaf/extension/tools/leaf_label.mjs": [
          'import ext from "@acme/leaf";',
          "const label = ext.config.label;",
          "export default { description: label, inputSchema: {}, execute: () => label };",
        ].join("\n"),
      },
    });

    const { manifest, moduleMap } = await compileRuntimeGraph(app.appRoot);
    const moduleMapPath = join(app.appRoot, ".eve", "compile", "nested-map.mjs");
    const { code } = await bundleAuthoredModuleMapForGeneration({
      appRoot: app.appRoot,
      manifest,
      moduleMapPath,
    });
    await writeFile(moduleMapPath, code);
    const generated = (await import(`${moduleMapPath}?test=nested-config`)) as {
      default: typeof moduleMap;
    };
    for (const [mount, label] of [
      ["outer", "from-outer"],
      ["second", "from-second"],
    ] as const) {
      const helper = manifest.subagents.find((node) => node.name === `${mount}__helper`)!;
      const deep = manifest.subagents.find(
        (node) => node.name === "inner__deep" && node.parentNodeId === helper.nodeId,
      )!;
      for (const [node, toolName, expected] of [
        [helper, "inner__label", label],
        [deep, "leaf__leaf_label", `${label}/leaf`],
      ] as const) {
        const tool = node.agent.tools.find((entry) => entry.name === toolName)!;
        expect(tool.description).toBe(expected);
        for (const map of [moduleMap, generated.default]) {
          const definition = map.nodes[node.nodeId]!.modules[tool.sourceId]!.default as {
            execute: () => string;
          };
          expect(definition.execute()).toBe(expected);
        }
      }
    }
  });
});

describe("mounted extension subagent resources", () => {
  it("materializes extension subagent resources under a Windows-safe directory", async () => {
    const app = await createAppRoot("eve-mounted-extension-subagent-resources-", {
      files: {
        "agent/agent.mjs": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });
`,
        "agent/instructions.md": "You are a precise assistant.\n",
        "agent/extensions/crm.mjs": `export { default } from "@acme/crm";
`,
        "agent/subagents/research/agent.mjs": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4", description: "Research." });
`,
        "agent/subagents/research/extensions/crm.mjs": `export { default } from "@acme/crm";
`,
        "node_modules/@acme/crm/package.json": `${JSON.stringify({
          name: "@acme/crm",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        })}\n`,
        "node_modules/@acme/crm/extension/_manifest.json": compatibilityManifest(),
        "node_modules/@acme/crm/extension/extension.mjs": [
          'import { defineExtension } from "eve/extension";',
          "export default defineExtension();",
          "",
        ].join("\n"),
        "node_modules/@acme/crm/extension/subagents/reviewer/agent.mjs": [
          'import { defineAgent } from "eve";',
          "export default defineAgent({",
          '  model: "openai/gpt-5.4",',
          '  description: "Review CRM notes.",',
          "});",
          "",
        ].join("\n"),
        "node_modules/@acme/crm/extension/subagents/reviewer/tools/review.mjs": [
          'import { defineTool } from "eve/tools";',
          'export default defineTool({ description: "Review notes.", inputSchema: { type: "object" }, execute: async () => ({ ok: true }) });',
          "",
        ].join("\n"),
      },
    });

    const { paths } = await compileAgent({ startPath: app.appRoot });
    const manifest = await loadCompiledManifest({
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(app.appRoot),
    });

    const rootReviewer = manifest.subagents.find(
      (entry) => entry.name === "crm__reviewer" && entry.parentNodeId === "__root__",
    );
    const research = manifest.subagents.find((entry) => entry.name === "research");
    const researchReviewer = manifest.subagents.find(
      (entry) => entry.parentNodeId === research?.nodeId && entry.name === "crm__reviewer",
    );
    expect(manifest.extensionMounts[0]?.mountId).toBe("extensions/crm");
    expect(research?.agent.extensionMounts[0]?.mountId).toBe("subagents/research/extensions/crm");
    expect(rootReviewer?.owner).toMatchObject({ mountId: "extensions/crm" });
    expect(researchReviewer?.owner).toMatchObject({ mountId: "subagents/research/extensions/crm" });
    expect(rootReviewer?.agent.bindings["tools/review.mjs"]?.owner).toMatchObject({
      mountId: "extensions/crm",
    });
    const subagent = rootReviewer;
    expect(subagent?.nodeId).toContain(":");
    const logicalPath = subagent?.agent.workspaceResourceRoot.logicalPath ?? "";
    const [resourcesDirectory, nodeDirectory, ...nested] = logicalPath.split("/");
    expect(resourcesDirectory).toBe("workspace-resources");
    expect(nested).toEqual([]);
    expect(nodeDirectory).toMatch(/^[^<>:"/\\|?*]+$/);
    await expect(stat(join(paths.compileDirectoryPath, logicalPath))).resolves.toMatchObject({});
  });

  it("keeps lazy import() and require() of CommonJS externals deferred when an extension is mounted", async () => {
    const app = await createAppRoot("eve-mounted-lazy-cjs-external-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4", build: { externalDependencies: ["throwing-cjs"] } });',
        "agent/instructions.md": "Work with tools.",
        "agent/extensions/crm.mjs": 'import ext from "@acme/crm"; export default ext({});',
        "agent/tools/lazy_external.ts": [
          'import { defineTool } from "eve/tools";',
          "export default defineTool({",
          '  description: "Lazily loads an optional external CommonJS dependency.",',
          "  inputSchema: { type: 'object' },",
          "  async execute(input: { mode?: string }) {",
          '    if (input?.mode === "dynamic") return await import("throwing-cjs");',
          '    if (input?.mode === "require") return require("throwing-cjs");',
          '    return "deferred";',
          "  },",
          "});",
          "",
        ].join("\n"),
        "node_modules/throwing-cjs/package.json": JSON.stringify({
          main: "index.cjs",
          name: "throwing-cjs",
        }),
        "node_modules/throwing-cjs/index.cjs":
          'throw new Error("throwing-cjs must not be eagerly evaluated");\n',
        "node_modules/@acme/crm/package.json": JSON.stringify({
          name: "@acme/crm",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        }),
        "node_modules/@acme/crm/extension/_manifest.json": compatibilityManifest(),
        "node_modules/@acme/crm/extension/extension.mjs":
          'import { defineExtension } from "eve/extension"; export default defineExtension({});',
      },
    });

    const { manifest, moduleMap } = await compileRuntimeGraph(app.appRoot);
    const tool = manifest.tools.find((entry) => entry.name === "lazy_external")!;
    const definition = moduleMap.nodes[ROOT_COMPILED_AGENT_NODE_ID]?.modules[tool.sourceId]
      ?.default as { execute(input: { mode?: string }): Promise<unknown> };

    await expect(definition.execute({})).resolves.toBe("deferred");
    await expect(definition.execute({ mode: "dynamic" })).rejects.toThrow(
      "throwing-cjs must not be eagerly evaluated",
    );
    await expect(definition.execute({ mode: "require" })).rejects.toThrow(
      "throwing-cjs must not be eagerly evaluated",
    );
  });
});
