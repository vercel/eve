import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION,
  EXTENSION_COMPATIBILITY_MANIFEST_KIND,
  EXTENSION_DISTRIBUTION_CONTRACT_MAJOR,
} from "#compiler/extension-compatibility.js";
import {
  locateExtensionMount,
  locateExtensionMountPackage,
  mountNamespace,
} from "#discover/extensions.js";
import { createModuleSourceRef } from "#discover/manifest.js";
import { createMemoryProjectSource } from "#discover/project-source.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";

describe("mountNamespace", () => {
  it("derives the namespace from the mount filename", () => {
    expect(mountNamespace("extensions/crm.ts")).toBe("crm");
    expect(mountNamespace("extensions/toolkit.mts")).toBe("toolkit");
  });
});

describe("locateExtensionMountPackage", () => {
  it("resolves a package-local built-in extension without a compatibility manifest", async () => {
    const appRoot = "/repo/apps/agent";
    const agentRoot = `${appRoot}/agent`;
    const packageRoot = `${appRoot}/node_modules/eve`;
    const source = createMemoryProjectSource({
      files: {
        [`${agentRoot}/extensions/selfmod.ts`]:
          'export { default } from "eve/extensions/self-modification/local";\n',
        [`${packageRoot}/package.json`]: JSON.stringify({
          name: "eve",
          eve: {
            builtInExtensions: {
              "./extensions/self-modification/local": {
                dist: "dist/src/self-modification/extension",
              },
            },
          },
        }),
      },
    });

    const result = await locateExtensionMount({
      source,
      agentRoot,
      appRoot,
      mount: createModuleSourceRef({ logicalPath: "extensions/selfmod.ts" }),
      namespace: "selfmod",
    });

    expect(result.diagnostics).toEqual([]);
    expect(result.location).toMatchObject({
      packageName: "eve",
      packageRoot,
      sourceRoot: `${packageRoot}/dist/src/self-modification/extension`,
      specifier: "eve/extensions/self-modification/local",
    });
  });

  it("resolves a built-in extension mounted from inside the eve package by self-reference", async () => {
    const packageRoot = "/repo/packages/eve";
    const agentRoot = `${packageRoot}/src/example/extension`;
    const source = createMemoryProjectSource({
      files: {
        [`${agentRoot}/subagents/coder/extensions/code.ts`]:
          'import code from "eve/extensions/code";\nexport default code({});\n',
        [`${packageRoot}/package.json`]: JSON.stringify({
          name: "eve",
          eve: {
            builtInExtensions: {
              "./extensions/code": { dist: "dist/src/extensions/code/extension" },
            },
          },
        }),
      },
    });

    const result = await locateExtensionMount({
      source,
      agentRoot: `${agentRoot}/subagents/coder`,
      appRoot: packageRoot,
      mount: createModuleSourceRef({ logicalPath: "extensions/code.ts" }),
      namespace: "code",
    });

    expect(result.diagnostics).toEqual([]);
    expect(result.location).toMatchObject({
      packageRoot,
      sourceRoot: `${packageRoot}/dist/src/extensions/code/extension`,
    });
  });

  it("resolves source and dist roots before the distribution exists", async () => {
    const appRoot = "/repo/apps/agent";
    const agentRoot = `${appRoot}/agent`;
    const packageRoot = `${appRoot}/node_modules/@acme/crm`;
    const source = createMemoryProjectSource({
      files: {
        [`${agentRoot}/extensions/crm.ts`]: 'export { default } from "@acme/crm";\n',
        [`${packageRoot}/package.json`]: JSON.stringify({
          name: "@acme/crm",
          eve: { extension: { source: "extension", dist: "dist/extension" } },
        }),
      },
    });

    const result = await locateExtensionMountPackage({
      source,
      agentRoot,
      appRoot,
      mount: createModuleSourceRef({ logicalPath: "extensions/crm.ts" }),
      namespace: "crm",
    });

    expect(result.diagnostics).toEqual([]);
    expect(result.location).toMatchObject({
      authoredSourceRoot: `${packageRoot}/extension`,
      distRoot: `${packageRoot}/dist/extension`,
      packageName: "@acme/crm",
      packageRoot,
      specifier: "@acme/crm",
    });
  });

  it("omits uninstalled optional external dependencies while keeping required and installed ones", async () => {
    const appRoot = "/repo/apps/agent";
    const agentRoot = `${appRoot}/agent`;
    const packageRoot = `${appRoot}/node_modules/@acme/adapter`;
    const source = createMemoryProjectSource({
      files: {
        [`${agentRoot}/extensions/adapter.ts`]: 'export { default } from "@acme/adapter";\n',
        [`${packageRoot}/package.json`]: JSON.stringify({
          name: "@acme/adapter",
          dependencies: {
            "@acme/required": "1.0.0",
            "@acme/optional-overriding-dep": "1.0.0",
            "@acme/dep-and-optional-peer": "1.0.0",
          },
          optionalDependencies: {
            "@acme/optional-installed": "1.0.0",
            "@acme/optional-missing": "1.0.0",
            "@acme/optional-overriding-dep": "1.0.0",
            "@acme/optional-and-required-peer": "1.0.0",
          },
          peerDependencies: {
            "@acme/required-peer": "^1.0.0",
            "@acme/optional-peer-installed": "^1.0.0",
            "@acme/optional-peer-missing": "^1.0.0",
            "@acme/dep-and-optional-peer": "^1.0.0",
            "@acme/optional-and-required-peer": "^1.0.0",
          },
          peerDependenciesMeta: {
            "@acme/optional-peer-installed": { optional: true },
            "@acme/optional-peer-missing": { optional: true },
            "@acme/dep-and-optional-peer": { optional: true },
          },
          eve: { extension: { dist: "dist/extension" } },
        }),
        [`${packageRoot}/dist/extension/_manifest.json`]: JSON.stringify({
          kind: EXTENSION_COMPATIBILITY_MANIFEST_KIND,
          formatVersion: EXTENSION_COMPATIBILITY_MANIFEST_FORMAT_VERSION,
          builtWithEve: resolveInstalledPackageInfo().version,
          contractMajor: EXTENSION_DISTRIBUTION_CONTRACT_MAJOR,
          build: {
            externalDependencies: [
              "@acme/required",
              "@acme/required-peer",
              "@acme/optional-installed",
              "@acme/optional-missing",
              "@acme/optional-peer-installed",
              "@acme/optional-peer-missing",
              "@acme/optional-overriding-dep",
              "@acme/dep-and-optional-peer",
              "@acme/optional-and-required-peer",
            ],
          },
        }),
        [`${packageRoot}/node_modules/@acme/optional-installed/package.json`]: JSON.stringify({
          name: "@acme/optional-installed",
          version: "1.0.0",
        }),
        [`${appRoot}/node_modules/@acme/optional-peer-installed/package.json`]: JSON.stringify({
          name: "@acme/optional-peer-installed",
          version: "1.0.0",
        }),
      },
    });

    const result = await locateExtensionMount({
      source,
      agentRoot,
      appRoot,
      mount: createModuleSourceRef({ logicalPath: "extensions/adapter.ts" }),
      namespace: "adapter",
    });

    expect(result.diagnostics).toEqual([]);
    expect(result.location?.externalDependencies).toEqual([
      "@acme/required",
      "@acme/required-peer",
      "@acme/optional-installed",
      "@acme/optional-peer-installed",
      "@acme/dep-and-optional-peer",
      "@acme/optional-and-required-peer",
    ]);
  });

  it.each([
    { specifier: "@acme/crm/mounts/b", packageName: "@acme/crm" },
    { specifier: "ext-a/mounts/b", packageName: "ext-a" },
  ])(
    "rejects undeclared bare package subpath $specifier instead of mounting the package root",
    async ({ specifier, packageName }) => {
      const appRoot = "/repo/apps/agent";
      const agentRoot = `${appRoot}/agent`;
      const packageRoot = `${appRoot}/node_modules/${packageName}`;
      const source = createMemoryProjectSource({
        files: {
          [`${agentRoot}/extensions/viasub.ts`]: `export { default } from "${specifier}";\n`,
          [`${packageRoot}/package.json`]: JSON.stringify({
            name: packageName,
            eve: { extension: { source: "extension", dist: "dist/extension" } },
          }),
        },
      });

      const result = await locateExtensionMountPackage({
        source,
        agentRoot,
        appRoot,
        mount: createModuleSourceRef({ logicalPath: "extensions/viasub.ts" }),
        namespace: "viasub",
      });

      expect(result.location).toBeUndefined();
      expect(result.diagnostics).toEqual([
        expect.objectContaining({
          code: "discover/extension-mount-subpath-unsupported",
          severity: "error",
          sourcePath: join(agentRoot, "extensions/viasub.ts"),
          message: expect.stringContaining(specifier),
        }),
      ]);
      expect(result.diagnostics[0]?.message).toContain(`package "${packageName}"`);
      expect(result.diagnostics[0]?.message).not.toContain(`from "${packageName}"`);
    },
  );

  it.each([
    { label: "relative", specifier: "../../../../packages/crm" },
    { label: "absolute", specifier: "/repo/packages/crm" },
  ])("resolves a $label package-directory mount", async ({ specifier }) => {
    const appRoot = resolve("/repo/apps/agent");
    const agentRoot = join(appRoot, "agent");
    const packageRoot = resolve("/repo/packages/crm");
    const source = createMemoryProjectSource({
      files: {
        [join(agentRoot, "extensions/crm.ts")]:
          `export { default } from ${JSON.stringify(specifier)};\n`,
        [join(packageRoot, "package.json")]: JSON.stringify({
          name: "@acme/crm",
          eve: { extension: { source: "extension", dist: "dist/extension" } },
        }),
      },
    });

    const result = await locateExtensionMountPackage({
      source,
      agentRoot,
      appRoot,
      mount: createModuleSourceRef({ logicalPath: "extensions/crm.ts" }),
      namespace: "crm",
    });

    expect(result.diagnostics).toEqual([]);
    expect(result.location).toMatchObject({
      authoredSourceRoot: resolve(packageRoot, "extension"),
      distRoot: resolve(packageRoot, "dist/extension"),
      packageName: "@acme/crm",
      packageRoot,
      specifier,
    });
  });

  it("keeps the non-extension package error for a subpath of a non-extension package", async () => {
    const appRoot = "/repo/apps/agent";
    const agentRoot = `${appRoot}/agent`;
    const packageRoot = `${appRoot}/node_modules/helper`;
    const source = createMemoryProjectSource({
      files: {
        [`${agentRoot}/extensions/viasub.ts`]: 'export { default } from "helper/mounts/b";\n',
        [`${packageRoot}/package.json`]: JSON.stringify({ name: "helper" }),
      },
    });

    const result = await locateExtensionMountPackage({
      source,
      agentRoot,
      appRoot,
      mount: createModuleSourceRef({ logicalPath: "extensions/viasub.ts" }),
      namespace: "viasub",
    });

    expect(result.location).toBeUndefined();
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "discover/extension-package-invalid",
        severity: "error",
        sourcePath: resolve(packageRoot, "package.json"),
      }),
    ]);
  });
});
