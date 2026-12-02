import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Plugin, PluginContext, ResolvedId, ResolveIdExtraOptions } from "rolldown";
import { afterEach, describe, expect, it } from "vitest";

import { normalizeEsmImportSpecifier } from "#internal/application/import-specifier.js";
import {
  createGenerationPackageBoundaryPlugin,
  createRuntimeLoaderPackageBoundaryPlugin,
} from "#internal/authored-package-boundary.js";

const scratchRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    scratchRoots.splice(0).map((root) => rm(root, { force: true, recursive: true })),
  );
});

async function createTempApp(prefix: string): Promise<string> {
  const appRoot = await mkdtemp(join(tmpdir(), prefix));
  scratchRoots.push(appRoot);
  await writeFile(join(appRoot, "package.json"), JSON.stringify({ name: "app" }));
  return appRoot;
}

async function resolveThrough(
  plugin: Plugin,
  resolve: PluginContext["resolve"],
  source: string,
  importer: string,
): Promise<unknown> {
  const hook = plugin.resolveId;
  if (typeof hook !== "function") throw new Error(`Plugin "${plugin.name}" has no resolveId.`);
  return await hook.call({ resolve } as PluginContext, source, importer, {
    kind: "import-statement",
  } as ResolveIdExtraOptions);
}

async function installPackage(
  appRoot: string,
  name: string,
  manifest: Record<string, unknown>,
): Promise<string> {
  const root = join(appRoot, "node_modules", name);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ name, ...manifest }));
  await writeFile(join(root, "index.js"), "");
  return join(root, "index.js");
}

describe("createGenerationPackageBoundaryPlugin host bundles", () => {
  it("keeps a package host-external when it only optionally depends on a traced dependency", async () => {
    const appRoot = await createTempApp("eve-optional-traced-");
    await installPackage(appRoot, "sharp", {});
    const nextEntry = await installPackage(appRoot, "next", {
      optionalDependencies: { sharp: "*" },
    });
    const plugin = createGenerationPackageBoundaryPlugin({
      externalDependencies: ["sharp"],
      packageRoot: appRoot,
      hostBundle: { tracedDependencies: ["sharp"], externalPackageRoots: new Set() },
    });
    const resolve: PluginContext["resolve"] = async (source) =>
      source === "next" ? ({ id: nextEntry } as ResolvedId) : null;

    await expect(
      resolveThrough(plugin, resolve, "next", join(appRoot, "agent/tools/ping.ts")),
    ).resolves.toEqual({
      external: true,
      id: normalizeEsmImportSpecifier(nextEntry),
    });
  });

  it("keeps a package host-external when it only declares a traced dependency as an optional peer", async () => {
    const appRoot = await createTempApp("eve-optional-peer-traced-");
    await installPackage(appRoot, "@opentelemetry/api", {});
    const nextEntry = await installPackage(appRoot, "next", {
      peerDependencies: { "@opentelemetry/api": "^1.0.0" },
      peerDependenciesMeta: { "@opentelemetry/api": { optional: true } },
    });
    const plugin = createGenerationPackageBoundaryPlugin({
      externalDependencies: ["@opentelemetry/api"],
      packageRoot: appRoot,
      hostBundle: {
        tracedDependencies: ["@opentelemetry/api"],
        externalPackageRoots: new Set(),
      },
    });
    const resolve: PluginContext["resolve"] = async (source) =>
      source === "next" ? ({ id: nextEntry } as ResolvedId) : null;

    await expect(
      resolveThrough(plugin, resolve, "next", join(appRoot, "agent/tools/ping.ts")),
    ).resolves.toEqual({
      external: true,
      id: normalizeEsmImportSpecifier(nextEntry),
    });
  });

  it("leaves a package to the bundle when it requires a traced dependency", async () => {
    const appRoot = await createTempApp("eve-required-traced-");
    await installPackage(appRoot, "sharp", {});
    const wrapperEntry = await installPackage(appRoot, "sharp-wrapper", {
      dependencies: { sharp: "*" },
    });
    const plugin = createGenerationPackageBoundaryPlugin({
      externalDependencies: ["sharp"],
      packageRoot: appRoot,
      hostBundle: { tracedDependencies: ["sharp"], externalPackageRoots: new Set() },
    });
    const resolve: PluginContext["resolve"] = async (source) =>
      source === "sharp-wrapper" ? ({ id: wrapperEntry } as ResolvedId) : null;

    await expect(
      resolveThrough(plugin, resolve, "sharp-wrapper", join(appRoot, "agent/tools/ping.ts")),
    ).resolves.toBeUndefined();
  });

  it("leaves a package to the bundle when it requires a traced peer dependency", async () => {
    const appRoot = await createTempApp("eve-required-peer-traced-");
    await installPackage(appRoot, "sharp", {});
    const wrapperEntry = await installPackage(appRoot, "sharp-peer-wrapper", {
      peerDependencies: { sharp: "*" },
    });
    const plugin = createGenerationPackageBoundaryPlugin({
      externalDependencies: ["sharp"],
      packageRoot: appRoot,
      hostBundle: { tracedDependencies: ["sharp"], externalPackageRoots: new Set() },
    });
    const resolve: PluginContext["resolve"] = async (source) =>
      source === "sharp-peer-wrapper" ? ({ id: wrapperEntry } as ResolvedId) : null;

    await expect(
      resolveThrough(plugin, resolve, "sharp-peer-wrapper", join(appRoot, "agent/tools/ping.ts")),
    ).resolves.toBeUndefined();
  });
});

describe("createRuntimeLoaderPackageBoundaryPlugin external workspace imports", () => {
  it("externalizes installed ES modules and keeps CommonJS and non-JS modules bundled", async () => {
    const workspaceRoot = await createTempApp("eve-runtime-boundary-esm-");
    await writeFile(
      join(workspaceRoot, "package.json"),
      JSON.stringify({ name: "workspace", type: "module" }),
    );
    const extRoot = join(workspaceRoot, "packages", "ext");
    const dbImporter = join(workspaceRoot, "packages", "db", "src", "index.ts");
    await mkdir(extRoot, { recursive: true });
    await writeFile(join(extRoot, "package.json"), JSON.stringify({ name: "@acme/ext" }));

    const esmEntry = await installPackage(workspaceRoot, "esm-pkg", { type: "module" });
    const cjsTypedEntry = await installPackage(workspaceRoot, "cjs-typed-pkg", {
      type: "commonjs",
    });
    const cjsDefaultEntry = await installPackage(workspaceRoot, "cjs-default-pkg", {});

    const dualRoot = join(workspaceRoot, "node_modules", "dual-pkg");
    const dualEsmEntry = join(dualRoot, "dist", "esm", "index.js");
    const dualCjsEntry = join(dualRoot, "dist", "cjs", "index.js");
    await mkdir(join(dualRoot, "dist", "esm"), { recursive: true });
    await mkdir(join(dualRoot, "dist", "cjs"), { recursive: true });
    await writeFile(join(dualRoot, "package.json"), JSON.stringify({ name: "dual-pkg" }));
    await writeFile(
      join(dualRoot, "dist", "esm", "package.json"),
      JSON.stringify({ type: "module" }),
    );
    await writeFile(
      join(dualRoot, "dist", "cjs", "package.json"),
      JSON.stringify({ type: "commonjs" }),
    );
    await writeFile(dualEsmEntry, "");
    await writeFile(dualCjsEntry, "");

    const bareEntry = join(workspaceRoot, "node_modules", "no-manifest-pkg", "index.js");
    await mkdir(join(workspaceRoot, "node_modules", "no-manifest-pkg"), { recursive: true });
    await writeFile(bareEntry, "");

    const mjsEntry = join(workspaceRoot, "node_modules", "mjs-pkg", "index.mjs");
    const cjsExtEntry = join(workspaceRoot, "node_modules", "cjs-ext-pkg", "index.cjs");
    const tsEntry = join(workspaceRoot, "node_modules", "ts-pkg", "index.ts");
    const jsonEntry = join(workspaceRoot, "node_modules", "json-pkg", "data.json");
    for (const file of [mjsEntry, cjsExtEntry, tsEntry, jsonEntry]) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "");
    }

    const entries: Record<string, string> = {
      "esm-pkg": esmEntry,
      "mjs-pkg": mjsEntry,
      "dual-pkg/esm": dualEsmEntry,
      "dual-pkg/cjs": dualCjsEntry,
      "cjs-typed-pkg": cjsTypedEntry,
      "cjs-default-pkg": cjsDefaultEntry,
      "no-manifest-pkg": bareEntry,
      "cjs-ext-pkg": cjsExtEntry,
      "ts-pkg": tsEntry,
      "json-pkg": jsonEntry,
    };
    const plugin = createRuntimeLoaderPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: extRoot,
    });
    const resolve: PluginContext["resolve"] = async (source) =>
      entries[source] === undefined ? null : ({ id: entries[source] } as ResolvedId);

    for (const specifier of ["esm-pkg", "mjs-pkg", "dual-pkg/esm"]) {
      await expect(resolveThrough(plugin, resolve, specifier, dbImporter)).resolves.toEqual({
        external: true,
        id: normalizeEsmImportSpecifier(entries[specifier]!),
      });
    }
    for (const specifier of [
      "dual-pkg/cjs",
      "cjs-typed-pkg",
      "cjs-default-pkg",
      "no-manifest-pkg",
      "cjs-ext-pkg",
      "ts-pkg",
      "json-pkg",
    ]) {
      await expect(resolveThrough(plugin, resolve, specifier, dbImporter)).resolves.toBeUndefined();
    }
  });

  it("keeps modules owned by an installed extension root bundled while externalizing its dependencies", async () => {
    const appRoot = await createTempApp("eve-runtime-boundary-ext-owner-");
    const extEntry = await installPackage(appRoot, "installed-ext", { type: "module" });
    const extRoot = join(appRoot, "node_modules", "installed-ext");
    const nestedDepEntry = await installPackage(extRoot, "nested-esm-dep", { type: "module" });
    const dbImporter = join(appRoot, "..", "shared-db", "src", "index.ts");
    const entries: Record<string, string> = {
      "installed-ext": extEntry,
      "nested-esm-dep": nestedDepEntry,
    };
    const plugin = createRuntimeLoaderPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: extRoot,
    });
    const resolve: PluginContext["resolve"] = async (source) =>
      entries[source] === undefined ? null : ({ id: entries[source] } as ResolvedId);

    await expect(
      resolveThrough(plugin, resolve, "installed-ext", dbImporter),
    ).resolves.toBeUndefined();
    await expect(resolveThrough(plugin, resolve, "nested-esm-dep", dbImporter)).resolves.toEqual({
      external: true,
      id: normalizeEsmImportSpecifier(nestedDepEntry),
    });
  });
});
