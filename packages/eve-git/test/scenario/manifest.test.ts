import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";

import type { ToolDefinition } from "eve/tools";

import { buildAgentGraphFromSource } from "../../../eve/dist/src/compiler/build-agent-graph.js";
import type { CompilerDiagnostic } from "../../../eve/dist/src/compiler/diagnostics.js";
import { discoverAgent } from "../../../eve/dist/src/discover/discover-agent.js";
import {
  buildExtensionPackage,
  tryReadExtensionBuildConfig,
} from "../../../eve/dist/src/internal/nitro/host/build-extension.js";
import { declared } from "../../../eve/dist/src/runtime/types.js";
import { toInputSchema } from "../../../eve/dist/src/tools/schema.js";

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
let root: string;
let extensionRoot: string;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "eve-git-manifest-"));
  extensionRoot = join(root, "extension-package");
  await mkdir(extensionRoot);
  await cp(
    join(packageRoot, "..", "tsconfig.extension.json"),
    join(root, "tsconfig.extension.json"),
  );
  for (const path of ["package.json", "tsconfig.json", "raw-assets.d.ts", "extension"]) {
    await cp(join(packageRoot, path), join(extensionRoot, path), { recursive: true });
  }
  await symlink(join(packageRoot, "node_modules"), join(extensionRoot, "node_modules"), "dir");
  const config = await tryReadExtensionBuildConfig(extensionRoot);
  assert.ok(config);
  await buildExtensionPackage(extensionRoot, config);
  await rm(join(extensionRoot, "extension"), { recursive: true });
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

async function compileConsumer(name: string, gitConfig: string) {
  const appRoot = join(root, name);
  await mkdir(join(appRoot, "agent", "extensions"), { recursive: true });
  await mkdir(join(appRoot, "node_modules"));
  await symlink(
    join(packageRoot, "node_modules", "eve"),
    join(appRoot, "node_modules", "eve"),
    "dir",
  );
  await symlink(extensionRoot, join(appRoot, "node_modules", "eve-git"), "dir");
  await writeFile(join(appRoot, "package.json"), JSON.stringify({ name, type: "module" }));
  await writeFile(
    join(appRoot, "agent", "extensions", "git.ts"),
    `import git from "eve-git";\nexport default git(${gitConfig});\n`,
  );
  await writeFile(join(appRoot, "agent", "instructions.md"), "Publish changes.\n");
  const discovered = await discoverAgent({ appRoot, agentRoot: join(appRoot, "agent") });
  assert.deepEqual(
    discovered.diagnostics.filter((item) => item.severity === "error"),
    [],
  );
  const diagnostics: CompilerDiagnostic[] = [];
  const { graph } = await buildAgentGraphFromSource(discovered.manifest, { diagnostics });
  assert.deepEqual(
    diagnostics.filter((item) => item.severity === "error"),
    [],
  );
  return graph.root.agent;
}

test("built extension mounts as git with only session-resolved GitHub contributions", async () => {
  const agent = await compileConsumer("git-manifest-consumer", "{}");
  assert.ok(declared(agent, "skill").some(({ slug }) => slug === "git__pr"));
  assert.ok(declared(agent, "instructions").some(({ slug }) => slug === "git__github"));
  assert.ok(
    declared(agent, "instructions").some(({ slug }) => slug === "git__repository-guidance"),
  );
  assert.ok(declared(agent, "hook").some(({ slug }) => slug === "git__repository-guidance"));
  assert.ok(declared(agent, "tool").some(({ slug }) => slug === "git__gh"));
  assert.ok(!agent.tools.some(({ name }) => name.startsWith("git__")));
});

test("git__gh resolves an executable tool when GitHub is configured", async () => {
  const agent = await compileConsumer(
    "git-gh-consumer",
    '{ github: { connector: "github/acme-bot", authorize: () => true, async broker() {}, principalType: "app" } }',
  );
  const resolver = declared(agent, "tool").find(({ slug }) => slug === "git__gh");
  assert.ok(resolver);

  const tool = (await resolver.evaluate({} as never)) as ToolDefinition | null;
  assert.ok(tool, "gh resolved to null with github configured");
  const schema = toInputSchema(tool.inputSchema);
  assert.ok(schema);
  const toolInput = {
    command: "gh repo view acme/project",
    description: "Read the project metadata.",
    repository: "acme/project",
  };
  const input = await schema["~standard"].validate(toolInput);
  assert.deepEqual(input, { value: toolInput });
  assert.ok(typeof tool.approval === "function");
  assert.equal(
    await tool.approval({
      abortSignal: new AbortController().signal,
      callId: "manifest-gh-call",
      getSandbox() {
        throw new Error("gh approval should not start a sandbox");
      },
      session: {
        auth: { current: null, initiator: null, steeredBy: [] },
        id: "manifest-gh",
        turn: { id: "manifest-gh-turn", sequence: 0 },
      },
      toolInput,
      toolName: "git__gh",
    }),
    "not-applicable",
  );
  assert.equal(typeof tool.execute, "function");
});
