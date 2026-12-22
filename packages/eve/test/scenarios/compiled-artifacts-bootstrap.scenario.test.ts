import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { compileAgent } from "../../src/compiler/compile-agent.js";
import { writeCompiledArtifactsFiles } from "../../src/internal/nitro/host/compiled-artifacts.js";
import { resolvePackageSourceFilePath } from "../../src/internal/application/package.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

const createAppRoot = useTemporaryAppRoots();

const traceContext = (audience: "public" | "private" | "unknown") => ({
  agentName: "weather",
  audience,
  channel: { kind: "http" as const },
  environment: "production" as const,
  principalType: "anonymous",
});

describe("writeCompiledArtifactsFiles", () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__eveChannelFactoryCalls;
    delete (globalThis as Record<string, unknown>).__eveMountCalls;
    delete (globalThis as Record<string, unknown>).__eveToolLoaded;
    delete (globalThis as Record<string, unknown>).__eveInstrumentationLoaded;
    delete (globalThis as Record<string, unknown>).__eveProviderSetups;
    (globalThis as { __eve_globals__?: Map<string, unknown> }).__eve_globals__?.delete(
      "eve.harness-instrumentation-providers",
    );
  });

  it("writes instrumentation into a dedicated Nitro plugin instead of inlining it", async () => {
    const { agentRoot, appRoot } = await createAppRoot("eve-compiled-artifacts-instrumentation-", {
      packageName: "compiled-artifacts-instrumentation-test-agent",
    });
    const outDir = join(appRoot, ".workflow-build");

    await writeFile(
      join(agentRoot, "agent.ts"),
      'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
    );
    await writeFile(join(agentRoot, "instructions.md"), "You are a precise assistant.\n");
    await mkdir(join(agentRoot, "instrumentation"), { recursive: true });
    await writeFile(
      join(agentRoot, "instrumentation", "audit.ts"),
      [
        'import { defineInstrumentation } from "eve/instrumentation";',
        '(globalThis as Record<string, unknown>).__eveInstrumentationLoaded = "yes";',
        "export default defineInstrumentation({});",
        "",
      ].join("\n"),
    );

    const compileResult = await compileAgent({
      startPath: appRoot,
    });
    const generatedArtifacts = await writeCompiledArtifactsFiles({
      compileResult,
      defaultWorkflowWorld: "local",
      outDir,
    });
    const bootstrapSource = await readFile(generatedArtifacts.bootstrapPath, "utf8");
    const instrumentationPluginPath = generatedArtifacts.instrumentationPluginPath;

    if (instrumentationPluginPath === undefined) {
      throw new Error("Expected instrumentation plugin path to be generated.");
    }

    expect(generatedArtifacts.instrumentationPluginPath).toBeDefined();
    expect(bootstrapSource).not.toContain("__eveInstrumentationLoaded");

    const instrumentationPluginSource = await readFile(instrumentationPluginPath, "utf8");

    expect(instrumentationPluginSource).toContain(
      join(outDir, "compiled-artifacts-instrumentation-audit.mjs").replaceAll("\\", "/"),
    );
    expect(instrumentationPluginSource).not.toContain(
      join(agentRoot, "instrumentation", "audit.ts").replaceAll("\\", "/"),
    );
    expect(instrumentationPluginSource).toContain("registerInstrumentationProvider");

    const instrumentationPluginModule = (await import(
      pathToFileURL(instrumentationPluginPath).href
    )) as {
      default: () => void;
    };

    expect((globalThis as Record<string, unknown>).__eveInstrumentationLoaded).toBe("yes");
    expect(instrumentationPluginModule.default()).toBeUndefined();
  });

  it("registers one provider per file", async () => {
    const { agentRoot, appRoot } = await createAppRoot("eve-compiled-artifacts-providers-", {
      packageName: "compiled-artifacts-providers-test-agent",
    });
    const outDir = join(appRoot, ".workflow-build");
    const definePath = resolvePackageSourceFilePath(
      "src/public/instrumentation/index.ts",
    ).replaceAll("\\", "/");

    await writeFile(
      join(agentRoot, "agent.ts"),
      [
        "import { defineAgent } from 'eve';\nexport default defineAgent({",
        '  model: "openai/gpt-5.4",',
        "});",
        "",
      ].join("\n"),
    );
    await writeFile(join(agentRoot, "instructions.md"), "You are a precise assistant.\n");
    await mkdir(join(agentRoot, "instrumentation"), { recursive: true });
    for (const slot of ["local", "otel"]) {
      await writeFile(
        join(agentRoot, "instrumentation", `${slot}.ts`),
        [
          `import { defineInstrumentation } from ${JSON.stringify(definePath)};`,
          "",
          "const container = globalThis as Record<string, unknown>;",
          "",
          "export default defineInstrumentation({",
          "  tracePolicy: ({ audience }) => ({",
          "    emit: true,",
          '    recordInputs: audience === "public",',
          "    recordOutputs: false,",
          "  }),",
          "  setup(context) {",
          "    container.__eveProviderSetups ??= [];",
          `    (container.__eveProviderSetups as string[]).push(\`${slot}:\${context.agentName}\`);`,
          "  },",
          "});",
          "",
        ].join("\n"),
      );
    }

    const compileResult = await compileAgent({ startPath: appRoot });
    const generatedArtifacts = await writeCompiledArtifactsFiles({
      compileResult,
      defaultWorkflowWorld: "local",
      outDir,
    });
    const instrumentationPluginPath = generatedArtifacts.instrumentationPluginPath;

    if (instrumentationPluginPath === undefined) {
      throw new Error("Expected instrumentation plugin path to be generated.");
    }

    expect(generatedArtifacts.instrumentationSourcePaths).toEqual([
      join(outDir, "compiled-artifacts-instrumentation-local.mjs"),
      join(outDir, "compiled-artifacts-instrumentation-otel.mjs"),
    ]);

    const instrumentationPluginSource = await readFile(instrumentationPluginPath, "utf8");

    expect(instrumentationPluginSource).toContain('slot: "local"');
    expect(instrumentationPluginSource).toContain('slot: "otel"');
    expect(instrumentationPluginSource).toContain("seedInstrumentationProviders();");
    expect(instrumentationPluginSource).toContain("shutdownInstrumentationProviders");
    expect(instrumentationPluginSource).toContain("hooks?.hook('close'");
    expect(instrumentationPluginSource).not.toContain("registerInstrumentationConfig");

    const instrumentationPlugin = (await import(pathToFileURL(instrumentationPluginPath).href)) as {
      default: (nitroApp: {
        hooks: { hook(name: "close", handler: () => Promise<void>): void };
      }) => void;
    };
    const closeHandlers: Array<() => Promise<void>> = [];
    instrumentationPlugin.default({
      hooks: {
        hook: (_name, handler) => closeHandlers.push(handler),
      },
    });

    const { getInstrumentationProviders } = await import("../../src/instrumentation/providers.js");

    expect((globalThis as Record<string, unknown>).__eveProviderSetups).toEqual([
      "local:compiled-artifacts-providers-test-agent",
      "otel:compiled-artifacts-providers-test-agent",
    ]);
    const providers = getInstrumentationProviders();
    expect(providers.map((entry) => entry.slot)).toEqual(["local", "otel"]);
    expect(providers[0]?.provider.tracePolicy?.(traceContext("public"))).toEqual({
      emit: true,
      recordInputs: true,
      recordOutputs: false,
    });
    expect(closeHandlers).toHaveLength(1);
    await closeHandlers[0]?.();
  });

  it("generates the provider plugin for built-in destinations without authored files", async () => {
    const { agentRoot, appRoot } = await createAppRoot(
      "eve-compiled-artifacts-default-providers-",
      {
        packageName: "compiled-artifacts-default-providers-test-agent",
      },
    );
    const outDir = join(appRoot, ".workflow-build");
    await writeFile(
      join(agentRoot, "agent.ts"),
      [
        "import { defineAgent } from 'eve';\nexport default defineAgent({",
        '  model: "openai/gpt-5.4",',
        "});",
        "",
      ].join("\n"),
    );
    await writeFile(join(agentRoot, "instructions.md"), "You are a precise assistant.\n");

    const compileResult = await compileAgent({ startPath: appRoot });
    const generatedArtifacts = await writeCompiledArtifactsFiles({
      compileResult,
      defaultWorkflowWorld: "local",
      outDir,
    });
    const instrumentationPluginPath = generatedArtifacts.instrumentationPluginPath;
    if (instrumentationPluginPath === undefined) {
      throw new Error("Expected instrumentation plugin path to be generated.");
    }

    expect(generatedArtifacts.instrumentationSourcePaths).toEqual([]);
    expect(await readFile(instrumentationPluginPath, "utf8")).toContain(
      "seedInstrumentationProviders();",
    );
  });

  it("surfaces instrumentation import failures when the Nitro plugin module loads", async () => {
    const { agentRoot, appRoot } = await createAppRoot(
      "eve-compiled-artifacts-instrumentation-error-",
      { packageName: "compiled-artifacts-instrumentation-error-test-agent" },
    );
    const outDir = join(appRoot, ".workflow-build");

    await writeFile(
      join(agentRoot, "agent.ts"),
      'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
    );
    await writeFile(join(agentRoot, "instructions.md"), "You are a precise assistant.\n");
    await mkdir(join(agentRoot, "instrumentation"), { recursive: true });
    await writeFile(
      join(agentRoot, "instrumentation", "broken.ts"),
      'throw new Error("instrumentation boom");\n',
    );

    const compileResult = await compileAgent({
      startPath: appRoot,
    });
    const generatedArtifacts = await writeCompiledArtifactsFiles({
      compileResult,
      defaultWorkflowWorld: "local",
      outDir,
    });
    const instrumentationPluginPath = generatedArtifacts.instrumentationPluginPath;

    if (instrumentationPluginPath === undefined) {
      throw new Error("Expected instrumentation plugin path to be generated.");
    }

    await expect(
      import(`${pathToFileURL(instrumentationPluginPath).href}?case=throws-on-import`),
    ).rejects.toThrow("instrumentation boom");
  });

  it("stages packaged skill files for bundled artifacts after the authored agent tree is removed", async () => {
    const { agentRoot, appRoot } = await createAppRoot(
      "eve-compiled-artifacts-workspace-bootstrap-",
      { packageName: "compiled-artifacts-workspace-bootstrap-test-agent" },
    );
    const outDir = join(appRoot, ".workflow-build");

    await mkdir(join(agentRoot, "skills", "research", "references"), {
      recursive: true,
    });
    await writeFile(
      join(agentRoot, "agent.ts"),
      'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
    );
    await writeFile(join(agentRoot, "instructions.md"), "You are a precise assistant.\n");
    await writeFile(
      join(agentRoot, "skills", "research", "SKILL.md"),
      [
        "---",
        "description: Research requests.",
        "---",
        "",
        "Use the attached playbook before answering.",
        "",
      ].join("\n"),
    );
    await writeFile(
      join(agentRoot, "skills", "research", "references", "playbook.md"),
      "Always confirm the source of truth.\n",
    );

    const compileResult = await compileAgent({
      startPath: appRoot,
    });
    const generatedArtifacts = await writeCompiledArtifactsFiles({
      compileResult,
      defaultWorkflowWorld: "local",
      outDir,
    });

    const generatedSources = await Promise.all(
      (await readdir(dirname(generatedArtifacts.bootstrapPath))).map((name) =>
        readFile(join(dirname(generatedArtifacts.bootstrapPath), name), "utf8"),
      ),
    );

    expect(compileResult.graph.root.agent.skills).toContainEqual(
      expect.objectContaining({ name: "research", sourceKind: "skill-package" }),
    );
    for (const source of generatedSources) {
      expect(source).not.toContain("workspaceResources");
      expect(source).not.toContain("contentBase64");
      expect(source).not.toContain("Always confirm the source of truth.");
    }
    await expect(
      readFile(
        join(
          compileResult.paths.compileDirectoryPath,
          "workspace-resources",
          "__root__",
          "skills",
          "research",
          "references",
          "playbook.md",
        ),
        "utf8",
      ),
    ).resolves.toBe("Always confirm the source of truth.\n");
  });

  it("shares root channel module bindings between channels and agent entries without duplicating factories or loading tools on ingress", async () => {
    const { agentRoot, appRoot } = await createAppRoot("eve-compiled-artifacts-shared-channels-", {
      packageName: "compiled-artifacts-shared-channels-test-agent",
    });
    const outDir = join(appRoot, ".workflow-build");
    const channelApiPath = resolvePackageSourceFilePath("src/public/channels/index.ts").replaceAll(
      "\\",
      "/",
    );
    const toolApiPath = resolvePackageSourceFilePath("src/public/tools/index.ts").replaceAll(
      "\\",
      "/",
    );

    await writeFile(
      join(agentRoot, "agent.ts"),
      'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
    );
    await writeFile(join(agentRoot, "instructions.md"), "Help Alice.\n");
    await mkdir(join(agentRoot, "channels"), { recursive: true });
    await writeFile(
      join(agentRoot, "channels", "hook.ts"),
      [
        `import { defineChannel, GET } from ${JSON.stringify(channelApiPath)};`,
        "const g = globalThis as Record<string, unknown>;",
        "export default () => {",
        "  g.__eveChannelFactoryCalls = ((g.__eveChannelFactoryCalls as number | undefined) ?? 0) + 1;",
        '  return defineChannel({ routes: [GET("/hook", async () => new Response("ok"))] });',
        "};",
        "",
      ].join("\n"),
    );
    await mkdir(join(agentRoot, "tools"), { recursive: true });
    await writeFile(
      join(agentRoot, "tools", "check.ts"),
      [
        `import { defineTool } from ${JSON.stringify(toolApiPath)};`,
        "(globalThis as Record<string, unknown>).__eveToolLoaded = true;",
        'export default defineTool({ description: "Check", inputSchema: { type: "object" }, execute: async () => "ok" });',
        "",
      ].join("\n"),
    );

    const compileResult = await compileAgent({ startPath: appRoot });
    await writeCompiledArtifactsFiles({
      compileResult,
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
      createAgentEntry: (data: unknown) => {
        buildGraph: () => Promise<{ root: { channels: readonly { readonly name: string }[] } }>;
      };
    };
    const graph = await agentEntry.createAgentEntry(agentEntryData).buildGraph();

    expect(graph.root.channels.some((channel) => channel.name === "hook")).toBe(true);
    expect((globalThis as Record<string, unknown>).__eveChannelFactoryCalls).toBe(1);
    expect((globalThis as Record<string, unknown>).__eveToolLoaded).toBe(true);
  });

  it("binds mounted extension config when a root channel imports an extension subpath before the agent entry loads", async () => {
    const channelApiPath = resolvePackageSourceFilePath("src/public/channels/index.ts").replaceAll(
      "\\",
      "/",
    );
    const toolApiPath = resolvePackageSourceFilePath("src/public/tools/index.ts").replaceAll(
      "\\",
      "/",
    );
    const extensionApiPath = resolvePackageSourceFilePath(
      "src/public/extension/index.ts",
    ).replaceAll("\\", "/");
    const { appRoot } = await createAppRoot("eve-compiled-artifacts-channel-extension-config-", {
      packageName: "compiled-artifacts-channel-extension-config-test-agent",
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "Help Alice.\n",
        "agent/extensions/review.ts": [
          'import review from "@acme/review";',
          "const g = globalThis as Record<string, unknown>;",
          "g.__eveMountCalls = ((g.__eveMountCalls as number | undefined) ?? 0) + 1;",
          'export default review({ team: "vercel/eve" });',
          "",
        ].join("\n"),
        "agent/channels/github.ts": [
          `import { defineChannel, GET } from ${JSON.stringify(channelApiPath)};`,
          'import { readTeam } from "@acme/review/handlers";',
          'export default defineChannel({ routes: [GET("/github", async () => new Response(readTeam()))] });',
          "",
        ].join("\n"),
        "agent/tools/check.ts": [
          `import { defineTool } from ${JSON.stringify(toolApiPath)};`,
          "(globalThis as Record<string, unknown>).__eveToolLoaded = true;",
          'export default defineTool({ description: "Check", inputSchema: { type: "object" }, execute: async () => "ok" });',
          "",
        ].join("\n"),
        "node_modules/@acme/review/package.json": JSON.stringify({
          name: "@acme/review",
          type: "module",
          eve: { extension: { source: "source", dist: "extension" } },
          exports: {
            ".": "./index.mjs",
            "./handlers": "./extension/handlers.mjs",
          },
        }),
        "node_modules/@acme/review/index.mjs":
          'export { default } from "./extension/extension.mjs";\n',
        "node_modules/@acme/review/extension/_manifest.json": JSON.stringify({
          kind: "eve-extension",
          formatVersion: 3,
          builtWithEve: "0.0.0",
          contractMajor: 0,
        }),
        "node_modules/@acme/review/extension/extension.mjs": [
          `import { defineExtension } from ${JSON.stringify(extensionApiPath)};`,
          "const config = {",
          '  "~standard": {',
          "    version: 1,",
          '    vendor: "test",',
          "    validate(value) {",
          '      if (typeof value?.team === "string" && value.team.length > 0) return { value };',
          '      return { issues: [{ path: ["team"], message: "expected string, received undefined" }] };',
          "    },",
          "  },",
          "};",
          "export default defineExtension({ config });",
          "",
        ].join("\n"),
        "node_modules/@acme/review/extension/handlers.mjs": [
          'import extension from "./extension.mjs";',
          "export function readTeam() {",
          "  return extension.config.team;",
          "}",
          "",
        ].join("\n"),
      },
    });
    const outDir = join(appRoot, ".workflow-build");

    const compileResult = await compileAgent({ startPath: appRoot });
    await writeCompiledArtifactsFiles({
      compileResult,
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
      createAgentEntry: (data: unknown) => {
        buildGraph: () => Promise<{ root: { channels: readonly { readonly name: string }[] } }>;
      };
    };
    const graph = await agentEntry.createAgentEntry(agentEntryData).buildGraph();

    expect(graph.root.channels.some((channel) => channel.name === "github")).toBe(true);
    expect((globalThis as Record<string, unknown>).__eveMountCalls).toBe(1);
    expect((globalThis as Record<string, unknown>).__eveToolLoaded).toBe(true);
  });
});
