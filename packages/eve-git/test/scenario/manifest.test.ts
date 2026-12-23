import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";

import type { ToolDefinition } from "eve/tools";

import { buildStaticManifest } from "../../../eve/dist/src/compiler/build-manifest.js";
import { dynamicEvaluate, isDynamicSentinel } from "../../../eve/dist/src/dynamic/definition.js";
import {
  buildExtensionPackage,
  tryReadExtensionBuildConfig,
} from "../../../eve/dist/src/internal/nitro/host/build-extension.js";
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
  const result = await buildStaticManifest({ startPath: appRoot, writeToDisk: false });
  assert.deepEqual(
    result.diagnostics.filter((item) => item.severity === "error"),
    [],
  );
  return result;
}

test("built extension mounts as git with only session-resolved GitHub contributions", async () => {
  const result = await compileConsumer("git-manifest-consumer", "{}");
  const rootSlots = result.nodeSlots.__root__!;
  assert.ok(Object.keys(rootSlots.skills).includes("git__pr"));
  assert.ok(
    rootSlots.instructions.some((entry) => entry.sourceId.includes("ext:git:instructions/github")),
  );
  assert.ok(Object.keys(rootSlots.tools).includes("git__gh"));
  assert.ok(isDynamicSentinel(result.agentConfig.tools?.git__gh));
});

test("git__gh resolves an executable tool when GitHub is configured", async () => {
  const result = await compileConsumer(
    "git-gh-consumer",
    '{ github: { connector: "github/acme-bot", authorize: () => true, async broker() {}, principalType: "app" } }',
  );
  const entry = result.agentConfig.tools?.git__gh;
  assert.ok(isDynamicSentinel(entry));

  const tool = (await dynamicEvaluate(entry)({} as never)) as ToolDefinition | null;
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
