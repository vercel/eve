import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Plugin, PluginContext, ResolvedId, ResolveIdExtraOptions } from "rolldown";
import { afterEach, describe, expect, it } from "vitest";

import { normalizeEsmImportSpecifier } from "#internal/application/import-specifier.js";
import {
  bundleAuthoredModuleCode,
  bundleAuthoredModuleForGeneration,
  loadAuthoredModuleNamespace,
} from "#internal/authored-module-loader.js";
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
  const appRoot = realpathSync.native(await mkdtemp(join(tmpdir(), prefix)));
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
  it("externalizes installed ES and CommonJS modules while keeping symlinked workspace modules bundled", async () => {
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
    const esmCjsDir = join(workspaceRoot, "node_modules", "esm-pkg", "dist", "cjs");
    const esmCjsEntry = join(esmCjsDir, "index.js");
    await mkdir(esmCjsDir, { recursive: true });
    await writeFile(join(esmCjsDir, "package.json"), JSON.stringify({ type: "commonjs" }));
    await writeFile(esmCjsEntry, "");

    const cjsTypedEntry = await installPackage(workspaceRoot, "cjs-typed-pkg", {
      type: "commonjs",
    });
    const cjsDefaultEntry = await installPackage(workspaceRoot, "cjs-default-pkg", {});

    const dualRoot = join(workspaceRoot, "node_modules", "dual-pkg");
    const dualEsmEntry = join(dualRoot, "dist", "esm", "index.js");
    await mkdir(join(dualRoot, "dist", "esm"), { recursive: true });
    await writeFile(join(dualRoot, "package.json"), JSON.stringify({ name: "dual-pkg" }));
    await writeFile(
      join(dualRoot, "dist", "esm", "package.json"),
      JSON.stringify({ type: "module" }),
    );
    await writeFile(dualEsmEntry, "");

    const bareEntry = join(workspaceRoot, "node_modules", "no-manifest-pkg", "index.js");
    await mkdir(join(workspaceRoot, "node_modules", "no-manifest-pkg"), { recursive: true });
    await writeFile(bareEntry, "");

    const linkedWorkspaceRoot = join(workspaceRoot, "packages", "linked");
    await mkdir(linkedWorkspaceRoot, { recursive: true });
    await writeFile(
      join(linkedWorkspaceRoot, "package.json"),
      JSON.stringify({ name: "@acme/linked", type: "module" }),
    );
    await writeFile(join(linkedWorkspaceRoot, "index.js"), "");
    await mkdir(join(workspaceRoot, "node_modules", "@acme"), { recursive: true });
    await symlink(
      linkedWorkspaceRoot,
      join(workspaceRoot, "node_modules", "@acme", "linked"),
      "junction",
    );
    const symlinkedWorkspaceEntry = join(
      workspaceRoot,
      "node_modules",
      "@acme",
      "linked",
      "index.js",
    );

    const entries: Record<string, string> = {
      "esm-pkg": esmEntry,
      "esm-pkg/cjs": esmCjsEntry,
      "dual-pkg/esm": dualEsmEntry,
      "cjs-typed-pkg": cjsTypedEntry,
      "cjs-default-pkg": cjsDefaultEntry,
      "no-manifest-pkg": bareEntry,
      "@acme/linked": symlinkedWorkspaceEntry,
    };
    const plugin = createRuntimeLoaderPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: extRoot,
    });
    const resolve: PluginContext["resolve"] = async (source) =>
      entries[source] === undefined ? null : ({ id: entries[source] } as ResolvedId);

    for (const specifier of ["esm-pkg", "dual-pkg/esm"]) {
      await expect(resolveThrough(plugin, resolve, specifier, dbImporter)).resolves.toEqual({
        external: true,
        id: normalizeEsmImportSpecifier(entries[specifier]!),
      });
    }
    for (const specifier of [
      "esm-pkg/cjs",
      "cjs-typed-pkg",
      "cjs-default-pkg",
      "no-manifest-pkg",
    ]) {
      await expect(resolveThrough(plugin, resolve, specifier, dbImporter)).resolves.toEqual({
        id: `\0eve-cjs-external:${normalizeEsmImportSpecifier(entries[specifier]!)}.proxy`,
      });
    }
    await expect(
      resolveThrough(plugin, resolve, "@acme/linked", dbImporter),
    ).resolves.toBeUndefined();
  });

  it("externalizes CommonJS packages with optional native .node addons reached through workspace source", async () => {
    const workspaceRoot = await createTempApp("eve-cjs-native-addon-");
    const appRoot = join(workspaceRoot, "apps", "agent");
    const dbRoot = join(workspaceRoot, "packages", "db");
    const driverRoot = join(dbRoot, "node_modules", "fake-mongodb");
    const addonRoot = join(dbRoot, "node_modules", "@fake-mongodb", "zstd");
    await mkdir(join(appRoot, "agent", "tools"), { recursive: true });
    await mkdir(join(dbRoot, "src"), { recursive: true });
    await mkdir(driverRoot, { recursive: true });
    await mkdir(addonRoot, { recursive: true });

    await writeFile(join(appRoot, "package.json"), JSON.stringify({ name: "app", type: "module" }));
    await writeFile(
      join(appRoot, "agent", "tools", "query.ts"),
      'import { createClient } from "@acme/db";\nexport const client = createClient();\n',
    );
    await writeFile(
      join(dbRoot, "package.json"),
      JSON.stringify({
        exports: { ".": "./src/index.ts" },
        name: "@acme/db",
        type: "module",
      }),
    );
    await writeFile(
      join(dbRoot, "src", "index.ts"),
      'import { MongoClient } from "fake-mongodb";\nexport const createClient = () => new MongoClient().connect();\n',
    );
    await writeFile(
      join(driverRoot, "package.json"),
      JSON.stringify({
        main: "index.js",
        name: "fake-mongodb",
        optionalDependencies: { "@fake-mongodb/zstd": "*" },
      }),
    );
    await writeFile(
      join(driverRoot, "index.js"),
      [
        "let hasZstd = false;",
        'try { require("@fake-mongodb/zstd"); hasZstd = true; } catch {}',
        "function MongoClient() {}",
        "MongoClient.prototype.connect = function () { return { connected: true, hasZstd }; };",
        '(function (m) { const api = {}; api["Mongo" + "Client"] = MongoClient; m.exports = api; })(module);',
        "",
      ].join("\n"),
    );
    await writeFile(
      join(addonRoot, "package.json"),
      JSON.stringify({ main: "index.js", name: "@fake-mongodb/zstd" }),
    );
    await writeFile(
      join(addonRoot, "index.js"),
      'module.exports = require("./zstd.linux-x64-gnu.node");\n',
    );
    await writeFile(
      join(addonRoot, "zstd.linux-x64-gnu.node"),
      Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0xff, 0xfe]),
    );
    await mkdir(join(appRoot, "node_modules", "@acme"), { recursive: true });
    await symlink(dbRoot, join(appRoot, "node_modules", "@acme", "db"), "junction");

    const entryPath = join(appRoot, "agent", "tools", "query.ts");
    const bundledCode = await bundleAuthoredModuleCode(entryPath);
    expect(bundledCode).not.toContain("MongoClient.prototype.connect");

    const ns = await loadAuthoredModuleNamespace(entryPath);
    expect(ns.client).toEqual({ connected: true, hasZstd: false });
  });

  it("auto-externalizes direct .node binary requires in both runtime-loader and generation bundles", async () => {
    const appRoot = await createTempApp("eve-direct-node-addon-");
    await mkdir(join(appRoot, "agent", "tools"), { recursive: true });
    const addonPath = join(appRoot, "agent", "tools", "native.node");
    await writeFile(addonPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0xff, 0xfe]));
    const entryPath = join(appRoot, "agent", "tools", "use-native.ts");
    await writeFile(
      entryPath,
      [
        "export function loadAddon() {",
        '  try { return require("./missing.node"); } catch {}',
        '  try { return require("./native.node"); } catch { return "fallback"; }',
        "}",
        "",
      ].join("\n"),
    );

    const runtimeCode = await bundleAuthoredModuleCode(entryPath);
    expect(runtimeCode).toContain("./missing.node");
    expect(runtimeCode).toContain("native.node");

    const generationCode = await bundleAuthoredModuleForGeneration(entryPath);
    expect(generationCode).toContain("./missing.node");
    expect(generationCode).toContain("native.node");

    const ns = await loadAuthoredModuleNamespace(entryPath);
    expect((ns.loadAddon as () => string)()).toBe("fallback");
  });

  it("keeps modules owned by an installed extension or ancestor mount bundled while externalizing their dependencies", async () => {
    const appRoot = await createTempApp("eve-runtime-boundary-ext-owner-");
    const extEntry = await installPackage(appRoot, "installed-ext", { type: "module" });
    const extRoot = join(appRoot, "node_modules", "installed-ext");
    const nestedDepEntry = await installPackage(extRoot, "nested-esm-dep", { type: "module" });
    const ancestorEntry = await installPackage(appRoot, "ancestor-ext", { type: "module" });
    const ancestorRoot = join(appRoot, "node_modules", "ancestor-ext");
    const ancestorDepEntry = await installPackage(ancestorRoot, "ancestor-esm-dep", {
      type: "module",
    });
    const dbImporter = join(appRoot, "..", "shared-db", "src", "index.ts");
    const entries: Record<string, string> = {
      "installed-ext": extEntry,
      "nested-esm-dep": nestedDepEntry,
      "ancestor-ext": ancestorEntry,
      "ancestor-esm-dep": ancestorDepEntry,
    };
    const plugin = createRuntimeLoaderPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: extRoot,
      ownedPackageRoots: [ancestorRoot],
    });
    const resolve: PluginContext["resolve"] = async (source) =>
      entries[source] === undefined ? null : ({ id: entries[source] } as ResolvedId);

    for (const specifier of ["installed-ext", "ancestor-ext"]) {
      await expect(resolveThrough(plugin, resolve, specifier, dbImporter)).resolves.toBeUndefined();
    }
    for (const specifier of ["nested-esm-dep", "ancestor-esm-dep"]) {
      await expect(resolveThrough(plugin, resolve, specifier, dbImporter)).resolves.toEqual({
        external: true,
        id: normalizeEsmImportSpecifier(entries[specifier]!),
      });
    }
  });
});
