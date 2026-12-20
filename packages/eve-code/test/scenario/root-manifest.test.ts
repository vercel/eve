import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { buildAgentGraphFromSource } from "../../../eve/dist/src/compiler/build-agent-graph.js";
import type { CompilerDiagnostic } from "../../../eve/dist/src/compiler/diagnostics.js";
import { discoverAgent } from "../../../eve/dist/src/discover/discover-agent.js";
import {
  buildExtensionPackage,
  tryReadExtensionBuildConfig,
} from "../../../eve/dist/src/internal/nitro/host/build-extension.js";
import { declared } from "../../../eve/dist/src/compiler/types.js";

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));

test("built extension adds no grep tool or GitHub contributions to the root agent", async () => {
  const root = await mkdtemp(join(tmpdir(), "eve-code-root-manifest-"));
  try {
    const extensionRoot = join(root, "extension-package");
    await mkdir(extensionRoot);
    await cp(
      join(packageRoot, "..", "tsconfig.extension.json"),
      join(root, "tsconfig.extension.json"),
    );
    for (const path of ["package.json", "tsconfig.json", "extension"]) {
      await cp(join(packageRoot, path), join(extensionRoot, path), { recursive: true });
    }
    await symlink(join(packageRoot, "node_modules"), join(extensionRoot, "node_modules"), "dir");
    const config = await tryReadExtensionBuildConfig(extensionRoot);
    assert.ok(config);
    await buildExtensionPackage(extensionRoot, config);
    await rm(join(extensionRoot, "extension"), { recursive: true });

    const appRoot = join(root, "consumer");
    await mkdir(join(appRoot, "agent", "extensions"), { recursive: true });
    await mkdir(join(appRoot, "node_modules"));
    await symlink(
      join(packageRoot, "node_modules", "eve"),
      join(appRoot, "node_modules", "eve"),
      "dir",
    );
    await symlink(extensionRoot, join(appRoot, "node_modules", "eve-code"), "dir");
    await writeFile(
      join(appRoot, "package.json"),
      JSON.stringify({ name: "root-manifest-consumer", type: "module" }),
    );
    await writeFile(
      join(appRoot, "agent", "extensions", "code.ts"),
      'import code from "eve-code";\nexport default code({});\n',
    );
    await writeFile(join(appRoot, "agent", "instructions.md"), "Work in the repository.\n");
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
    const agent = graph.root.agent;
    const tools = [
      ...agent.tools.map(({ name }) => name),
      ...declared(agent, "tool").map(({ slug }) => slug),
    ];
    assert.ok(!tools.includes("code__edit_file"));
    assert.ok(!tools.includes("code__grep"));
    assert.ok(!agent.skills.some(({ name }) => name === "code__pr"));
    assert.ok(!declared(agent, "skill").some(({ slug }) => slug === "code__pr"));
    const instructions = declared(agent, "instructions");
    assert.ok(instructions.some(({ slug }) => slug === "code__project"));
    assert.ok(!instructions.some(({ slug }) => slug === "code__github"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
