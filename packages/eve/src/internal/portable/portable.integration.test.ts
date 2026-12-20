import { mkdir, readFile, rm, stat, symlink, writeFile, cp } from "node:fs/promises";
import { join } from "node:path";

import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import { BUNDLE_FORMAT_VERSION, IncompatibleBundleFormatError } from "#shared/bundle-format.js";
import { compilePortableBundle } from "#internal/portable/portable.js";
import { createFencedTestRuntime as createLocalRuntime } from "#testing/fenced-test-runtime.js";
import { resolveSandboxCacheDirectory } from "#internal/application/paths.js";
import { resolvePackageRoot } from "#internal/application/package.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { resolveRuntimeCompiledArtifactsVersionedCacheKey } from "#compiler/resolve/cache-key.js";
import { createDiskRuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import { loadBundledAgentEntry } from "#compiler/resolve/bundled-artifacts.js";
import { loadCompileMetadata } from "#compiler/resolve/compile-metadata.js";
import { loadSandboxPreparedArtifactsManifest } from "#sandbox/prepared-artifacts.js";
import { resolveLocalProviderTemplateRootPath } from "#sandbox/runtime/bindings/local-provider-utils.js";
import { textStreamResult } from "#testing/scripted-model.js";
import { useTemporaryAppRoots, useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

vi.setConfig({ testTimeout: 60_000 });

const MODEL_GLOBAL = "__evePortableBundleModel";

const agentSource = (extra = "") => `import { defineAgent, defineDynamic } from "eve";

export default defineAgent({
  ${extra}model: defineDynamic(() => ({
    model: (globalThis as Record<string, unknown>).${MODEL_GLOBAL},
    modelContextWindowTokens: 200_000,
  })),
});
`;

const FIXTURE: Readonly<Record<string, string>> = {
  "agent/agent.ts": agentSource(),
  "agent/instructions.md": "You are Ada, a release assistant.\n",
  "agent/tools/lookup.ts": `import { defineTool } from "eve/tools";
import { greeting } from "../../lib/greeting.js";

export default defineTool({
  description: greeting(),
  execute: async () => ({ changes: 3 }),
  inputSchema: { type: "object", properties: {} },
});
`,
  "lib/greeting.ts": 'export const greeting = () => "Look up a change.";\n',
  "agent/subagents/reviewer/agent.ts": agentSource('description: "Reviews a release.",\n  '),
  "agent/subagents/reviewer/instructions.md": "You review releases.\n",
};

const crmExtensionFiles = (root: string): Readonly<Record<string, string>> => ({
  [`${root}/package.json`]: JSON.stringify({
    name: "@acme/crm",
    type: "module",
    eve: { extension: { source: "source", dist: "extension" } },
    exports: { ".": "./extension/extension.mjs" },
  }),
  [`${root}/extension/_manifest.json`]: JSON.stringify({
    kind: "eve-extension",
    formatVersion: 3,
    builtWithEve: "0.0.0",
    contractMajor: 0,
  }),
  [`${root}/extension/extension.mjs`]: [
    'import { defineExtension } from "eve/extension";',
    "const config = { '~standard': { version: 1, vendor: 'test', validate: value => ({ value }) } };",
    "export default defineExtension({ config });",
  ].join("\n"),
  [`${root}/extension/tools/account.mjs`]: [
    'import ext from "@acme/crm";',
    "export default { description: ext.config.account, inputSchema: {}, execute: () => ext.config.account };",
  ].join("\n"),
});

describe("compilePortableBundle", () => {
  const createAppRoot = useTemporaryAppRoots();
  const createDirectory = useTemporaryDirectories();

  async function compileFixture() {
    const app = await createAppRoot("eve-portable-bundle-", { files: FIXTURE });
    const outDir = await createDirectory("eve-portable-bundle-out-");
    const bundle = await compilePortableBundle({ startPath: app.appRoot, outDir });
    return { app, bundle, outDir };
  }

  async function relocate(outDir: string): Promise<string> {
    const target = await createDirectory("eve-portable-bundle-run-");
    await mkdir(join(target, "node_modules"), { recursive: true });
    await symlink(resolvePackageRoot(), join(target, "node_modules", "eve"), "junction");
    await cp(join(outDir, ".eve"), join(target, ".eve"), { recursive: true });
    await writeFile(join(target, "package.json"), '{"name":"relocated","type":"module"}\n');
    return target;
  }

  it("runs from a directory other than the one it was compiled in, after the original is deleted", async () => {
    const { app, bundle, outDir } = await compileFixture();
    expect(bundle.bundleFormatVersion).toBe(BUNDLE_FORMAT_VERSION);
    const runRoot = await relocate(outDir);
    await rm(app.appRoot, { force: true, recursive: true });

    const requests: string[][] = [];
    (globalThis as Record<string, unknown>)[MODEL_GLOBAL] = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options) => {
          requests.push((options.tools ?? []).map((tool) => tool.name));
          return textStreamResult("Three changes.");
        },
        modelId: "portable",
        provider: "eve-test",
      }),
    );
    const runtime = createLocalRuntime({
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(runRoot),
    });
    try {
      const alice = createChannelAddress({
        adapter: { kind: "http" },
        channelName: "http",
        continuationToken: "alice",
        runtime,
      });
      await (await alice.send("What's in the release?", { auth: null })).result();
    } finally {
      delete (globalThis as Record<string, unknown>)[MODEL_GLOBAL];
      await runtime.dispose();
    }

    expect(requests).toHaveLength(1);
    expect(requests[0]).toEqual(expect.arrayContaining(["lookup", "reviewer"]));
  });

  it("writes no host-local path or file URL into the bundle", async () => {
    const { app, outDir } = await compileFixture();
    const compileDirectory = join(outDir, ".eve", "compile");
    for (const name of [
      "agent-entry.mjs",
      "compile-metadata.json",
      "sandbox-prepared-artifacts.json",
    ]) {
      const text = await readFile(join(compileDirectory, name), "utf8");
      expect(text).not.toContain(app.appRoot);
      expect(text).not.toContain(resolvePackageRoot());
      expect(text).not.toContain("file://");
      expect(text).not.toContain("/.pnpm/");
    }
  });

  it("compiles and loads an app that mounts an installed extension, with no extension path in the bundle", async () => {
    const app = await createAppRoot("eve-portable-extension-", {
      files: {
        ...FIXTURE,
        "agent/extensions/crm.mjs":
          'import ext from "@acme/crm"; export default ext({ account: "one" });',
        ...crmExtensionFiles("node_modules/@acme/crm"),
      },
    });
    const outDir = await createDirectory("eve-portable-extension-out-");
    await compilePortableBundle({ startPath: app.appRoot, outDir, prewarmSandboxes: false });
    const compileDirectory = join(outDir, ".eve", "compile");
    const entry = await readFile(join(compileDirectory, "agent-entry.mjs"), "utf8");
    expect(entry).toContain('"sourceRoot": "eve-app-root:node_modules/@acme/crm/extension"');
    expect(entry).toContain('"mountSourcePath": "eve-app-root:agent/extensions/crm.mjs"');
    for (const name of ["agent-entry.mjs", "compile-metadata.json"]) {
      const text = await readFile(join(compileDirectory, name), "utf8");
      expect(text).not.toContain(app.appRoot);
      expect(text).not.toContain(resolvePackageRoot());
    }
  });

  it("compiles an app whose mounted extension is installed outside the app root", async () => {
    const workspaceRoot = await createDirectory("eve-portable-hoisted-");
    const appRoot = join(workspaceRoot, "agents", "bot");
    const files: Record<string, string> = {
      ...FIXTURE,
      "package.json": JSON.stringify({ name: "bot", type: "module" }),
      "agent/extensions/crm.mjs":
        'import ext from "@acme/crm"; export default ext({ account: "one" });',
    };
    for (const [relativePath, contents] of Object.entries(files)) {
      await mkdir(join(appRoot, relativePath, ".."), { recursive: true });
      await writeFile(join(appRoot, relativePath), contents, "utf8");
    }
    for (const [relativePath, contents] of Object.entries(
      crmExtensionFiles("node_modules/@acme/crm"),
    )) {
      await mkdir(join(workspaceRoot, relativePath, ".."), { recursive: true });
      await writeFile(join(workspaceRoot, relativePath), contents, "utf8");
    }
    await symlink(resolvePackageRoot(), join(workspaceRoot, "node_modules", "eve"), "junction");
    const outDir = await createDirectory("eve-portable-hoisted-out-");
    await compilePortableBundle({ startPath: appRoot, outDir, prewarmSandboxes: false });
    for (const name of ["agent-entry.mjs", "compile-metadata.json"]) {
      const text = await readFile(join(outDir, ".eve", "compile", name), "utf8");
      expect(text).not.toContain(workspaceRoot);
      expect(text).not.toContain(resolvePackageRoot());
    }
  });

  it("compiles an app that mounts a shipped eve extension with no eve path in the bundle", async () => {
    const app = await createAppRoot("eve-portable-shipped-extension-", {
      files: {
        ...FIXTURE,
        "agent/extensions/git.ts": 'import git from "eve/extensions/git"; export default git({});',
      },
    });
    const outDir = await createDirectory("eve-portable-shipped-extension-out-");
    await compilePortableBundle({ startPath: app.appRoot, outDir, prewarmSandboxes: false });
    const entry = await readFile(join(outDir, ".eve", "compile", "agent-entry.mjs"), "utf8");
    expect(entry).toContain('"specifier": "eve/extensions/git"');
    expect(entry).not.toContain(resolvePackageRoot());
    expect(entry).not.toContain(app.appRoot);
  });

  it("refuses an output directory that reaches the app's own compile directory through a symlink", async () => {
    const app = await createAppRoot("eve-portable-alias-", { files: FIXTURE });
    const linkParent = await createDirectory("eve-portable-alias-link-");
    const alias = join(linkParent, "app");
    await symlink(app.appRoot, alias, "dir");

    await expect(
      compilePortableBundle({ startPath: app.appRoot, outDir: alias, prewarmSandboxes: false }),
    ).rejects.toThrow(/must not resolve to the app's own \.eve\/compile/u);
    await expect(
      compilePortableBundle({
        startPath: app.appRoot,
        outDir: join(alias, "."),
        prewarmSandboxes: false,
      }),
    ).rejects.toThrow(/must not resolve/u);
    expect((await stat(join(app.appRoot, ".eve", "compile", "agent-entry.mjs"))).isFile()).toBe(
      true,
    );
  });

  it("carries the prepared just-bash sandbox templates into the bundle", async () => {
    const app = await createAppRoot("eve-portable-sandbox-", {
      files: {
        ...FIXTURE,
        "agent/sandbox/sandbox.ts": `import { defineSandbox } from "eve/sandbox";
import { JustBashSandbox } from "eve/sandbox/just-bash";

export const environment = JustBashSandbox.environment();

export default defineSandbox(async () => environment.open());
`,
        "agent/sandbox/workspace/shared.txt": "shared-workspace-content\n",
      },
    });
    const outDir = await createDirectory("eve-portable-sandbox-out-");
    await compilePortableBundle({ startPath: app.appRoot, outDir, prewarmSandboxes: true });

    const manifest = await loadSandboxPreparedArtifactsManifest(
      createDiskRuntimeCompiledArtifactsSource(outDir),
    );
    const templateKeys = (manifest?.entries ?? [])
      .filter((entry) => entry.providerName === "just-bash")
      .map((entry) => (entry.artifact as { templateKey: string }).templateKey);
    expect(templateKeys.length).toBeGreaterThan(0);
    for (const templateKey of templateKeys) {
      const templateRoot = resolveLocalProviderTemplateRootPath(
        resolveSandboxCacheDirectory(outDir),
        "just-bash",
        templateKey,
      );
      expect((await stat(templateRoot)).isDirectory()).toBe(true);
    }
  });

  it("rejects a bundle written by another format version", async () => {
    const { outDir } = await compileFixture();
    const runRoot = await relocate(outDir);
    const source = createDiskRuntimeCompiledArtifactsSource(runRoot);
    const metadataPath = join(runRoot, ".eve", "compile", "compile-metadata.json");
    const metadata = JSON.parse(await readFile(metadataPath, "utf8")) as Record<string, unknown>;
    await writeFile(metadataPath, JSON.stringify({ ...metadata, bundleFormatVersion: 99 }));
    await expect(loadCompileMetadata({ compiledArtifactsSource: source })).rejects.toBeInstanceOf(
      IncompatibleBundleFormatError,
    );
    await expect(resolveRuntimeCompiledArtifactsVersionedCacheKey(source)).rejects.toBeInstanceOf(
      IncompatibleBundleFormatError,
    );

    const entryPath = join(runRoot, ".eve", "compile", "agent-entry.mjs");
    const entry = await readFile(entryPath, "utf8");
    await writeFile(
      entryPath,
      entry.replace(/const bundleFormatVersion = \d+;/u, "const bundleFormatVersion = 99;"),
    );
    await expect(loadBundledAgentEntry({ compiledArtifactsSource: source })).rejects.toBeInstanceOf(
      IncompatibleBundleFormatError,
    );
  });
});
