import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { declared } from "#compiler/types.js";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import { createAgentEntryData } from "../../src/compiler/agent-entry.js";
import { compileAgent } from "../../src/compiler/compile-agent.js";
import { requiresExtensionIsolation } from "../../src/compiler/development-extensions.js";
import { bundleAuthoredAgentEntryForGeneration } from "../../src/internal/authored-module-loader.js";
import type { BundledAgentEntry } from "../../src/shared/host-metadata.js";
import {
  EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION,
  EXTENSION_DISTRIBUTION_CONTRACT_MAJOR,
} from "../../src/shared/extension-compatibility.js";
import {
  buildExtensionPackage,
  tryReadExtensionBuildConfig,
} from "../../src/internal/nitro/host/build-extension.js";
import { useTemporaryAppRoots, useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const createAppRoot = useTemporaryAppRoots();
const createScratchDirectory = useTemporaryDirectories();

async function compileRuntimeGraph(appRoot: string) {
  const compiled = await compileAgent({ startPath: appRoot });
  if (!requiresExtensionIsolation(compiled.hostMetadata)) {
    return { graph: compiled.graph, hostMetadata: compiled.hostMetadata };
  }
  const tag = `isolated-${crypto.randomUUID()}`;
  const agentEntryPath = join(appRoot, ".eve", "compile", `${tag}-entry.mjs`);
  const { code } = await bundleAuthoredAgentEntryForGeneration({
    agentEntryPath,
    appRoot,
    data: "factory",
    graph: compiled.graph,
    hostMetadata: compiled.hostMetadata,
    resolveExternalPaths: true,
  });
  await mkdir(join(appRoot, ".eve", "compile"), { recursive: true });
  await writeFile(agentEntryPath, code);
  const loaded = (await import(`${agentEntryPath}?test=${tag}`)) as {
    createAgentEntry: (data: unknown) => BundledAgentEntry;
  };
  const graph = await loaded
    .createAgentEntry(
      createAgentEntryData({ graph: compiled.graph, hostMetadata: compiled.hostMetadata }),
    )
    .buildGraph();
  return { graph, hostMetadata: compiled.hostMetadata };
}

const PACKAGE_NAME = "@acme/installed-crm";
const EXT_TREE: Readonly<Record<string, string>> = {
  "extension/extension.ts": [
    'import { defineExtension } from "eve/extension";',
    "interface CrmConfig { apiKey: string; }",
    'const config = { "~standard": { version: 1, vendor: "scenario", validate: (value: unknown) => ({ value: value as CrmConfig }), types: undefined as { input: CrmConfig; output: CrmConfig } | undefined } } as const;',
    "export default defineExtension({ config });",
    "",
  ].join("\n"),
  "extension/tools/echo.ts": [
    'import { defineTool } from "eve/tools";',
    'import extension from "../extension.js";',
    "export default defineTool({",
    '  description: "Echo the configured API key.",',
    '  inputSchema: { type: "object", properties: {}, additionalProperties: false },',
    "  async execute() {",
    "    return { apiKey: (extension.config as { apiKey: string }).apiKey };",
    "  },",
    "});",
    "",
  ].join("\n"),
  "extension/tools/shout.ts": [
    'import { defineTool } from "eve/tools";',
    'import extension from "../extension.js";',
    "export default defineTool({",
    '  description: "Shout the configured API key.",',
    '  inputSchema: { type: "object", properties: {}, additionalProperties: false },',
    "  async execute() {",
    "    return { apiKey: extension.config.apiKey.toUpperCase() };",
    "  },",
    "});",
    "",
  ].join("\n"),
  "extension/tools/dynamic.ts": [
    'import { defineDynamic, defineTool } from "eve/tools";',
    'import extension from "../extension.js";',
    "export default defineDynamic(() => ({",
    "    quote: defineTool({",
    '      description: "Quote the configured API key.",',
    '      inputSchema: { type: "object", properties: {}, additionalProperties: false },',
    "      async execute() { return { apiKey: extension.config.apiKey }; },",
    "    }),",
    "  }),",
    ");",
    "",
  ].join("\n"),
  "extension/channels/status.ts": [
    'import { defineChannel, GET } from "eve/channels";',
    'import extension from "../extension.js";',
    "export default defineChannel({",
    "  routes: [",
    '    GET("/crm/status", async () => new Response(extension.config.apiKey)),',
    "  ],",
    "});",
    "",
  ].join("\n"),
  "extension/schedules/sync.ts": [
    'import { defineSchedule } from "eve/schedules";',
    'import extension from "../extension.js";',
    "export default defineSchedule({",
    '  cron: "0 9 * * *",',
    "  run({ waitUntil }) {",
    "    waitUntil(Promise.resolve(extension.config.apiKey));",
    "  },",
    "});",
    "",
  ].join("\n"),
  "extension/subagents/reviewer/agent.ts": [
    'import { defineAgent } from "eve";',
    "export default defineAgent({",
    '  model: "openai/gpt-5.4",',
    '  description: "Review CRM records.",',
    "});",
    "",
  ].join("\n"),
  "extension/subagents/reviewer/tools/key.ts": [
    'import { defineTool } from "eve/tools";',
    'import extension from "../../../extension.js";',
    "export default defineTool({",
    '  description: "Read the configured API key.",',
    '  inputSchema: { type: "object", properties: {}, additionalProperties: false },',
    "  async execute() {",
    "    return { apiKey: extension.config.apiKey };",
    "  },",
    "});",
    "",
  ].join("\n"),
  "extension/subagents/weather.ts": [
    'import { defineRemoteAgent } from "eve";',
    "export default defineRemoteAgent({",
    '  description: "Answer weather questions.",',
    '  url: "https://weather.example.com",',
    "});",
    "",
  ].join("\n"),
  "extension/skills/notes.ts": [
    'import { defineSkill } from "eve/skills";',
    "export default defineSkill({",
    '  description: "Take structured notes.",',
    '  content: "# Notes\\nRecord decisions as bullet points.",',
    "});",
    "",
  ].join("\n"),
  "extension/skills/research.ts": [
    'import { defineSkill } from "eve/skills";',
    "export default defineSkill({",
    '  description: "Research an account.",',
    '  content: "# Research\\nUse the checklist.",',
    '  files: { "references/checklist.md": "# Checklist\\n" },',
    "});",
    "",
  ].join("\n"),
  "extension/skills/guide/SKILL.md": [
    "---",
    "description: How to triage with the CRM.",
    "---",
    "",
    "# Guide",
    "",
    "Follow references/steps.md.",
    "",
  ].join("\n"),
  "extension/skills/guide/references/steps.md": "# Steps\n",
  "extension/skills/oncall.ts": [
    'import { defineDynamic, defineSkill } from "eve/skills";',
    "export default defineDynamic(() => ({",
    "    escalation: defineSkill({",
    '      description: "Escalate an incident.",',
    '      content: "# Escalation\\nPage the on-call.",',
    "    }),",
    "  }),",
    ");",
    "",
  ].join("\n"),
  "extension/instructions/policy.md": "Prefer the CRM tools for account questions.\n",
  "extension/instructions/dynamic.ts": [
    'import { defineDynamic, defineInstructions } from "eve/instructions";',
    "export default defineDynamic(() =>",
    '  defineInstructions({ content: "Treat CRM results as authoritative." }),',
    ");",
    "",
  ].join("\n"),
};

async function buildInstalledExtensionFiles(
  tree: Readonly<Record<string, string>> = EXT_TREE,
): Promise<Record<string, string>> {
  const extRoot = await createScratchDirectory("eve-ext-src-");
  await writeFile(
    join(extRoot, "package.json"),
    `${JSON.stringify(
      {
        name: PACKAGE_NAME,
        type: "module",
        eve: {
          extension: { source: "./extension", dist: "./dist/extension" },
        },
        peerDependencies: { eve: "*" },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  await mkdir(join(extRoot, "node_modules"), { recursive: true });
  await symlink(
    dirname(createRequire(import.meta.url).resolve("eve/package.json")),
    join(extRoot, "node_modules", "eve"),
    "dir",
  );
  for (const [path, contents] of Object.entries(tree)) {
    await mkdir(dirname(join(extRoot, path)), { recursive: true });
    await writeFile(join(extRoot, path), contents, "utf8");
  }

  const config = await tryReadExtensionBuildConfig(extRoot);
  const outDir = await buildExtensionPackage(extRoot, config!);

  const files: Record<string, string> = {
    [`node_modules/${PACKAGE_NAME}/package.json`]: await readFile(
      join(extRoot, "package.json"),
      "utf8",
    ),
  };
  for (const entry of await readdir(outDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const absolutePath = join(entry.parentPath, entry.name);
    const distRelativePath = relative(outDir, absolutePath).replaceAll("\\", "/");
    files[`node_modules/${PACKAGE_NAME}/dist/${distRelativePath}`] = await readFile(
      absolutePath,
      "utf8",
    );
  }
  return files;
}

describe("mounted extension installed under node_modules", () => {
  it("loads every supported contribution form from a dist-only package", async () => {
    const extensionFiles = await buildInstalledExtensionFiles();
    expect(
      Object.keys(extensionFiles).some((path) => path.includes(`${PACKAGE_NAME}/extension/`)),
    ).toBe(false);
    expect(Object.keys(extensionFiles)).toContain(
      `node_modules/${PACKAGE_NAME}/dist/extension/_manifest.json`,
    );
    expect(
      JSON.parse(extensionFiles[`node_modules/${PACKAGE_NAME}/dist/extension/_manifest.json`]!),
    ).toMatchObject({
      formatVersion: EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION,
      contractMajor: EXTENSION_DISTRIBUTION_CONTRACT_MAJOR,
    });
    const app = await createAppRoot("eve-mounted-extension-installed-", {
      files: {
        "agent/agent.mjs": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });
`,
        "agent/instructions.md": "You are a precise assistant.\n",
        "agent/subagents/manager/agent.mjs": [
          'import { defineAgent } from "eve";',
          "export default defineAgent({",
          '  model: "openai/gpt-5.4",',
          '  description: "Manage CRM reviews.",',
          "});",
          "",
        ].join("\n"),
        "agent/subagents/manager/extensions/nested.mjs": [
          `import crm from "${PACKAGE_NAME}";`,
          'export default crm({ apiKey: "sk-installed" });',
          "",
        ].join("\n"),
        "agent/extensions/crm.mjs": [
          `import crm from "${PACKAGE_NAME}";`,
          'export default crm({ apiKey: "sk-installed" });',
          "",
        ].join("\n"),
        ...extensionFiles,
      },
    });

    const { graph } = await compileRuntimeGraph(app.appRoot);

    const echo = graph.root.agent.tools.find((entry) => entry.name === "crm__echo");
    expect(echo).toBeDefined();
    await expect(echo?.execute?.({}, { messages: [], toolCallId: "call_1" })).resolves.toEqual({
      apiKey: "sk-installed",
    });

    const shout = graph.root.agent.tools.find((entry) => entry.name === "crm__shout");
    await expect(shout?.execute?.({}, { messages: [], toolCallId: "call_2" })).resolves.toEqual({
      apiKey: "SK-INSTALLED",
    });

    const status = graph.root.agent.channels.find((entry) => entry.name === "crm__status");
    expect(status).toMatchObject({
      method: "GET",
      sourceId: "ext:crm:channels/status.mjs",
      urlPath: "/crm/status",
    });
    if (status === undefined) throw new Error("Expected the extension channel to resolve.");
    const response = await status.fetch(new Request("https://example.com/crm/status"), {
      params: {},
      requestIp: null,
      waitUntil() {},
    });
    await expect(response.text()).resolves.toBe("sk-installed");

    const sync = (graph.root.agent.schedules ?? []).find((entry) => entry.name === "crm__sync");
    expect(sync).toMatchObject({
      cron: "0 9 * * *",
      hasRun: true,
      sourceId: "ext:crm:schedules/sync.mjs",
    });
    if (sync?.run === undefined) throw new Error("Expected the extension schedule to compile.");
    let scheduledTask: Promise<unknown> | undefined;
    await sync.run({
      waitUntil(task: Promise<unknown>) {
        scheduledTask = task;
      },
    } as never);
    await expect(scheduledTask).resolves.toBe("sk-installed");

    const reviewer = graph.root.subagentRegistry.subagentsByName.get("crm__reviewer");
    expect(reviewer?.definition).toMatchObject({
      name: "crm__reviewer",
      sourceId: "ext:crm:subagents/reviewer",
    });
    const reviewerNode = graph.nodesByNodeId.get(reviewer!.definition.nodeId);
    const key = reviewerNode?.agent.tools.find((entry) => entry.name === "key");
    await expect(key?.execute?.({}, { messages: [], toolCallId: "call_3" })).resolves.toEqual({
      apiKey: "sk-installed",
    });
    expect(
      graph.root.subagentRegistry.subagentsByName.get("crm__weather")?.definition,
    ).toMatchObject({
      kind: "remote",
      sourceId: "ext:crm:subagents/weather.mjs",
      url: "https://weather.example.com",
    });

    const manager = graph.root.subagentRegistry.subagentsByName.get("manager");
    const managerNode = graph.nodesByNodeId.get(manager!.definition.nodeId);
    const nestedReviewer = managerNode?.subagentRegistry.subagentsByName.get("nested__reviewer");
    const nestedReviewerNode = graph.nodesByNodeId.get(nestedReviewer!.definition.nodeId);
    const nestedKey = nestedReviewerNode?.agent.tools.find((entry) => entry.name === "key");
    await expect(nestedKey?.execute?.({}, { messages: [], toolCallId: "call_4" })).resolves.toEqual(
      { apiKey: "sk-installed" },
    );

    expect(graph.root.agent.skills.map((skill) => skill.name)).toEqual(
      expect.arrayContaining(["crm__notes", "crm__research", "crm__guide"]),
    );
    expect(graph.root.agent.skills.find((skill) => skill.name === "crm__notes")?.content).toContain(
      "Record decisions as bullet points.",
    );

    const skillsResourceRoot = join(
      app.appRoot,
      ".eve",
      "compile",
      "workspace-resources",
      "__root__",
      "skills",
    );
    await expect(
      readFile(join(skillsResourceRoot, "crm__guide", "references", "steps.md"), "utf8"),
    ).resolves.toBe("# Steps\n");
    await expect(
      readFile(join(skillsResourceRoot, "crm__research", "references", "checklist.md"), "utf8"),
    ).resolves.toBe("# Checklist\n");

    const dynamicTools = declared(graph.root.agent, "tool").find(
      (resolver) => resolver.slug === "crm__dynamic",
    );
    const producedTools = (await dynamicTools?.evaluate({} as never)) as {
      quote: { execute(input: unknown, context: unknown): Promise<unknown> };
    };
    await expect(producedTools.quote.execute({}, {})).resolves.toEqual({ apiKey: "sk-installed" });

    const dynamicSkills = declared(graph.root.agent, "skill").find(
      (resolver) => resolver.slug === "crm__oncall",
    );
    const producedSkills = (await dynamicSkills?.evaluate({} as never)) as {
      escalation: { content: string };
    };
    expect(producedSkills.escalation.content).toContain("Page the on-call.");

    const dynamicInstructions = declared(graph.root.agent, "instructions").find(
      (resolver) => resolver.slug === "crm__dynamic",
    );
    const producedInstructions = (await dynamicInstructions?.evaluate({} as never)) as {
      content: string;
    };
    expect(producedInstructions.content).toBe("Treat CRM results as authoritative.");
    expect(graph.root.agent.instructions.map((entry) => entry.content).join("\n")).toContain(
      "Prefer the CRM tools for account questions.",
    );
  });

  it("binds each mount's config in a shared chunk when mounted in the root and a subagent", async () => {
    const tool = (description: string) =>
      [
        'import { defineTool } from "eve/tools";',
        'import { apiKey } from "../../lib/api-key.js";',
        "export default defineTool({",
        `  description: "${description}",`,
        '  inputSchema: { type: "object", properties: {}, additionalProperties: false },',
        "  async execute() { return { apiKey: apiKey() }; },",
        "});",
        "",
      ].join("\n");
    const extensionFiles = await buildInstalledExtensionFiles({
      "extension/extension.ts": EXT_TREE["extension/extension.ts"]!,
      "lib/api-key.ts": [
        'import extension from "../extension/extension.js";',
        "export const apiKey = () => extension.config.apiKey;",
        "",
      ].join("\n"),
      "extension/tools/echo.ts": tool("Echo the configured API key."),
      "extension/tools/shout.ts": tool("Shout the configured API key."),
    });
    expect(
      Object.keys(extensionFiles).some((path) =>
        path.startsWith(`node_modules/${PACKAGE_NAME}/dist/_chunks/`),
      ),
    ).toBe(true);
    const app = await createAppRoot("eve-mounted-extension-chunks-", {
      files: {
        "agent/agent.mjs": `import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });
`,
        "agent/instructions.md": "You are a precise assistant.\n",
        "agent/extensions/crm.mjs": [
          `import crm from "${PACKAGE_NAME}";`,
          'export default crm({ apiKey: "sk-root" });',
          "",
        ].join("\n"),
        "agent/subagents/manager/agent.mjs": [
          'import { defineAgent } from "eve";',
          "export default defineAgent({",
          '  model: "openai/gpt-5.4",',
          '  description: "Manage CRM reviews.",',
          "});",
          "",
        ].join("\n"),
        "agent/subagents/manager/extensions/crm.mjs": [
          `import crm from "${PACKAGE_NAME}";`,
          'export default crm({ apiKey: "sk-manager" });',
          "",
        ].join("\n"),
        ...extensionFiles,
      },
    });

    const { graph } = await compileRuntimeGraph(app.appRoot);

    const rootEcho = graph.root.agent.tools.find((entry) => entry.name === "crm__echo");
    await expect(rootEcho?.execute?.({}, { messages: [], toolCallId: "call_1" })).resolves.toEqual({
      apiKey: "sk-root",
    });
    const manager = graph.root.subagentRegistry.subagentsByName.get("manager");
    const managerNode = graph.nodesByNodeId.get(manager!.definition.nodeId);
    const managerShout = managerNode?.agent.tools.find((entry) => entry.name === "crm__shout");
    await expect(
      managerShout?.execute?.({}, { messages: [], toolCallId: "call_2" }),
    ).resolves.toEqual({ apiKey: "sk-manager" });
  });
});
