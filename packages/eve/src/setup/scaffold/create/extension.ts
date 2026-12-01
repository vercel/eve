import { DEFAULT_ZOD_PACKAGE_VERSION, resolvePackageVersion } from "../version-tokens.js";
import type { WorkspaceRootMutation } from "../workspace-root.js";
import {
  prepareScaffoldTarget,
  runScaffoldRecipe,
  scaffoldTemplateContext,
  tsconfigTemplate,
  type ScaffoldTargetOptions,
} from "./recipe.js";
import { ROOT_ONLY_PACKAGE_JSON_TEMPLATE_SUFFIX } from "./project.js";

function packageJsonTemplate(includeRootOnlyFields: boolean): string {
  const packageJson = {
    name: "__EVE_INIT_APP_NAME__",
    version: "0.0.0",
    type: "module",
    eve: {
      extension: {
        source: "./extension",
        dist: "./dist/extension",
      },
    },
    files: ["dist"],
    exports: {
      ".": {
        types: "./dist/index.d.ts",
        default: "./dist/index.mjs",
      },
      "./tools": {
        types: "./dist/tools/index.d.ts",
        default: "./dist/tools/index.mjs",
      },
    },
    scripts: {
      build: "eve extension build",
      prepare: "eve extension build",
      typecheck: "tsc",
    },
    dependencies: {
      zod: "__EVE_INIT_ZOD_VERSION__",
    },
    devDependencies: {
      "@types/node": "__EVE_INIT_TYPES_NODE_VERSION__",
      eve: "__EVE_INIT_PACKAGE_VERSION__",
      typescript: "__EVE_INIT_TYPESCRIPT_VERSION__",
    },
    peerDependencies: {
      eve: "*",
    },
  };

  return `${JSON.stringify(packageJson, null, 2).slice(0, -1)}${
    includeRootOnlyFields ? ROOT_ONLY_PACKAGE_JSON_TEMPLATE_SUFFIX : ""
  }}\n`;
}

const EXTENSION_DECLARATION_TEMPLATE = `import { defineExtension } from "eve/extension";
import { z } from "zod";

export default defineExtension({
  config: z.object({
    // Replace with the settings consumers pass at the mount site.
    apiKey: z.string(),
  }),
});
`;

const GITIGNORE_TEMPLATE = `node_modules
.env*
.eve
.vercel
.output
.nitro
dist
.DS_Store
*.tsbuildinfo
`;

const AGENTS_MD_TEMPLATE = `# eve Extension Package

This package is an eve extension — a reusable package of tools, channels,
connections, skills, schedules, subagents, hooks, and instruction fragments that a consuming agent
mounts under \`agent/extensions/\`.

Before writing code, read the Extensions guide from the installed eve package
docs. In most installs, those docs are at \`node_modules/eve/docs/extensions/index.md\`.
In workspaces or local package installs, resolve the installed \`eve\` package
location first and read its \`docs/extensions/index.md\`. If package docs are
unavailable, use https://eve.dev/docs/extensions as a fallback.

## Authoring

- Declare the extension in \`extension/extension.ts\` with \`defineExtension\` from
  \`eve/extension\`. Config is optional; read bound values via the handle's
  \`.config\` in tools, channels, schedules, hooks, and tools inside contributed subagents.
- Add contributions under \`extension/\` the same way as in an agent:
  \`tools/\`, \`channels/\`, \`connections/\`, \`skills/\`, \`schedules/\`, \`subagents/\`, \`hooks/\`, and
  optional instruction fragments. Names come from file paths; the mount supplies the namespace, so
  name tools for what they do (\`search\`, not \`crm_search\`).
- The extension root cannot declare \`agent.ts\`, \`sandbox\`, or nested
  \`extensions/\`. A subagent under \`extension/subagents/\` owns its own agent
  configuration and sandbox.

## Build and publish

\`eve extension build\` (wired to \`build\`/\`prepare\`) transforms the complete
agent-shaped source tree into \`dist/extension/\`, emits type declarations and a
compatibility manifest, and fills the package \`exports\` map. Ship \`dist/\` only.
Keep \`eve\` as a required wildcard peer so the consumer's eve is the one that runs;
eve validates extension compatibility from the generated manifest. Keep the eve
development dependency pinned exactly so builds remain reproducible. Upgrade it
when the extension intentionally adopts a newer eve authoring API.
`;

const CLAUDE_MD_TEMPLATE = `@AGENTS.md
`;

function templateFiles(includeRootOnlyPackageJsonFields: boolean): Record<string, string> {
  return {
    "extension/extension.ts": EXTENSION_DECLARATION_TEMPLATE,
    "tsconfig.json": tsconfigTemplate(["extension/**/*.ts"]),
    ".gitignore": GITIGNORE_TEMPLATE,
    "AGENTS.md": AGENTS_MD_TEMPLATE,
    "CLAUDE.md": CLAUDE_MD_TEMPLATE,
    "package.json": packageJsonTemplate(includeRootOnlyPackageJsonFields),
  };
}

export interface ScaffoldExtensionProjectOptions extends ScaffoldTargetOptions {
  onOverwriteFile?: (filePath: string) => void | Promise<void>;
  zodPackageVersion?: string;
  typescriptPackageVersion?: string;
  onWorkspaceRootMutation?: (mutation: WorkspaceRootMutation) => void | Promise<void>;
}

export async function scaffoldExtensionProject(
  options: ScaffoldExtensionProjectOptions,
): Promise<string> {
  const target = await prepareScaffoldTarget(options);
  const context = scaffoldTemplateContext(target, {
    zodPackageVersion: resolvePackageVersion(
      "zodPackageVersion",
      options.zodPackageVersion,
      DEFAULT_ZOD_PACKAGE_VERSION,
    ),
    typescriptPackageVersion: options.typescriptPackageVersion,
  });

  await runScaffoldRecipe({
    target,
    context,
    files: templateFiles(!target.workspaceMember),
    onOverwriteFile: options.onOverwriteFile,
    onWorkspaceRootMutation: options.onWorkspaceRootMutation,
  });

  return target.targetRoot;
}
