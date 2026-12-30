// @linux-only: filesystem discovery + static AgentConfig build & load parity fuzzer
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildStaticManifest } from "#compiler/build-manifest.js";
import { loadAgentConfigFromDirectory } from "#compiler/build-manifest.js";
import {
  createDiskRuntimeCompiledArtifactsSource,
  loadStaticAgentEntry,
} from "#execution/session/runtime-artifacts-source.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import {
  canonicalSubagentNodeId,
  flattenAgentConfigExtensions,
} from "#hosts/runtime/lower-agent-config.js";
import { sessionAgentFromConfig } from "#hosts/runtime/lower-agent-config.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

const createAppRoot = useTemporaryAppRoots();

afterEach(() => {
  vi.restoreAllMocks();
});

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mockModelCatalogFetch(): void {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      models: [
        {
          providers: [
            {
              contextWindowTokens: 400_000,
              maxOutputTokens: 32_000,
              provider: "openai",
              providerModelId: "gpt-5.4",
            },
          ],
          slug: "openai/gpt-5.4",
        },
      ],
      providerAliases: {},
    }),
  );
}

interface NormalizedConfigShape {
  readonly channels: readonly string[];
  readonly defaultTools: boolean | undefined;
  readonly hasSandbox: boolean;
  readonly hooks: readonly string[];
  readonly instructionCount: number;
  readonly schedules: readonly string[];
  readonly skills: readonly string[];
  readonly subagents: Readonly<Record<string, NormalizedSubagentShape>>;
  readonly tools: readonly string[];
}

type NormalizedSubagentShape =
  | { readonly kind: "dynamic" }
  | { readonly kind: "remote"; readonly lazyUrl: boolean }
  | { readonly kind: "local"; readonly config: NormalizedConfigShape };

function normalizeAgentConfig(raw: RuntimeAgentDefinition): NormalizedConfigShape {
  const flat = flattenAgentConfigExtensions(raw);
  const instructionList =
    flat.instructions === undefined
      ? []
      : Array.isArray(flat.instructions)
        ? flat.instructions
        : typeof flat.instructions === "object" &&
            flat.instructions !== null &&
            !("content" in flat.instructions) &&
            !isDynamicSentinel(flat.instructions)
          ? Object.values(flat.instructions)
          : [flat.instructions];
  const hooksList =
    flat.hooks === undefined
      ? []
      : Array.isArray(flat.hooks)
        ? flat.hooks.map((_: unknown, i: number) => String(i))
        : Object.keys(flat.hooks).sort();
  const subagents: Record<string, NormalizedSubagentShape> = {};
  for (const key of Object.keys(flat.subagents ?? {}).sort()) {
    const entry = flat.subagents![key]!;
    if (isDynamicSentinel(entry)) {
      subagents[key] = { kind: "dynamic" };
    } else if (isRemoteAgentDefinition(entry)) {
      subagents[key] = { kind: "remote", lazyUrl: typeof entry.url === "function" };
    } else {
      subagents[key] = { kind: "local", config: normalizeAgentConfig(entry) };
    }
  }
  return {
    channels: Object.keys(flat.channels ?? {}).sort(),
    defaultTools: flat.defaultTools,
    hasSandbox: flat.sandbox !== undefined,
    hooks: hooksList,
    instructionCount: instructionList.length,
    schedules: Object.keys(flat.schedules ?? {}).sort(),
    skills:
      flat.skills === undefined
        ? []
        : Array.isArray(flat.skills)
          ? flat.skills.map((_: unknown, i: number) => String(i))
          : Object.keys(flat.skills).sort(),
    subagents,
    tools: Object.keys(flat.tools ?? {}).sort(),
  };
}

function generateFixtureTree(seed: number): Record<string, string> {
  const next = mulberry32(seed);
  const pick = (prob = 0.5) => next() < prob;
  const defaultToolsRoll = next();
  const defaultToolsField =
    defaultToolsRoll < 0.33
      ? ""
      : defaultToolsRoll < 0.66
        ? "defaultTools: true,\n  "
        : "defaultTools: false,\n  ";

  const files: Record<string, string> = {
    "agent/agent.ts": [
      'import { defineAgent } from "eve";',
      `export default defineAgent({ ${defaultToolsField}description: "Seed ${seed}", model: "openai/gpt-5.4" });`,
    ].join("\n"),
    "agent/instructions.md": `Root instructions for seed ${seed}.\n`,
  };

  if (pick(0.7)) {
    files["agent/instructions/alpha.ts"] = [
      'import { defineInstructions } from "eve/instructions";',
      `export default defineInstructions({ content: "Alpha ${seed}." });`,
    ].join("\n");
  }
  if (pick(0.6)) {
    files["agent/instructions/beta.ts"] = [
      'import { defineDynamic, defineInstructions } from "eve/instructions";',
      `export default defineDynamic(() => defineInstructions({ content: "Beta ${seed}." }));`,
    ].join("\n");
  }
  if (pick(0.8)) {
    files["agent/tools/ping.ts"] = [
      'import { defineTool } from "eve/tools";',
      'export default defineTool({ description: "Ping", execute: async () => ({ ok: true }) });',
    ].join("\n");
  }
  if (pick(0.6)) {
    files["agent/tools/dyn.ts"] = [
      'import { defineDynamic, defineTool } from "eve/tools";',
      'export default defineDynamic(() => defineTool({ description: "Dyn", execute: async () => ({ dyn: true }) }));',
    ].join("\n");
  }
  if (pick(0.5)) {
    files["agent/tools/wf.ts"] = [
      'import { defineWorkflowTool } from "eve/tools";',
      'export default defineWorkflowTool({ description: "Workflow tool", execute: async () => ({ wf: true }) });',
    ].join("\n");
  }
  if (pick(0.7)) {
    files["agent/skills/guide.md"] = "---\ndescription: Static guide.\n---\nFollow the guide.\n";
  }
  if (pick(0.6)) {
    files["agent/skills/pkg/SKILL.md"] =
      "---\ndescription: Skill package.\n---\nRead references.\n";
    files["agent/skills/pkg/references/note.md"] = "# Note\n";
  }
  if (pick(0.7)) {
    files["agent/hooks/audit.ts"] = 'export default { events: { async "turn.settled"() {} } };\n';
  }
  if (pick(0.7)) {
    files["agent/schedules/daily.md"] = "---\ncron: '0 3 * * *'\n---\nRun daily check.\n";
  }
  if (pick(0.7)) {
    files["agent/channels/webhook.ts"] = [
      'import { defineChannel, POST } from "eve/channels";',
      'export default defineChannel({ routes: [POST("/hook", async () => new Response("ok"))] });',
    ].join("\n");
  }
  if (pick(0.5)) {
    files["agent/sandbox.ts"] = [
      'import { defineSandbox } from "eve/sandbox";',
      'import { DefaultSandbox } from "eve/sandbox";',
      "export const environment = DefaultSandbox.environment();",
      "export default defineSandbox(() => environment.open());",
    ].join("\n");
  }
  if (pick(0.8)) {
    files["agent/subagents/minimal/agent.ts"] = [
      'import { defineAgent } from "eve";',
      'export default defineAgent({ description: "Minimal directory subagent", model: "openai/gpt-5.4" });',
    ].join("\n");
  }
  if (pick(0.7)) {
    files["agent/subagents/outer/agent.ts"] = [
      'import { defineAgent } from "eve";',
      'export default defineAgent({ description: "Outer subagent", model: "openai/gpt-5.4" });',
    ].join("\n");
    files["agent/subagents/outer/instructions.md"] = "Outer instructions.\n";
    files["agent/subagents/outer/subagents/inner/agent.ts"] = [
      'import { defineAgent } from "eve";',
      'export default defineAgent({ description: "Inner subagent", model: "openai/gpt-5.4" });',
    ].join("\n");
  }
  if (pick(0.8)) {
    files["agent/subagents/remote_fn.ts"] = [
      'import { defineRemoteAgent } from "eve";',
      'export default defineRemoteAgent({ description: "Lazy remote", url: async () => "https://remote.example" });',
    ].join("\n");
  }
  if (pick(0.8)) {
    files["node_modules/@acme/crm/package.json"] = JSON.stringify({
      eve: { extension: { dist: "./extension" } },
      exports: { ".": "./index.mjs" },
      name: "@acme/crm",
      type: "module",
      version: "1.0.0",
    });
    files["node_modules/@acme/crm/extension/_manifest.json"] = JSON.stringify({
      builtWithEve: "0.0.0",
      contractMajor: 0,
      formatVersion: 3,
      kind: "eve-extension",
    });
    files["node_modules/@acme/crm/index.mjs"] = [
      'import { defineExtension } from "eve/extension";',
      "export default function createCrm(options = {}) {",
      '  return defineExtension({ sourceRoot: new URL("./extension", import.meta.url), config: options });',
      "}",
    ].join("\n");
    files["node_modules/@acme/crm/extension/instructions.md"] = "CRM extension policy.\n";
    files["node_modules/@acme/crm/extension/tools/lookup.mjs"] = [
      'import { defineTool } from "eve/tools";',
      'export default defineTool({ description: "CRM lookup", execute: async () => ({ found: true }) });',
    ].join("\n");
    files["node_modules/@acme/crm/extension/channels/intake.mjs"] = [
      'import { defineChannel, POST } from "eve/channels";',
      'export default defineChannel({ routes: [POST("/crm/intake", async () => new Response("ok"))] });',
    ].join("\n");
    files["node_modules/@acme/crm/extension/hooks/track.mjs"] =
      'export default { events: { async "turn.settled"() {} } };\n';
    files["node_modules/@acme/crm/extension/schedules/sync.md"] =
      "---\ncron: '0 4 * * *'\n---\nSync CRM.\n";
    files["node_modules/@acme/crm/extension/subagents/helper/agent.mjs"] = [
      'import { defineAgent } from "eve";',
      'export default defineAgent({ description: "CRM helper", model: "openai/gpt-5.4" });',
    ].join("\n");
    files["agent/extensions/crm.ts"] = 'export { default } from "@acme/crm";\n';
  }

  return files;
}

describe("directory parity fuzzer (loadAgentConfigFromDirectory vs buildStaticManifest)", () => {
  const SEEDS = [101, 202, 303, 404, 505, 606];

  for (const seed of SEEDS) {
    it(`matches structural AgentConfig and nodeId round-trip for seed ${seed}`, async () => {
      mockModelCatalogFetch();
      const app = await createAppRoot(`eve-dir-parity-${seed}-`, {
        files: generateFixtureTree(seed),
        packageName: `parity-seed-${seed}`,
      });

      const [loaded, manifest] = await Promise.all([
        loadAgentConfigFromDirectory(app.agentRoot, { appRoot: app.appRoot }),
        buildStaticManifest({ startPath: app.appRoot }),
      ]);
      const source = createDiskRuntimeCompiledArtifactsSource(app.appRoot);
      const compiledEntry = await loadStaticAgentEntry({ compiledArtifactsSource: source });

      expect(normalizeAgentConfig(loaded.config)).toEqual(
        normalizeAgentConfig(compiledEntry.agentConfig),
      );

      for (const nodeId of Object.keys(manifest.hostMetadata.nodes)) {
        const canonical = canonicalSubagentNodeId(nodeId);
        const fromCompiledId = sessionAgentFromConfig(compiledEntry.agentConfig, {
          appRoot: app.appRoot,
          nodeId,
        });
        const fromCanonicalId = sessionAgentFromConfig(loaded.config, {
          appRoot: app.appRoot,
          nodeId: canonical,
        });
        expect(fromCompiledId.name).toBeTruthy();
        expect(fromCanonicalId.name).toBeTruthy();
      }
    }, 60_000);
  }
});
