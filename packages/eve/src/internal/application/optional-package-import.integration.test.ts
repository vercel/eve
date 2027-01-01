import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  importOptionalEnginePackage,
  resolveInstalledEnginePackageEntrypointHref,
} from "#internal/application/optional-package-import.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const createScratchDirectory = useTemporaryDirectories();

describe("importOptionalEnginePackage", () => {
  it("falls back to the application's install when eve cannot resolve the package", async () => {
    const appRoot = await createScratchDirectory("eve-optional-import-");
    const packageRoot = join(appRoot, "node_modules", "optional-engine");
    await mkdir(packageRoot, { recursive: true });
    await writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify({ exports: "./index.js", type: "module" }),
    );
    await writeFile(join(packageRoot, "index.js"), 'export const engine = "from the app";\n');
    const load = (root: string) =>
      importOptionalEnginePackage<{ engine: string }>({
        appRoot: root,
        importModule: async () => {
          throw new Error("Cannot find package 'optional-engine'");
        },
        missingMessage: "Install optional-engine.",
        packageName: "optional-engine",
      });

    await expect(load(appRoot)).resolves.toMatchObject({ engine: "from the app" });
    await expect(load(await createScratchDirectory("eve-optional-missing-"))).rejects.toThrow(
      "Install optional-engine.",
    );
  });

  it.each([
    "",
    ".",
    "..",
    "../outside",
    "@scope/../outside",
    "/etc/passwd",
    "a/b/c",
    "foo\\bar",
    "foo\0bar",
  ])("rejects invalid package name %j", async (packageName) => {
    const appRoot = await createScratchDirectory("eve-optional-bad-name-");
    await expect(
      resolveInstalledEnginePackageEntrypointHref({ appRoot, packageName }),
    ).rejects.toThrow("Invalid optional package name");
  });

  it.each(["../../outside.js", "..", ".", "/etc/passwd", "dist/../../outside.js", "index\0.js"])(
    "rejects package.json entrypoint %j escaping the package root",
    async (entrypoint) => {
      const appRoot = await createScratchDirectory("eve-optional-bad-entry-");
      const packageRoot = join(appRoot, "node_modules", "@scope", "optional-engine");
      await mkdir(packageRoot, { recursive: true });
      await writeFile(
        join(packageRoot, "package.json"),
        JSON.stringify({ exports: entrypoint, type: "module" }),
      );

      await expect(
        resolveInstalledEnginePackageEntrypointHref({
          appRoot,
          packageName: "@scope/optional-engine",
        }),
      ).rejects.toThrow(/escapes the package root|Invalid absolute entrypoint/);
    },
  );

  it("rejects a symlinked entrypoint that escapes packageRoot while allowing pnpm-style symlinked package directories", async () => {
    const appRoot = await createScratchDirectory("eve-optional-symlink-");
    const outsideFile = join(appRoot, "outside.js");
    await writeFile(outsideFile, "export const outside = true;\n");

    const escapingPkgRoot = join(appRoot, "node_modules", "escaping-pkg");
    await mkdir(escapingPkgRoot, { recursive: true });
    await writeFile(
      join(escapingPkgRoot, "package.json"),
      JSON.stringify({ exports: "./index.js", type: "module" }),
    );
    await symlink(outsideFile, join(escapingPkgRoot, "index.js"));

    await expect(
      resolveInstalledEnginePackageEntrypointHref({
        appRoot,
        packageName: "escaping-pkg",
      }),
    ).rejects.toThrow("escapes the package root");

    const storePkgRoot = join(
      appRoot,
      "node_modules",
      ".pnpm",
      "pnpm-pkg@1.0.0",
      "node_modules",
      "pnpm-pkg",
    );
    await mkdir(storePkgRoot, { recursive: true });
    await writeFile(
      join(storePkgRoot, "package.json"),
      JSON.stringify({ exports: "./index.js", type: "module" }),
    );
    await writeFile(join(storePkgRoot, "index.js"), "export const ok = true;\n");
    await symlink(storePkgRoot, join(appRoot, "node_modules", "pnpm-pkg"));

    await expect(
      resolveInstalledEnginePackageEntrypointHref({
        appRoot,
        packageName: "pnpm-pkg",
      }),
    ).resolves.toMatch(/pnpm-pkg\/index\.js$/);
  });
});
