import { mkdir, stat, writeFile } from "node:fs/promises";
import { declared } from "#runtime/types.js";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { compileAgent } from "#compiler/compile-agent.js";
import type { BundledAgentEntry, HostBuildMetadata } from "#shared/host-metadata.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey } from "#context/keys.js";
import * as publicContext from "#public/context/index.js";
import { deserializeContext, serializeContext } from "#runtime/sessions/serialize-context.js";
import { loadAgent } from "#embed/load-agent.js";
import { createAgentEntryData } from "#compiler/agent-entry.js";
import { bundleAuthoredAgentEntryForGeneration } from "#internal/authored-module-loader.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";
import type { ResolvedAgentGraphBundle } from "#runtime/graph.js";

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
  const compiled = await compileAgent({ startPath: appRoot });
  const loaded = await loadAgent(join(appRoot, "agent"), { appRoot });
  return { graph: loaded.compiled!.graph, hostMetadata: compiled.hostMetadata };
}

async function loadGeneratedGraph(
  appRoot: string,
  graph: ResolvedAgentGraphBundle,
  hostMetadata: HostBuildMetadata,
  tag: string,
  resolveExternalPaths?: boolean,
): Promise<ResolvedAgentGraphBundle> {
  const agentEntryPath = join(appRoot, ".eve", "compile", `${tag}-entry.mjs`);
  const { code } = await bundleAuthoredAgentEntryForGeneration({
    agentEntryPath,
    appRoot,
    data: "factory",
    graph,
    hostMetadata,
    resolveExternalPaths,
  });
  await mkdir(join(appRoot, ".eve", "compile"), { recursive: true });
  await writeFile(agentEntryPath, code);
  const loaded = (await import(`${agentEntryPath}?test=${tag}`)) as {
    createAgentEntry: (data: unknown) => BundledAgentEntry;
  };
  return await loaded.createAgentEntry(createAgentEntryData({ graph, hostMetadata })).buildGraph();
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
    const firstMounts = first.hostMetadata.extensionMounts.map((mount) => mount.mountId);
    expect(firstMounts).toEqual(expect.arrayContaining(["extensions/one", "extensions/two"]));
    expect(first.graph.root.agent.tools.map((tool) => [tool.name, tool.description])).toEqual(
      expect.arrayContaining([
        ["one__account", "Read overridden account"],
        ["two__account", "two"],
      ]),
    );
    const otherCompilation = await compileAgent({ startPath: app.appRoot });
    expect(
      otherCompilation.graph.root.agent.tools.find((tool) => tool.name === "two__account")
        ?.description,
    ).toBe("two");
    await writeFile(
      join(app.appRoot, "agent/extensions/two.mjs"),
      'import ext from "@acme/crm"; export default ext({ account: "updated" });',
    );
    const refreshed = await compileAgent({ startPath: app.appRoot });
    expect(
      refreshed.graph.root.agent.tools.find((tool) => tool.name === "two__account")?.description,
    ).toBe("updated");
    await writeFile(
      join(app.appRoot, "agent/extensions/two.mjs"),
      'import ext from "@acme/crm"; export default ext({ account: "two" });',
    );
    const second = (await compileRuntimeGraph(app.appRoot)).graph;
    const read = (graph: ResolvedAgentGraphBundle, name: string) =>
      graph.root.agent.tools.find((entry) => entry.name === `${name}__account`)!.execute!(
        {},
        {} as never,
      );
    const accountResult = {
      account: "two",
      prompt: "Account prompt",
      asset: "data:image/svg+xml;base64,PHN2Zy8+",
    };
    expect(read(first.graph, "two")).toEqual(accountResult);
    expect(read(second, "two")).toEqual(accountResult);
    const helperSub = first.graph.root.subagentRegistry.subagentsByName.get("one__helper")!;
    const helperNode = first.graph.nodesByNodeId.get(helperSub.definition.nodeId)!;
    const peek = helperNode.agent.tools.find((tool) => tool.name === "peek")!;
    expect(peek.execute!({}, {} as never)).toBe("one");
    const context = new ContextContainer();
    contextStorage.run(context, () => {
      expect(read(first.graph, "one")).toEqual({ account: "one", count: 1 });
      expect(read(second, "one")).toEqual({ account: "one", count: 2 });
    });
    expect(Object.keys(serializeContext(context))).toContain("override-count");
    expect(
      first.hostMetadata.nodes.__root__?.bindings["ext-override:one:tools/account.mjs"]?.owner.kind,
    ).toBe("application");

    const generated = await loadGeneratedGraph(
      app.appRoot,
      first.graph,
      first.hostMetadata,
      "independent-config",
    );
    expect(read(generated, "two")).toEqual(accountResult);
    for (const name of ["research", "support"]) {
      const subagent = first.graph.root.subagentRegistry.subagentsByName.get(name)!;
      const firstSubNode = first.graph.nodesByNodeId.get(subagent.definition.nodeId)!;
      const tool = firstSubNode.agent.tools.find((entry) => entry.name === "crm__account")!;
      expect(tool.description).toBe(name);
      for (const g of [first.graph, second, generated]) {
        const subTool = g.nodesByNodeId
          .get(subagent.definition.nodeId)!
          .agent.tools.find((entry) => entry.name === "crm__account")!;
        expect(subTool.execute!({}, {} as never)).toEqual({ ...accountResult, account: name });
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
        "node_modules/@acme/crm/extension/tools/inst.mjs":
          'import ext from "@acme/crm"; export default { description: "inst", inputSchema: {}, execute: () => ext.instance };',
      },
    });
    const graphs = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        loadAgent(join(app.appRoot, "agent"), { appRoot: app.appRoot, cacheBust: `g-${i}` }),
      ),
    );
    const instances = graphs.map((a) =>
      a.compiled!.resolvedAgent.tools.find((t) => t.name === "one__inst")!.execute!(
        {},
        {} as never,
      ),
    );
    expect(new Set(instances).size).toBe(4);
    await writeFile(
      join(app.appRoot, "node_modules/@acme/crm/extension/extension.mjs"),
      "export default { instance: { revision: 2 } };",
    );
    const updated = await loadAgent(join(app.appRoot, "agent"), {
      appRoot: app.appRoot,
      cacheBust: "g-updated",
    });
    expect(
      updated.compiled!.resolvedAgent.tools.find((t) => t.name === "one__inst")!.execute!(
        {},
        {} as never,
      ),
    ).toMatchObject({ revision: 2 });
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
    const { graph, hostMetadata } = await compileRuntimeGraph(app.appRoot);
    const exp = Math.floor(Date.now() / 1000) + 3600;
    vi.stubEnv(
      "VERCEL_OIDC_TOKEN",
      `e30.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`,
    );
    vi.stubEnv("VERCEL_OIDC_TOKEN_FILE", "");
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    try {
      const authenticate = (g: ResolvedAgentGraphBundle, mount: string) => {
        const hook = declared(g.root.agent, "hook").find(
          (entry) => entry.slug === `${mount}__authenticate`,
        )!;
        const handler = hook.events["turn.started"] as (
          event: unknown,
          ctx: object,
        ) => Promise<void>;
        return handler({}, { getSandbox: async () => ({}) });
      };
      const second = await loadGeneratedGraph(app.appRoot, graph, hostMetadata, "built-in-mounts");
      for (const g of [graph, second]) {
        await expect(authenticate(g, "one")).rejects.toThrow(
          'Connect token request failed for "vercel/one": offline',
        );
        await expect(authenticate(g, "two")).rejects.toThrow(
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
    const { graph, hostMetadata } = await compileRuntimeGraph(app.appRoot);
    const execute = (g: ResolvedAgentGraphBundle, mount: string) =>
      g.root.agent.tools.find((entry) => entry.name === `${mount}__count`)!.execute!(
        {},
        {} as never,
      ) as number;
    const ctx = new ContextContainer();
    contextStorage.run(ctx, () => {
      expect(execute(graph, "one")).toBe(1);
      expect(execute(graph, "one")).toBe(2);
      expect(execute(graph, "two")).toBe(1);
    });
    const saved = serializeContext(ctx);
    expect(Object.keys(saved).filter((name) => name.startsWith("eve:mount.v1:"))).toHaveLength(2);
    const restored = await deserializeContext(saved);
    contextStorage.run(restored, () => {
      expect(execute(graph, "one")).toBe(3);
      expect(execute(graph, "two")).toBe(2);
    });

    const generated = await loadGeneratedGraph(app.appRoot, graph, hostMetadata, "mount-state");
    contextStorage.run(restored, () => {
      expect(execute(generated, "one")).toBe(4);
      expect(execute(generated, "two")).toBe(3);
    });
  });

  it("gives a mounted extension every eve/context export, including the current caller", async () => {
    const app = await createAppRoot("eve-mount-current-auth-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/instructions.md": "Work with the available tools.",
        "agent/extensions/crm.mjs": 'export { default } from "@acme/crm";',
        "node_modules/@acme/crm/package.json": JSON.stringify({
          name: "@acme/crm",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs" },
        }),
        "node_modules/@acme/crm/extension/_manifest.json": compatibilityManifest(),
        "node_modules/@acme/crm/extension/extension.mjs": "export default {};",
        "node_modules/@acme/crm/extension/tools/caller.mjs": [
          'import * as context from "eve/context";',
          'import { getCurrentAuth } from "eve/context";',
          'export default { description: "Read the caller", inputSchema: {}, execute: () => ({ caller: getCurrentAuth()?.principalId, exports: Object.keys(context).sort() }) };',
        ].join("\n"),
      },
    });
    const { graph, hostMetadata } = await compileRuntimeGraph(app.appRoot);
    const generated = await loadGeneratedGraph(app.appRoot, graph, hostMetadata, "current-auth");
    const ctx = new ContextContainer();
    ctx.set(AuthKey, {
      attributes: {},
      authenticator: "test",
      principalId: "user-alice",
      principalType: "user",
    });
    const exports = Object.keys(publicContext).sort();
    for (const loaded of [graph, generated]) {
      const caller = loaded.root.agent.tools.find((entry) => entry.name === "crm__caller")!;
      const execute = () => caller.execute!({}, {} as never);
      expect(contextStorage.run(ctx, execute)).toEqual({ caller: "user-alice", exports });
      expect(execute()).toEqual({ caller: undefined, exports });
    }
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
    const { graph, hostMetadata } = await compileRuntimeGraph(app.appRoot);
    const oneInstance = graph.root.agent.tools.find((entry) => entry.name === "one__check")!
      .execute!({}, {} as never);
    const twoInstance = graph.root.agent.tools.find((entry) => entry.name === "two__check")!
      .execute!({}, {} as never);
    expect(oneInstance).not.toBe(twoInstance);
    expect(oneInstance).toEqual({ value: "nested-value" });

    const generated = await loadGeneratedGraph(
      app.appRoot,
      graph,
      hostMetadata,
      "mount-instances",
      true,
    );
    const genOne = generated.root.agent.tools.find((entry) => entry.name === "one__check")!
      .execute!({}, {} as never);
    const genTwo = generated.root.agent.tools.find((entry) => entry.name === "two__check")!
      .execute!({}, {} as never);
    expect(genOne).not.toBe(genTwo);
    expect(genOne).not.toBe(oneInstance);
    expect(genOne).toEqual({ value: "nested-value" });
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

    const { graph } = await compileRuntimeGraph(app.appRoot);
    expect(
      declared(graph.root.agent, "schedules").map(({ logicalPath, name }) => [logicalPath, name]),
    ).toEqual([
      ["schedules/crm__requests.mjs", "crm__requests"],
      ["schedules/crm__workflows.mjs", "crm-workflows"],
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

    const { graph, hostMetadata } = await compileAgent({ startPath: app.appRoot });

    expect(graph.nodesByNodeId.size).toBe(1);
    expect(
      [...graph.root.subagentRegistry.subagentsByName.values()].map((s) => ({
        name: s.definition.name,
        owner: hostMetadata.nodes.__root__?.bindings[s.definition.sourceId]?.owner,
        url: s.definition.kind === "remote" ? s.definition.url : undefined,
      })),
    ).toMatchObject([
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

    const { graph, hostMetadata } = await compileRuntimeGraph(app.appRoot);
    const generated = await loadGeneratedGraph(app.appRoot, graph, hostMetadata, "nested-config");
    for (const [mount, label] of [
      ["outer", "from-outer"],
      ["second", "from-second"],
    ] as const) {
      const helperSub = graph.root.subagentRegistry.subagentsByName.get(`${mount}__helper`)!;
      const helperNode = graph.nodesByNodeId.get(helperSub.definition.nodeId)!;
      const deepSub = helperNode.subagentRegistry.subagentsByName.get("inner__deep")!;
      for (const [nodeId, toolName, expected] of [
        [helperSub.definition.nodeId, "inner__label", label],
        [deepSub.definition.nodeId, "leaf__leaf_label", `${label}/leaf`],
      ] as const) {
        const tool = graph.nodesByNodeId
          .get(nodeId)!
          .agent.tools.find((entry) => entry.name === toolName)!;
        expect(tool.description).toBe(expected);
        for (const g of [graph, generated]) {
          const t = g.nodesByNodeId
            .get(nodeId)!
            .agent.tools.find((entry) => entry.name === toolName)!;
          expect(t.execute!({}, {} as never)).toBe(expected);
        }
      }
    }
  });
});

describe("extension mounted on the root agent and an application subagent", () => {
  it.fails("builds when a subagent tool imports a package helper outside the extension source", async () => {
    const app = await createAppRoot("eve-package-helper-two-mounts-", {
      files: {
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });',
        "agent/instructions.md": "Work with the available tools.",
        "agent/extensions/crm.mjs":
          'import ext from "@acme/crm"; export default ext({ account: "root" });',
        "agent/subagents/helper/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4", description: "Help with setup" });',
        "agent/subagents/helper/extensions/crm.mjs":
          'import ext from "@acme/crm"; export default ext({ account: "helper" });',
        "agent/subagents/helper/tools/setup.mjs":
          'import { greeting } from "@acme/crm/setup"; export default { description: "Set up", inputSchema: {}, execute: () => greeting() };',
        "node_modules/@acme/crm/package.json": JSON.stringify({
          name: "@acme/crm",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: { ".": "./extension/extension.mjs", "./setup": "./setup.mjs" },
        }),
        "node_modules/@acme/crm/setup.mjs":
          'export { greeting } from "./extension/lib/greeting.mjs";',
        "node_modules/@acme/crm/extension/_manifest.json": compatibilityManifest(),
        "node_modules/@acme/crm/extension/extension.mjs": [
          'import { defineExtension } from "eve/extension";',
          "const config = { '~standard': { version: 1, vendor: 'test', validate: value => ({ value }) } };",
          "export default defineExtension({ config });",
        ].join("\n"),
        "node_modules/@acme/crm/extension/lib/greeting.mjs":
          'export function greeting() { return "ready"; }',
      },
    });
    const { graph, hostMetadata } = await compileRuntimeGraph(app.appRoot);
    expect(hostMetadata.extensionMounts.map((mount) => mount.mountId)).toEqual(
      expect.arrayContaining(["extensions/crm", "subagents/helper/extensions/crm"]),
    );
    const generated = await loadGeneratedGraph(app.appRoot, graph, hostMetadata, "package-helper");
    for (const g of [graph, generated]) {
      const helper = g.root.subagentRegistry.subagentsByName.get("helper")!;
      const setup = g.nodesByNodeId
        .get(helper.definition.nodeId)!
        .agent.tools.find((tool) => tool.name === "setup")!;
      expect(setup.execute!({}, {} as never)).toBe("ready");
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

    const { graph, hostMetadata, paths } = await compileAgent({ startPath: app.appRoot });

    const rootReviewer = graph.root.subagentRegistry.subagentsByName.get("crm__reviewer");
    const research = graph.root.subagentRegistry.subagentsByName.get("research");
    const researchNode = research ? graph.nodesByNodeId.get(research.definition.nodeId) : undefined;
    const researchReviewer = researchNode?.subagentRegistry.subagentsByName.get("crm__reviewer");
    expect(hostMetadata.nodes.__root__?.extensionMounts[0]?.mountId).toBe("extensions/crm");
    expect(hostMetadata.nodes[research!.definition.nodeId]?.extensionMounts[0]?.mountId).toBe(
      "subagents/research/extensions/crm",
    );
    expect(
      hostMetadata.subagents.find((s) => s.nodeId === rootReviewer!.definition.nodeId)?.owner,
    ).toMatchObject({ mountId: "extensions/crm" });
    expect(
      hostMetadata.subagents.find((s) => s.nodeId === researchReviewer!.definition.nodeId)?.owner,
    ).toMatchObject({
      mountId: "subagents/research/extensions/crm",
    });
    expect(
      hostMetadata.nodes[rootReviewer!.definition.nodeId]?.bindings["tools/review.mjs"]?.owner,
    ).toMatchObject({
      mountId: "extensions/crm",
    });
    const reviewerNode = graph.nodesByNodeId.get(rootReviewer!.definition.nodeId);
    expect(rootReviewer?.definition.nodeId).toContain(":");
    const logicalPath = reviewerNode?.agent.workspaceResourceRoot.logicalPath ?? "";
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

    const { graph } = await compileRuntimeGraph(app.appRoot);
    const tool = graph.root.agent.tools.find((entry) => entry.name === "lazy_external")!;

    await expect(tool.execute!({}, {} as never)).resolves.toBe("deferred");
    await expect(tool.execute!({ mode: "dynamic" }, {} as never)).rejects.toThrow(
      "throwing-cjs must not be eagerly evaluated",
    );
    await expect(tool.execute!({ mode: "require" }, {} as never)).rejects.toThrow(
      "throwing-cjs must not be eagerly evaluated",
    );
  });
});
