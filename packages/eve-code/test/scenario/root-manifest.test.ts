import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { buildStaticManifest } from "../../../eve/dist/src/compiler/build-manifest.js";
import {
  buildExtensionPackage,
  tryReadExtensionBuildConfig,
} from "../../../eve/dist/src/internal/nitro/host/build-extension.js";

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
    const result = await buildStaticManifest({ startPath: appRoot, writeToDisk: false });
    assert.deepEqual(
      result.diagnostics.filter((item) => item.severity === "error"),
      [],
    );
    const rootSlots = result.nodeSlots.__root__!;
    const toolNames = Object.keys(rootSlots.tools);
    assert.ok(!toolNames.includes("code__edit_file"));
    assert.ok(!toolNames.includes("code__grep"));
    assert.ok(!Object.keys(rootSlots.skills).includes("code__pr"));
    const instructionIds = rootSlots.instructions.map((entry) => entry.sourceId);
    assert.ok(instructionIds.some((id) => id.includes("ext:code:instructions/project")));
    assert.ok(!instructionIds.some((id) => id.includes("ext:code:instructions/github")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
