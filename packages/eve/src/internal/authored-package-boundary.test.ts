import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  ImportKind,
  Plugin,
  PluginContext,
  ResolvedId,
  ResolveIdExtraOptions,
} from "rolldown";
import { describe, expect, it } from "vitest";

import { normalizeEsmImportSpecifier } from "#internal/application/import-specifier.js";
import { resolvePackageDependencyPath } from "#internal/application/package.js";
import {
  createGenerationPackageBoundaryPlugin,
  createRuntimeLoaderPackageBoundaryPlugin,
} from "#internal/authored-package-boundary.js";
import { collectExtensionBundleSpecifiers } from "#internal/bundler/extension-mount-plugin.js";

async function resolveThrough(
  plugin: Plugin,
  resolve: PluginContext["resolve"],
  source: string,
  importer: string,
  kind: ImportKind = "import-statement",
): Promise<unknown> {
  const hook = plugin.resolveId;
  if (typeof hook !== "function") throw new Error(`Plugin "${plugin.name}" has no resolveId.`);
  return await hook.call({ resolve } as PluginContext, source, importer, {
    kind,
  } as ResolveIdExtraOptions);
}

const PACKAGE_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

describe("createGenerationPackageBoundaryPlugin", () => {
  it("keeps eve imports portable", async () => {
    const plugin = createGenerationPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: PACKAGE_ROOT,
    });
    const resolve: PluginContext["resolve"] = async (source) => {
      if (source === "eve/tools") {
        throw new Error("framework imports should resolve before delegating");
      }
      return { id: join(PACKAGE_ROOT, "dist/src/self-modification/index.js") } as ResolvedId;
    };

    await expect(
      resolveThrough(plugin, resolve, "eve/tools", join(PACKAGE_ROOT, "agent/tools/probe.ts")),
    ).resolves.toEqual({ external: true, id: "eve/tools" });
    for (const specifier of [
      "eve/self-modification",
      "eve/extensions/self-modification/local",
      "eve/extensions/self-modification/remote",
    ]) {
      await expect(
        resolveThrough(plugin, resolve, specifier, join(PACKAGE_ROOT, "agent/extensions/edit.ts")),
      ).resolves.toBeUndefined();
    }
  });

  it("externalizes framework package-private # imports so generation bundles do not inline eve runtime copies", async () => {
    const plugin = createGenerationPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: join(PACKAGE_ROOT, "test/consumer-app"),
    });
    const resolve: PluginContext["resolve"] = async () => {
      throw new Error("package imports should resolve before delegating");
    };

    await expect(
      resolveThrough(
        plugin,
        resolve,
        "#shared/git.js",
        join(PACKAGE_ROOT, "dist/src/self-modification/extension/subagents/modify/agent.js"),
      ),
    ).resolves.toEqual({
      external: true,
      id: normalizeEsmImportSpecifier(join(PACKAGE_ROOT, "dist/src/shared/git.js")),
    });
  });

  it("externalizes framework contract imports to frozen v1 eve/internal/compiled exports in a portable build", async () => {
    const plugin = createGenerationPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: join(PACKAGE_ROOT, "test/consumer-app"),
      portable: true,
    });
    const resolve: PluginContext["resolve"] = async () => {
      throw new Error("package imports should resolve before delegating");
    };
    const importer = join(PACKAGE_ROOT, "dist/src/self-modification/extension/config-schema.js");

    await expect(resolveThrough(plugin, resolve, "zod", importer)).resolves.toEqual({
      external: true,
      id: "eve/internal/compiled/zod/index.js",
    });
    await expect(resolveThrough(plugin, resolve, "@opentelemetry/api", importer)).resolves.toEqual({
      external: true,
      id: "eve/internal/compiled/@opentelemetry/api/index.js",
    });
    await expect(resolveThrough(plugin, resolve, "#shared/git.js", importer)).rejects.toThrow(
      /Cannot compile a portable bundle/,
    );
  });

  it("keeps installed packages external at their resolved path for host bundles", async () => {
    const plugin = createGenerationPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: PACKAGE_ROOT,
      hostBundle: { tracedDependencies: [], externalPackageRoots: new Set() },
    });
    const installedEntry = join(PACKAGE_ROOT, "node_modules/zod/index.js");
    const resolve: PluginContext["resolve"] = async (source) =>
      source === "zod" ? ({ id: installedEntry } as ResolvedId) : null;

    for (const kind of ["import-statement", "dynamic-import"] as const) {
      await expect(
        resolveThrough(plugin, resolve, "zod", join(PACKAGE_ROOT, "agent/tools/probe.ts"), kind),
      ).resolves.toEqual({
        external: true,
        id: normalizeEsmImportSpecifier(installedEntry),
      });
    }
  });

  it("keeps CommonJS require edges inline for host bundles instead of emitting resolved paths", async () => {
    const externalPackageRoots = new Set<string>();
    const plugin = createGenerationPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: PACKAGE_ROOT,
      hostBundle: { tracedDependencies: [], externalPackageRoots },
    });
    const resolve: PluginContext["resolve"] = async () => {
      throw new Error("require-call edges should stay inline without host-bundle resolution");
    };

    await expect(
      resolveThrough(
        plugin,
        resolve,
        "zod",
        join(PACKAGE_ROOT, "node_modules/inlined-cjs/index.cjs"),
        "require-call",
      ),
    ).resolves.toBeUndefined();
    expect([...externalPackageRoots]).toEqual([]);
  });

  it("leaves installed packages to the bundle when Node loads the output directly", async () => {
    const plugin = createGenerationPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: PACKAGE_ROOT,
    });
    const resolve: PluginContext["resolve"] = async () => {
      throw new Error("direct generations should not resolve installed packages");
    };

    await expect(
      resolveThrough(plugin, resolve, "zod", join(PACKAGE_ROOT, "agent/tools/probe.ts")),
    ).resolves.toBeUndefined();
  });

  it("leaves workspace and virtual modules to host bundles", async () => {
    const plugin = createGenerationPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: PACKAGE_ROOT,
      hostBundle: { tracedDependencies: [], externalPackageRoots: new Set() },
    });
    const resolved: Record<string, string> = {
      "@acme/shared": join(PACKAGE_ROOT, "../shared/src/index.ts"),
      "virtual:probe": "\0virtual:probe",
    };
    const resolve: PluginContext["resolve"] = async (source) =>
      resolved[source] === undefined ? null : ({ id: resolved[source] } as ResolvedId);

    for (const specifier of [...Object.keys(resolved), "missing-package"]) {
      await expect(
        resolveThrough(plugin, resolve, specifier, join(PACKAGE_ROOT, "agent/tools/probe.ts")),
      ).resolves.toBeUndefined();
    }
  });

  it("auto-externalizes native .node binary imports", async () => {
    const resolvedAddon = join(PACKAGE_ROOT, "node_modules/@acme/zstd/zstd.linux-x64-gnu.node");
    const resolve: PluginContext["resolve"] = async (source) =>
      source === "./zstd.linux-x64-gnu.node" || source === "@acme/zstd-linux-x64-gnu"
        ? ({ id: resolvedAddon } as ResolvedId)
        : null;
    const directPlugin = createGenerationPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: PACKAGE_ROOT,
    });

    await expect(
      resolveThrough(
        directPlugin,
        resolve,
        "./zstd.linux-x64-gnu.node",
        join(PACKAGE_ROOT, "node_modules/@acme/zstd/index.js"),
        "require-call",
      ),
    ).resolves.toEqual({ external: true, id: resolvedAddon });
    await expect(
      resolveThrough(
        directPlugin,
        resolve,
        "./missing-platform.node",
        join(PACKAGE_ROOT, "node_modules/@acme/zstd/index.js"),
        "require-call",
      ),
    ).resolves.toEqual({ external: true, id: "./missing-platform.node" });
    await expect(
      resolveThrough(
        directPlugin,
        resolve,
        "@acme/zstd/zstd.linux-x64-gnu.node",
        join(PACKAGE_ROOT, "node_modules/@acme/zstd/index.js"),
        "require-call",
      ),
    ).resolves.toEqual({ external: true, id: "@acme/zstd/zstd.linux-x64-gnu.node" });

    const portablePlugin = createGenerationPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: PACKAGE_ROOT,
      portable: true,
    });
    await expect(
      resolveThrough(
        portablePlugin,
        resolve,
        "./zstd.linux-x64-gnu.node",
        join(PACKAGE_ROOT, "node_modules/@acme/zstd/index.js"),
        "require-call",
      ),
    ).resolves.toBeUndefined();
    await expect(
      resolveThrough(
        portablePlugin,
        resolve,
        "@acme/zstd/zstd.linux-x64-gnu.node",
        join(PACKAGE_ROOT, "node_modules/@acme/zstd/index.js"),
        "require-call",
      ),
    ).resolves.toEqual({ external: true, id: "@acme/zstd/zstd.linux-x64-gnu.node" });

    const externalPackageRoots = new Set<string>();
    const hostPlugin = createGenerationPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: PACKAGE_ROOT,
      hostBundle: { tracedDependencies: [], externalPackageRoots },
    });
    await expect(
      resolveThrough(
        hostPlugin,
        resolve,
        "@acme/zstd-linux-x64-gnu",
        join(PACKAGE_ROOT, "agent/tools/probe.ts"),
      ),
    ).resolves.toEqual({
      external: true,
      id: normalizeEsmImportSpecifier(resolvedAddon),
    });
  });

  it("keeps mounted extension package subpaths in the bundle without matching sibling packages", async () => {
    const plugin = createGenerationPackageBoundaryPlugin({
      externalDependencies: ["@acme/review", "@acme/review-other"],
      extensionSpecifiers: new Set(["@acme/review"]),
      packageRoot: PACKAGE_ROOT,
    });
    const resolve: PluginContext["resolve"] = async (source) =>
      ({ id: join(PACKAGE_ROOT, "node_modules", source, "index.mjs") }) as ResolvedId;

    await expect(
      resolveThrough(plugin, resolve, "@acme/review", join(PACKAGE_ROOT, "agent/channels/gh.ts")),
    ).resolves.toBeUndefined();
    await expect(
      resolveThrough(
        plugin,
        resolve,
        "@acme/review/handlers",
        join(PACKAGE_ROOT, "agent/channels/gh.ts"),
      ),
    ).resolves.toBeUndefined();
    await expect(
      resolveThrough(
        plugin,
        resolve,
        "@acme/review-other",
        join(PACKAGE_ROOT, "agent/channels/gh.ts"),
      ),
    ).resolves.toEqual({ external: true, id: "@acme/review-other" });
  });
});

describe("createRuntimeLoaderPackageBoundaryPlugin", () => {
  it("binds eve imports to the executing framework installation", async () => {
    const plugin = createRuntimeLoaderPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: PACKAGE_ROOT,
    });
    const resolve: PluginContext["resolve"] = async () => {
      throw new Error("framework imports should resolve before delegating");
    };

    await expect(
      resolveThrough(
        plugin,
        resolve,
        "eve/tools",
        join(
          PACKAGE_ROOT,
          "dist/src/self-modification/extension/subagents/modify/tools/search_registry.js",
        ),
      ),
    ).resolves.toEqual({
      external: true,
      id: resolvePackageDependencyPath("eve/tools"),
    });
  });

  it("binds eve package imports to the published dist modules", async () => {
    const plugin = createRuntimeLoaderPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: PACKAGE_ROOT,
    });
    const resolve: PluginContext["resolve"] = async () => {
      throw new Error("package imports should resolve before delegating");
    };

    await expect(
      resolveThrough(
        plugin,
        resolve,
        "#shared/git.js",
        join(PACKAGE_ROOT, "dist/src/self-modification/extension/subagents/modify/agent.js"),
      ),
    ).resolves.toEqual({
      external: true,
      id: normalizeEsmImportSpecifier(join(PACKAGE_ROOT, "dist/src/shared/git.js")),
    });
  });

  it.each([
    [
      "C:\\workspace\\app\\node_modules\\external-only\\index.js",
      "file:///C:/workspace/app/node_modules/external-only/index.js",
    ],
    [
      "\\\\server\\share\\app\\node_modules\\external-only\\index.js",
      "file://server/share/app/node_modules/external-only/index.js",
    ],
    [
      "/workspace/app/node_modules/external-only/index.js",
      "/workspace/app/node_modules/external-only/index.js",
    ],
    ["external-only", "external-only"],
  ])("emits resolved external %s as %s", async (resolvedId, expectedId) => {
    const plugin = createRuntimeLoaderPackageBoundaryPlugin({
      externalDependencies: ["external-only"],
      packageRoot: "C:\\workspace\\app",
    });
    const resolve: PluginContext["resolve"] = async () => {
      return { id: resolvedId } as ResolvedId;
    };

    await expect(
      resolveThrough(plugin, resolve, "external-only", "C:\\workspace\\app\\agent\\tools\\ping.ts"),
    ).resolves.toEqual({
      external: true,
      id: expectedId,
    });
  });

  it.each([
    [
      "C:\\workspace\\db\\node_modules\\fake-orm\\index.mjs",
      "import-statement" as const,
      "file:///C:/workspace/db/node_modules/fake-orm/index.mjs",
    ],
    [
      "C:\\workspace\\db\\node_modules\\fake-orm\\index.mjs",
      "require-call" as const,
      process.platform === "win32"
        ? "C:\\workspace\\db\\node_modules\\fake-orm\\index.mjs"
        : "/C:/workspace/db/node_modules/fake-orm/index.mjs",
    ],
  ])(
    "externalizes installed ES module %s (%s) when imported outside the package root",
    async (resolvedId, kind, expectedId) => {
      const plugin = createRuntimeLoaderPackageBoundaryPlugin({
        externalDependencies: [],
        packageRoot: "/workspace/ext",
      });
      const resolve: PluginContext["resolve"] = async () => ({ id: resolvedId }) as ResolvedId;

      await expect(
        resolveThrough(plugin, resolve, "fake-orm", "/workspace/db/src/index.ts", kind),
      ).resolves.toEqual({
        external: true,
        id: expectedId,
      });
    },
  );

  it("externalizes installed CommonJS modules and native .node addons when imported outside the package root", async () => {
    const plugin = createRuntimeLoaderPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: "/workspace/ext",
    });
    const resolved: Record<string, string> = {
      "cjs-pkg": "/workspace/db/node_modules/cjs-pkg/index.cjs",
      "@acme/zstd-linux": "/workspace/db/node_modules/@acme/zstd-linux/zstd.node",
      "./local.node": "/workspace/db/native/local.node",
    };
    const resolve: PluginContext["resolve"] = async (source) =>
      resolved[source] === undefined ? null : ({ id: resolved[source] } as ResolvedId);

    await expect(
      resolveThrough(plugin, resolve, "cjs-pkg", "/workspace/db/src/index.ts", "import-statement"),
    ).resolves.toEqual({
      id: "\0eve-cjs-external:/workspace/db/node_modules/cjs-pkg/index.cjs.proxy",
    });
    await expect(
      resolveThrough(plugin, resolve, "cjs-pkg", "/workspace/db/src/index.ts", "require-call"),
    ).resolves.toEqual({
      external: true,
      id: "/workspace/db/node_modules/cjs-pkg/index.cjs",
    });
    await expect(
      resolveThrough(
        plugin,
        resolve,
        "@acme/zstd-linux",
        "/workspace/db/src/index.ts",
        "require-call",
      ),
    ).resolves.toEqual({
      external: true,
      id: "/workspace/db/node_modules/@acme/zstd-linux/zstd.node",
    });
    await expect(
      resolveThrough(plugin, resolve, "./local.node", "/workspace/db/src/index.ts", "require-call"),
    ).resolves.toEqual({
      external: true,
      id: "/workspace/db/native/local.node",
    });
    await expect(
      resolveThrough(
        plugin,
        resolve,
        "./missing-platform.node",
        "/workspace/db/src/index.ts",
        "require-call",
      ),
    ).resolves.toEqual({
      external: true,
      id: "./missing-platform.node",
    });
  });

  it("leaves workspace, virtual, non-JS, and unresolved packages bundled when imported outside the package root", async () => {
    const plugin = createRuntimeLoaderPackageBoundaryPlugin({
      externalDependencies: [],
      packageRoot: "/workspace/ext",
    });
    const resolved: Record<string, string> = {
      "@acme/shared": "/workspace/shared/src/index.mjs",
      "virtual:probe": "\0virtual:/workspace/db/node_modules/probe/index.mjs",
      "ts-pkg": "/workspace/db/node_modules/ts-pkg/index.ts",
      "json-pkg": "/workspace/db/node_modules/json-pkg/data.json",
    };
    const resolve: PluginContext["resolve"] = async (source) =>
      resolved[source] === undefined ? null : ({ id: resolved[source] } as ResolvedId);

    for (const specifier of [...Object.keys(resolved), "missing-package"]) {
      await expect(
        resolveThrough(plugin, resolve, specifier, "/workspace/db/src/index.ts"),
      ).resolves.toBeUndefined();
    }
  });

  it("keeps mounted extension package subpaths in the bundle without matching sibling packages", async () => {
    const plugin = createRuntimeLoaderPackageBoundaryPlugin({
      externalDependencies: ["@acme/review", "@acme/review-other"],
      extensionSpecifiers: new Set(["@acme/review"]),
      packageRoot: PACKAGE_ROOT,
    });
    const resolve: PluginContext["resolve"] = async (source) =>
      ({ id: join(PACKAGE_ROOT, "node_modules", source, "index.mjs") }) as ResolvedId;

    await expect(
      resolveThrough(plugin, resolve, "@acme/review", join(PACKAGE_ROOT, "agent/channels/gh.ts")),
    ).resolves.toBeUndefined();
    await expect(
      resolveThrough(
        plugin,
        resolve,
        "@acme/review/handlers",
        join(PACKAGE_ROOT, "agent/channels/gh.ts"),
      ),
    ).resolves.toBeUndefined();
    await expect(
      resolveThrough(
        plugin,
        resolve,
        "@acme/review-other",
        join(PACKAGE_ROOT, "agent/channels/gh.ts"),
      ),
    ).resolves.toEqual({
      external: true,
      id: normalizeEsmImportSpecifier(
        join(PACKAGE_ROOT, "node_modules/@acme/review-other/index.mjs"),
      ),
    });
  });
});

describe("collectExtensionBundleSpecifiers", () => {
  it("collects package specifiers, relative mount package names, and programmatic specifiers without widening built-in eve mounts", () => {
    expect([
      ...collectExtensionBundleSpecifiers([
        { packageName: "@acme/review", specifier: "@acme/review" },
        { packageName: "@acme/local", specifier: "../packages/local" },
        { packageName: "eve", specifier: "eve/extensions/code" },
        {
          packageName: "eve",
          programmaticImport: { specifier: "eve/extensions/self-modification/local" },
          specifier: "eve/extensions/self-modification/local",
        },
      ]),
    ]).toEqual([
      "@acme/review",
      "@acme/local",
      "eve/extensions/code",
      "eve/extensions/self-modification/local",
    ]);
  });
});
