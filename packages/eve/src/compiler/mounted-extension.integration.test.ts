// @linux-only: mounted extension discovery, static AgentConfig emission, and loadAgent parity
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { buildStaticManifest } from "#compiler/build-manifest.js";
import { createStaticAgentEntrySource } from "#compiler/static-agent-entry.js";
import { loadAgent } from "#embed/load-agent.js";
import {
  createDiskRuntimeCompiledArtifactsSource,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";
import { createRuntimeSession, withRuntimeSession } from "#execution/session/runtime-session.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

const createAppRoot = useTemporaryAppRoots();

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
});
