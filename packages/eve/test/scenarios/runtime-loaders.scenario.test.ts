import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { compileAgent } from "../../src/compiler/compile-agent.js";
import { loadAgent } from "../../src/embed/load-agent.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  createDiskRuntimeCompiledArtifactsSource,
  type RuntimeCompiledArtifactsSource,
} from "../../src/compiler/resolve/compiled-artifacts-source.js";
import {
  installBundledCompiledArtifacts,
  LoadAgentEntryError,
  loadBundledAgentEntry,
} from "../../src/compiler/resolve/bundled-artifacts.js";
import {
  createRuntimeSession,
  withRuntimeSession,
} from "../../src/execution/session/runtime-session.js";
import type { ResolvedAgent } from "../../src/compiler/types.js";
import {
  BUNDLE_FORMAT_VERSION,
  IncompatibleBundleFormatError,
} from "../../src/shared/bundle-format.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

const createAppRoot = useTemporaryAppRoots();

const APP_ROOT_OPTIONS = { packageName: "runtime-loader-test-agent" } as const;

async function loadResolvedCompiledAgentGraph(input: {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
}) {
  const entry = await loadBundledAgentEntry({
    compiledArtifactsSource: input.compiledArtifactsSource,
  });
  return await entry.buildGraph();
}

async function loadResolvedCompiledAgent(input: {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
}): Promise<ResolvedAgent> {
  return (await loadResolvedCompiledAgentGraph(input)).root.agent;
}

async function writeRuntimeLoaderFixture(agentRoot: string): Promise<void> {
  await mkdir(join(agentRoot, "channels"), {
    recursive: true,
  });
  await mkdir(join(agentRoot, "lib", "weather"), {
    recursive: true,
  });
  await mkdir(join(agentRoot, "schedules"), {
    recursive: true,
  });
  await mkdir(join(agentRoot, "skills"), {
    recursive: true,
  });
  await mkdir(join(agentRoot, "tools"), {
    recursive: true,
  });
  await writeFile(
    join(agentRoot, "channels", "slack.mjs"),
    [
      "export default {",
      '  __kind: "eve:channel",',
      '  adapter: { kind: "channel" },',
      "  routes: [",
      "    {",
      '      method: "POST",',
      '      path: "/slack",',
      '      async handler() { return new Response("ok"); },',
      "    },",
      "  ],",
      "};",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(agentRoot, "agent.mjs"),
    [
      'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
    ].join("\n"),
  );
  await writeFile(
    join(agentRoot, "instructions.mjs"),
    [
      'import { instructionsMarkdown } from "./lib/instructions-copy.mjs";',
      "",
      "export default { content: instructionsMarkdown };\n",
    ].join("\n"),
  );
  await writeFile(
    join(agentRoot, "lib", "instructions-copy.mjs"),
    'export const instructionsMarkdown = "You are a precise runtime loader test agent.";\n',
  );
  await writeFile(
    join(agentRoot, "schedules", "daily-digest.mjs"),
    'export default { cron: "0 8 * * *", content: "Send a weather digest." };\n',
  );
  await writeFile(
    join(agentRoot, "skills", "route-weather.mjs"),
    'export default { description: "Route weather questions.", content: "Route weather questions to the weather tool." };\n',
  );
  await writeFile(
    join(agentRoot, "tools", "get_weather.mjs"),
    [
      'import { createWeatherResponse } from "../lib/weather/response.mjs";',
      "",
      'export default { description: "Get the weather.", async execute(input) { return createWeatherResponse(input); } };\n',
    ].join("\n"),
  );
  await writeFile(
    join(agentRoot, "lib", "weather", "response.mjs"),
    [
      "export function createWeatherResponse(input) {",
      "  return {",
      "    city: input.city,",
      '    source: "lib",',
      "  };",
      "}\n",
    ].join("\n"),
  );
}

async function writeRuntimeLoaderSubagentFixture(agentRoot: string): Promise<void> {
  const researcherRoot = join(agentRoot, "subagents", "researcher");

  await mkdir(join(researcherRoot, "lib"), {
    recursive: true,
  });
  await mkdir(join(researcherRoot, "sandbox"), {
    recursive: true,
  });
  await mkdir(join(researcherRoot, "tools"), {
    recursive: true,
  });
  await writeFile(
    join(agentRoot, "agent.mjs"),
    'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
  );
  await writeFile(
    join(agentRoot, "instructions.md"),
    "You are a precise runtime loader test agent.",
  );
  await writeFile(
    join(researcherRoot, "agent.mjs"),
    [
      'import { defineAgent } from "eve";',
      "export default defineAgent({",
      '  model: "openai/gpt-5.4",',
      '  description: "Research one topic in depth.",',
      "});\n",
    ].join("\n"),
  );
  await writeFile(
    join(researcherRoot, "instructions.md"),
    "Investigate research tasks thoroughly.",
  );
  await writeFile(
    join(researcherRoot, "lib", "search-response.mjs"),
    [
      "export function createSearchResponse(input) {",
      "  return {",
      "    query: input.query,",
      '    source: "subagent-lib",',
      "  };",
      "}\n",
    ].join("\n"),
  );
  await writeFile(
    join(researcherRoot, "tools", "lookup.mjs"),
    [
      'import { createSearchResponse } from "../lib/search-response.mjs";',
      "",
      'export default { description: "Search one topic.", async execute(input) { return createSearchResponse(input); } };\n',
    ].join("\n"),
  );
  await writeFile(
    join(researcherRoot, "sandbox", "sandbox.mjs"),
    [
      'import { DefaultSandbox, defineSandbox } from "eve/sandbox";',
      "export const environment = DefaultSandbox.environment();",
      "export default defineSandbox(() => environment.open());",
      "",
    ].join("\n"),
  );
}

async function writeRuntimeLoaderTsconfigAliasFixture(input: {
  agentRoot: string;
  appRoot: string;
}): Promise<void> {
  await mkdir(join(input.agentRoot, "lib", "weather"), {
    recursive: true,
  });
  await mkdir(join(input.agentRoot, "alias-root", "support"), {
    recursive: true,
  });
  await mkdir(join(input.agentRoot, "tools"), {
    recursive: true,
  });
  await writeFile(
    join(input.appRoot, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "@/lib/*": ["agent/lib/*"],
            "@/*": ["agent/alias-root/*"],
          },
          target: "ES2024",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
        },
        include: ["agent/**/*.ts"],
      },
      null,
      2,
    ),
  );
  await writeFile(
    join(input.agentRoot, "agent.ts"),
    [
      'import { defineAgent } from "eve";',
      'import { runtimeModelId } from "@/lib/model.ts";',
      "",
      "export default defineAgent({ model: runtimeModelId });\n",
    ].join("\n"),
  );
  await writeFile(
    join(input.agentRoot, "instructions.md"),
    "You are a precise runtime loader alias test agent.\n",
  );
  await writeFile(
    join(input.agentRoot, "lib", "model.ts"),
    'export const runtimeModelId = "openai/gpt-5.4-mini";\n',
  );
  await writeFile(
    join(input.agentRoot, "lib", "weather", "response.ts"),
    [
      "export function createWeatherResponse(city: string, route: string) {",
      "  return {",
      "    city,",
      "    route,",
      '    source: "alias-lib",',
      "  };",
      "}\n",
    ].join("\n"),
  );
  await writeFile(
    join(input.agentRoot, "alias-root", "support", "route.ts"),
    'export const aliasRoute = "@/ path alias";\n',
  );
  await writeFile(
    join(input.agentRoot, "tools", "get_weather.ts"),
    [
      'import { createWeatherResponse } from "@/lib/weather/response.ts";',
      'import { aliasRoute } from "@/support/route.ts";',
      "",
      "export default {",
      '  description: "Get weather with tsconfig aliases.",',
      "  async execute(input: { city: string }) {",
      "    return createWeatherResponse(input.city, aliasRoute);",
      "  },",
      "};\n",
    ].join("\n"),
  );
}

describe("runtime compiled artifact loaders", () => {
  it("loads resolved compaction config from compiled authored artifacts", async () => {
    const { agentRoot, appRoot } = await createAppRoot(
      "eve-runtime-loaders-compaction-",
      APP_ROOT_OPTIONS,
    );

    await writeFile(
      join(agentRoot, "agent.mjs"),
      [
        'import { defineAgent } from "eve";',
        "export default defineAgent({",
        '  model: "openai/gpt-5.4",',
        "  compaction: {",
        '    model: "openai/gpt-5.4-mini",',
        "    threshold: 0.75,",
        "  },",
        "});",
        "",
      ].join("\n"),
    );
    await writeFile(
      join(agentRoot, "instructions.md"),
      "You are a precise runtime loader test agent.\n",
    );

    await compileAgent({
      startPath: appRoot,
    });

    const resolved = await loadResolvedCompiledAgent({
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(appRoot),
    });

    expect(resolved.config).toMatchObject({
      compaction: {
        model: {
          contextWindowTokens: expect.any(Number),
          id: "openai/gpt-5.4-mini",
        },
        thresholdPercent: 0.75,
      },
      model: {
        contextWindowTokens: expect.any(Number),
        id: "openai/gpt-5.4",
      },
    });
  });

  it("loads the compiled agent entry from disk-backed compiler artifacts", async () => {
    const { agentRoot, appRoot } = await createAppRoot("eve-runtime-loaders-", APP_ROOT_OPTIONS);
    await writeRuntimeLoaderFixture(agentRoot);

    await compileAgent({ startPath: appRoot });

    const compiledArtifactsSource = createDiskRuntimeCompiledArtifactsSource(appRoot);
    const resolvedAgent = await loadResolvedCompiledAgent({ compiledArtifactsSource });
    const resolvedChannel = resolvedAgent.channels.find((channel) => channel.name === "slack");

    expect(resolvedAgent.config).toMatchObject({
      compaction: {},
      model: {
        contextWindowTokens: expect.any(Number),
        id: "openai/gpt-5.4",
        maxOutputTokens: expect.any(Number),
      },
      modelRouting: { kind: "gateway", target: "openai" },
      name: "runtime-loader-test-agent",
      source: { sourceKind: "module", logicalPath: "agent.mjs", sourceId: "agent.mjs" },
    });
    expect(resolvedAgent.instructions).toEqual([
      {
        content: "You are a precise runtime loader test agent.",
        name: "instructions",
        logicalPath: "instructions.mjs",
        owner: { kind: "application" },
        role: "system",
        sourceId: "instructions.mjs",
        sourceKind: "module",
      },
    ]);
    if (resolvedChannel === undefined) throw new Error("Expected one resolved channel.");
    expect(resolvedChannel.name).toBe("slack");
    expect(resolvedChannel.method).toBe("POST");
    expect(resolvedChannel.urlPath).toBe("/slack");
    expect(typeof resolvedChannel.fetch).toBe("function");
    expect(resolvedAgent.schedules).toEqual([
      expect.objectContaining({
        cron: "0 8 * * *",
        hasRun: false,
        name: "daily-digest",
        logicalPath: "schedules/daily-digest.mjs",
        markdown: "Send a weather digest.",
        sourceId: "schedules/daily-digest.mjs",
        sourceKind: "module",
      }),
    ]);
    expect(resolvedAgent.skills).toEqual([
      expect.objectContaining({
        description: "Route weather questions.",
        logicalPath: "skills/route-weather.mjs",
        content: "Route weather questions to the weather tool.",
        name: "route-weather",
        sourceId: "skills/route-weather.mjs",
        sourceKind: "module",
      }),
    ]);
    await expect(
      resolvedAgent.tools
        .find((tool) => tool.name === "get_weather")
        ?.execute?.({ city: "Brooklyn" }, { messages: [], toolCallId: "call_1" }),
    ).resolves.toEqual({ city: "Brooklyn", source: "lib" });
    expect(resolvedAgent.workspaceSpec).toEqual({ rootEntries: [] });
  });

  it("loads bundled compiled artifacts when no app root is available", async () => {
    const { agentRoot, appRoot } = await createAppRoot(
      "eve-runtime-loaders-bundled-",
      APP_ROOT_OPTIONS,
    );
    await writeRuntimeLoaderFixture(agentRoot);
    await compileAgent({ startPath: appRoot });

    const agentEntry = await loadBundledAgentEntry({
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(appRoot),
    });

    await withRuntimeSession(createRuntimeSession("runtime-loaders-bundled-test"), async () => {
      installBundledCompiledArtifacts({ agentEntry });
      const resolvedAgent = await loadResolvedCompiledAgent({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      expect(resolvedAgent.instructions[0]?.content).toBe(
        "You are a precise runtime loader test agent.",
      );
      expect(resolvedAgent.tools.find((t) => t.name === "get_weather")?.description).toBe(
        "Get the weather.",
      );
    });
  });

  it("loads local subagent tools and sandboxes without indexing lib modules", async () => {
    const { agentRoot, appRoot } = await createAppRoot(
      "eve-runtime-loaders-subagent-lib-",
      APP_ROOT_OPTIONS,
    );

    await writeRuntimeLoaderSubagentFixture(agentRoot);
    await compileAgent({ startPath: appRoot });

    const graph = await loadResolvedCompiledAgentGraph({
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(appRoot),
    });
    const researcherNode = graph.nodesByNodeId.get("subagents/researcher");
    expect(researcherNode?.agent.instructions).toEqual([
      {
        content: "Investigate research tasks thoroughly.",
        name: "instructions",
        owner: { kind: "application" },
        logicalPath: "instructions.md",
        role: "system",
        sourceId: "instructions.md",
        sourceKind: "markdown",
      },
    ]);
    expect(researcherNode?.agent.sandbox).toMatchObject({
      logicalPath: "sandbox/sandbox.mjs",
      sourceId: "sandbox/sandbox.mjs",
    });
    await expect(
      researcherNode?.agent.tools
        .find((tool) => tool.name === "lookup")
        ?.execute?.({ query: "climate" }, { messages: [], toolCallId: "call_1" }),
    ).resolves.toEqual({ query: "climate", source: "subagent-lib" });
  });

  it("loads tool imports from tsconfig aliases for @/ and @/lib/*", async () => {
    const { agentRoot, appRoot } = await createAppRoot(
      "eve-runtime-loaders-tsconfig-",
      APP_ROOT_OPTIONS,
    );

    await writeRuntimeLoaderTsconfigAliasFixture({ agentRoot, appRoot });
    const compiled = await compileAgent({ startPath: appRoot });
    const getWeatherTool = compiled.graph.root.agent.tools.find(
      (tool) => tool.name === "get_weather",
    );
    if (getWeatherTool === undefined) throw new Error("Expected the get_weather tool.");

    await expect(
      getWeatherTool.execute?.({ city: "Brooklyn" }, { messages: [], toolCallId: "call_1" }),
    ).resolves.toEqual({ city: "Brooklyn", route: "@/ path alias", source: "alias-lib" });
  });

  it("reloads disk-backed tool modules after authored source changes", async () => {
    const { agentRoot, appRoot } = await createAppRoot(
      "eve-runtime-loaders-reload-",
      APP_ROOT_OPTIONS,
    );
    const weatherResponsePath = join(agentRoot, "lib", "weather", "response.mjs");

    await writeRuntimeLoaderFixture(agentRoot);
    const firstAgent = await loadAgent(agentRoot, { appRoot, cacheBust: "1" });
    const firstTool =
      (firstAgent.config?.tools?.get_weather as
        | { readonly execute?: (input: unknown, ctx: unknown) => Promise<unknown> }
        | undefined) ??
      firstAgent.compiled?.resolvedAgent.tools.find((t) => t.name === "get_weather");
    await expect(
      firstTool?.execute?.({ city: "Brooklyn" }, { messages: [], toolCallId: "call_1" }),
    ).resolves.toEqual({ city: "Brooklyn", source: "lib" });

    const weatherResponseSource = await readFile(weatherResponsePath, "utf8");
    await writeFile(
      weatherResponsePath,
      weatherResponseSource.replace('    source: "lib",', '    source: "updated-lib",'),
    );

    const secondAgent = await loadAgent(agentRoot, {
      appRoot,
      cacheBust: "2",
      previous: firstAgent,
    });
    const secondTool =
      (secondAgent.config?.tools?.get_weather as
        | { readonly execute?: (input: unknown, ctx: unknown) => Promise<unknown> }
        | undefined) ??
      secondAgent.compiled?.resolvedAgent.tools.find((t) => t.name === "get_weather");
    await expect(
      secondTool?.execute?.({ city: "Brooklyn" }, { messages: [], toolCallId: "call_1" }),
    ).resolves.toEqual({ city: "Brooklyn", source: "updated-lib" });
  });

  it("rejects compiled agent entry modules written without a bundle format", async () => {
    const { appRoot } = await createAppRoot("eve-runtime-loader-bad-entry-", APP_ROOT_OPTIONS);
    const entryPath = join(appRoot, ".eve", "compile", "agent-entry.mjs");

    await mkdir(join(appRoot, ".eve", "compile"), { recursive: true });
    await writeFile(entryPath, "export default { notAnEntry: true };\n");

    await expect(
      loadBundledAgentEntry({
        compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(appRoot),
      }),
    ).rejects.toBeInstanceOf(IncompatibleBundleFormatError);
  });

  it("rejects versioned compiled agent entry modules that build an invalid entry", async () => {
    const { appRoot } = await createAppRoot("eve-runtime-loader-bad-entry-", APP_ROOT_OPTIONS);
    const entryPath = join(appRoot, ".eve", "compile", "agent-entry.mjs");

    await mkdir(join(appRoot, ".eve", "compile"), { recursive: true });
    await writeFile(
      entryPath,
      `export const bundleFormatVersion = ${BUNDLE_FORMAT_VERSION};\nexport const agentEntryData = {};\nexport const createAgentEntry = () => ({ notAnEntry: true });\n`,
    );

    await expect(
      loadBundledAgentEntry({
        compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(appRoot),
      }),
    ).rejects.toBeInstanceOf(LoadAgentEntryError);
  });
});
