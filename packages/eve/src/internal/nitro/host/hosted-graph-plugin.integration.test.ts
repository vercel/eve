import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { resolvePackageExportPath, resolvePackageRoot } from "#internal/application/package.js";
import { buildSingleRolldownChunk } from "#internal/bundler/rolldown.js";
import type { ExternalsPolicy } from "#internal/nitro/host/externals-policy.js";
import { createHostedGraphPlugin } from "#internal/nitro/host/hosted-graph-plugin.js";
import { bundleThroughPlugins } from "#testing/rolldown-plugin-harness.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const createDirectory = useTemporaryDirectories();

const APP_ROOT = join("/app");

const NO_EXTERNALS: ExternalsPolicy = {
  checkedExternals: [],
  pruneSandboxProviders: false,
  traceDeps: [],
  untracedExternals: [],
};

function checkingPlugin(externalDependencies: readonly string[]) {
  return createHostedGraphPlugin({
    appRoot: APP_ROOT,
    externals: { ...NO_EXTERNALS, checkedExternals: externalDependencies },
  });
}

async function writePackage(packageDir: string, input: { readonly withClient: boolean }) {
  await mkdir(join(packageDir, "lib"), { recursive: true });
  await writeFile(join(packageDir, "index.js"), "export default {};\n");
  await writeFile(join(packageDir, "lib", "client.js"), "export default {};\n");
  const exports = input.withClient
    ? { ".": "./index.js", "./lib/client": "./lib/client.js" }
    : { ".": "./index.js" };
  await writeFile(join(packageDir, "package.json"), JSON.stringify({ exports, name: "pg" }));
}

async function checkOutput(input: {
  readonly installAt: "server" | "above" | "linked" | "nowhere";
  readonly withClient?: boolean;
}) {
  const root = await createDirectory("eve-external-output-check-");
  const serverDir = join(root, "server");
  await mkdir(join(serverDir, "_chunks"), { recursive: true });
  const withClient = input.withClient ?? true;
  if (input.installAt === "server") {
    await writePackage(join(serverDir, "node_modules", "pg"), { withClient });
  }
  if (input.installAt === "above") {
    await writePackage(join(root, "node_modules", "pg"), { withClient });
  }
  if (input.installAt === "linked") {
    await writePackage(join(root, "store", "pg"), { withClient });
    await mkdir(join(serverDir, "node_modules"), { recursive: true });
    await symlink(join(root, "store", "pg"), join(serverDir, "node_modules", "pg"), "junction");
  }

  const plugin = checkingPlugin(["pg"]);
  await plugin.writeBundle?.(
    { dir: serverDir },
    {
      "_chunks/db.mjs": {
        code: "",
        dynamicImports: [],
        fileName: "_chunks/db.mjs",
        imports: ["pg/lib/client"],
        type: "chunk",
      },
      "index.mjs": {
        code: "",
        dynamicImports: ["pg"],
        fileName: "index.mjs",
        imports: ["_chunks/db.mjs", "zod"],
        type: "chunk",
      },
    },
  );
}

async function checkInstalledPackage(files: Readonly<Record<string, string>>) {
  const serverDir = join(await createDirectory("eve-external-output-check-"), "server");
  const packageDir = join(serverDir, "node_modules", "pg");
  await mkdir(packageDir, { recursive: true });
  for (const [path, contents] of Object.entries(files)) {
    await writeFile(join(packageDir, path), contents);
  }
  await checkingPlugin(["pg"]).writeBundle?.(
    { dir: serverDir },
    {
      "index.mjs": {
        code: "",
        dynamicImports: [],
        fileName: "index.mjs",
        imports: ["pg"],
        type: "chunk",
      },
    },
  );
  return readdir(serverDir, { recursive: true });
}

const missing = (specifier: string, chunk: string) =>
  `"${specifier}" is listed in build.externalDependencies and imported by the hosted bundle (${chunk}), but the build output cannot resolve it. Add "pg" to the dependencies in ${join(APP_ROOT, "package.json")}.`;

describe("hosted graph output check", () => {
  it("accepts a configured external the output resolves", async () => {
    await expect(checkOutput({ installAt: "server" })).resolves.toBeUndefined();
  });

  it("rejects a configured external the output does not contain", async () => {
    await expect(checkOutput({ installAt: "nowhere" })).rejects.toThrow(
      missing("pg/lib/client", "_chunks/db.mjs"),
    );
  });

  it("rejects a package that only resolves from above the output", async () => {
    await expect(checkOutput({ installAt: "above" })).rejects.toThrow(
      missing("pg/lib/client", "_chunks/db.mjs"),
    );
  });

  it("rejects a package linked into the output from outside it", async () => {
    await expect(checkOutput({ installAt: "linked" })).rejects.toThrow(
      missing("pg/lib/client", "_chunks/db.mjs"),
    );
  });

  it("rejects an imported subpath the packaged version does not export", async () => {
    await expect(checkOutput({ installAt: "server", withClient: false })).rejects.toThrow(
      missing("pg/lib/client", "_chunks/db.mjs"),
    );
  });

  it("rejects a legacy main that only resolves by adding an extension Node does not try", async () => {
    await expect(
      checkInstalledPackage({
        "index.mjs": "export default {};\n",
        "package.json": JSON.stringify({ main: "./index", name: "pg" }),
      }),
    ).rejects.toThrow(missing("pg", "index.mjs"));
  });

  it("accepts a legacy main that names its file", async () => {
    await expect(
      checkInstalledPackage({
        "index.mjs": "export default {};\n",
        "package.json": JSON.stringify({ main: "./index.mjs", name: "pg" }),
      }),
    ).resolves.not.toContainEqual(expect.stringContaining(".eve-resolve-"));
  });

  it("rejects an exports target the output does not contain", async () => {
    await expect(
      checkInstalledPackage({
        "package.json": JSON.stringify({ exports: "./index.js", name: "pg" }),
      }),
    ).rejects.toThrow(missing("pg", "index.mjs"));
  });
});

function hostedGraph(externals: Partial<ExternalsPolicy>) {
  return createHostedGraphPlugin({
    appRoot: APP_ROOT,
    externals: { ...NO_EXTERNALS, ...externals },
  });
}

async function bundleImport(
  plugin: ReturnType<typeof hostedGraph>,
  specifier: string,
): Promise<string> {
  return await bundleThroughPlugins({ plugins: [plugin], reexports: [specifier] });
}

describe("hosted graph substitutions", () => {
  it("stubs development-only sandbox preparation and its engine installer", async () => {
    const plugin = hostedGraph({});

    for (const specifier of [
      "/repo/packages/eve/dist/src/runtime/sandbox/development-lazy-prewarm.js",
      "/repo/packages/eve/src/runtime/sandbox/development-lazy-prewarm.ts?query",
      "#runtime/sandbox/development-lazy-prewarm.js",
    ]) {
      expect(await bundleImport(plugin, specifier), specifier).toContain(
        "async function ensureDevelopmentSandboxesPrepared() {}",
      );
    }
    for (const specifier of [
      "/repo/packages/eve/dist/src/internal/application/optional-package-install.js",
      "#internal/application/optional-package-install.js",
    ]) {
      expect(await bundleImport(plugin, specifier), specifier).toContain(
        "loadOptionalEnginePackage = pruned",
      );
    }
  });

  it.each(["docker.ts", "host.ts", "just-bash.ts", "local.js", "local.ts"])(
    "stubs the local sandbox binding %s with every export of the local facade",
    async (fileName) => {
      const code = await bundleImport(
        hostedGraph({ pruneSandboxProviders: true }),
        `/repo/packages/eve/dist/src/sandbox/runtime/bindings/${fileName}`,
      );

      expect(code).toContain("isLinuxDockerDaemonAvailableSync = () => false");
      expect(code).toContain("stopDevelopmentSandboxResources = pruned");
    },
  );

  it.each([
    ["docker.ts", "DockerSandbox"],
    ["host.ts", "HostSandbox"],
  ] as const)("stubs local sandbox provider constructor %s reached by path", async (file, name) => {
    expect(
      await bundleImport(
        hostedGraph({ pruneSandboxProviders: true }),
        `/repo/packages/eve/src/sandbox/providers/${file}`,
      ),
    ).toContain(name);
  });

  it("keeps unconfigured optional engines as plain externals and leaves other packages alone", async () => {
    const code = await bundleThroughPlugins({
      imports: ["just-bash", "just-bash/browser", "zod"],
      plugins: [hostedGraph({ untracedExternals: ["just-bash"] })],
    });

    expect(code).toContain('import "just-bash";');
    expect(code).toContain('import "unresolved:just-bash/browser";');
    expect(code).toContain('import "unresolved:zod";');
  });

  it("stubs eve's own Rolldown import in production and leaves other importers alone", async () => {
    const eveModule = join(resolvePackageRoot(), "src", "internal", "bundler", "probe.js");
    const appModule = join(APP_ROOT, "agent", "tools", "probe.js");
    const lazyRolldown = (name: string) =>
      `export const ${name} = () => import("rolldown/parseAst");\n`;

    const code = await bundleThroughPlugins({
      files: { [appModule]: lazyRolldown("loadForApp"), [eveModule]: lazyRolldown("loadForEve") },
      plugins: [hostedGraph({})],
      reexports: [eveModule, appModule],
    });

    expect(code).toContain("Rolldown is not part of hosted eve servers");
    expect(code).toContain('import("unresolved:rolldown/parseAst")');
  });

  it.each(["nitro/storage", "nitro/kv", "nitro/database"])(
    "rejects %s, which would make Nitro install a storage or database driver",
    async (specifier) => {
      await expect(bundleImport(hostedGraph({}), specifier)).rejects.toThrow(
        `"${specifier}" is not available in eve agents`,
      );
    },
  );

  it("only prunes local sandbox providers when the policy enables it", async () => {
    const plugin = hostedGraph({ untracedExternals: ["just-bash"] });

    expect(
      await bundleImport(plugin, "/repo/packages/eve/dist/src/sandbox/runtime/bindings/local.js"),
    ).not.toContain("isLinuxDockerDaemonAvailableSync");
  });

  it("fails a production host build when a chunk leaves an external eve package import, while allowing nested node_modules", async () => {
    const appModule = join(APP_ROOT, "agent", "tools", "probe.js");
    const packageRoot = resolvePackageRoot();
    const internalFileUrl = pathToFileURL(
      join(packageRoot, "dist", "src", "sandbox", "runtime", "internal-shell.js"),
    ).href;
    const nestedDepUrl = pathToFileURL(join(packageRoot, "node_modules", "dep", "index.js")).href;
    const externalize = (target: string) => ({
      name: "test:externalize",
      resolveId: {
        order: "pre" as const,
        handler(source: string) {
          return source === target ? { external: true, id: target } : null;
        },
      },
    });
    const runWithExternal = (target: string) =>
      bundleThroughPlugins({
        files: {
          [appModule]: `export * from ${JSON.stringify(target)};\n`,
        },
        plugins: [externalize(target), hostedGraph({})],
        reexports: [appModule],
      });

    await expect(runWithExternal("eve/sandbox/host")).rejects.toThrow(
      /Production host left 1 external eve package import\(s\) that must be bundled:[\s\S]*-> eve\/sandbox\/host/u,
    );
    await expect(runWithExternal("nitro:traced/0/eve/sandbox/host")).rejects.toThrow(
      /Production host left 1 external eve package import\(s\) that must be bundled:[\s\S]*-> nitro:traced\/0\/eve\/sandbox\/host/u,
    );
    await expect(runWithExternal(internalFileUrl)).rejects.toThrow(
      /Production host left 1 external eve package import\(s\) that must be bundled:[\s\S]*internal-shell\.js/u,
    );
    await expect(runWithExternal(nestedDepUrl)).resolves.toContain(JSON.stringify(nestedDepUrl));
    const workflowExportPath = resolvePackageExportPath("eve/tools/workflow")!;
    await expect(
      bundleThroughPlugins({
        files: {
          [appModule]: 'export { workflow } from "eve/tools/workflow";\n',
          [workflowExportPath]: 'export const workflow = "resolved-eve-export";\n',
        },
        plugins: [hostedGraph({})],
        reexports: [appModule],
      }),
    ).resolves.toContain("resolved-eve-export");
  });

  it("redirects compiled @opentelemetry/api to a compatible app install and skips absent or major-2 installs", async () => {
    const bundleWithAppOtel = async (version: string | undefined) => {
      const appRoot = await createDirectory("eve-hosted-graph-otel-");
      await writeFile(join(appRoot, "package.json"), JSON.stringify({ name: "app" }));
      if (version !== undefined) {
        const apiDir = join(appRoot, "node_modules", "@opentelemetry", "api");
        await mkdir(join(apiDir, "build", "esm"), { recursive: true });
        await mkdir(join(apiDir, "build", "src"), { recursive: true });
        await writeFile(
          join(apiDir, "package.json"),
          JSON.stringify({
            name: "@opentelemetry/api",
            version,
            main: "build/src/index.js",
            module: "build/esm/index.js",
            exports: {
              ".": {
                module: "./build/esm/index.js",
                default: "./build/src/index.js",
              },
            },
          }),
        );
        await writeFile(
          join(apiDir, "build", "esm", "index.js"),
          `export const marker = ${JSON.stringify(`peer-esm-${version}`)};\n`,
        );
        await writeFile(
          join(apiDir, "build", "src", "index.js"),
          `module.exports = { marker: ${JSON.stringify(`peer-cjs-${version}`)} };\n`,
        );
      }
      const entry = join(appRoot, "entry.js");
      await writeFile(entry, 'export { marker } from "#compiled/@opentelemetry/api/index.js";\n');
      const fallback = {
        name: "test:fallback",
        resolveId(source: string) {
          return source === "#compiled/@opentelemetry/api/index.js" ? "\0vendored-otel-api" : null;
        },
        load(id: string) {
          return id === "\0vendored-otel-api" ? 'export const marker = "vendored-1.9.1";\n' : null;
        },
      };
      const chunk = await buildSingleRolldownChunk("hosted-graph otel peer test", {
        input: entry,
        output: { comments: false, format: "esm" },
        platform: "node",
        plugins: [
          createHostedGraphPlugin({
            appRoot,
            authoredPackageRoot: appRoot,
            externals: NO_EXTERNALS,
          }),
          fallback,
        ],
      });
      return chunk.code;
    };

    expect(await bundleWithAppOtel("1.10.0")).toContain("peer-esm-1.10.0");
    expect(await bundleWithAppOtel(undefined)).toContain("vendored-1.9.1");
    expect(await bundleWithAppOtel("2.0.0")).toContain("vendored-1.9.1");
  });

  it("uses the slim undici facade for internal eve imports without altering app imports", async () => {
    const appRoot = await createDirectory("eve-hosted-graph-undici-");
    const eveRoot = resolvePackageRoot();
    const internalEntry = join(eveRoot, "src", "execution", "__virtual_undici_test.js");
    const appEntry = join(appRoot, "app-undici.js");
    const virtualEntries = {
      name: "test:virtual-undici-entries",
      resolveId(source: string) {
        if (source === internalEntry || source === appEntry) return source;
        if (source === "undici") return "\0app-full-undici";
        return null;
      },
      load(id: string) {
        if (id === internalEntry)
          return 'export { Agent, Dispatcher1Wrapper, fetch } from "undici";\n';
        if (id === appEntry) return 'export { MockAgent } from "undici";\n';
        if (id === "\0app-full-undici") return 'export const MockAgent = "app-undici-mock";\n';
        return null;
      },
    };

    const internalChunk = await buildSingleRolldownChunk("hosted-graph internal undici test", {
      input: internalEntry,
      output: { comments: false, format: "esm" },
      platform: "node",
      plugins: [
        createHostedGraphPlugin({
          appRoot,
          authoredPackageRoot: appRoot,
          externals: NO_EXTERNALS,
        }),
        virtualEntries,
      ],
    });
    expect(internalChunk.code).not.toContain("app-undici-mock");
    expect(internalChunk.code).not.toContain("MockAgent");
    expect(internalChunk.code).toContain("Dispatcher1Wrapper");

    const appChunk = await buildSingleRolldownChunk("hosted-graph app undici test", {
      input: appEntry,
      output: { comments: false, format: "esm" },
      platform: "node",
      plugins: [
        createHostedGraphPlugin({
          appRoot,
          authoredPackageRoot: appRoot,
          externals: NO_EXTERNALS,
        }),
        virtualEntries,
      ],
    });
    expect(appChunk.code).toContain("app-undici-mock");
  });

  it("redirects @ai-sdk/gateway @vercel/oidc imports to compiled @vercel/oidc without touching app imports", async () => {
    const appRoot = await createDirectory("eve-hosted-graph-oidc-");
    const gatewayEntry = join(appRoot, "node_modules", "@ai-sdk", "gateway", "dist", "index.js");
    const appEntry = join(appRoot, "app-oidc.js");
    const virtualEntries = {
      name: "test:virtual-oidc-entries",
      resolveId(source: string) {
        if (source === gatewayEntry || source === appEntry) return source;
        if (source === "@vercel/oidc") return "\0app-oidc";
        return null;
      },
      load(id: string) {
        if (id === gatewayEntry || id === appEntry) {
          return 'export { getVercelOidcToken } from "@vercel/oidc";\n';
        }
        if (id === "\0app-oidc") return 'export const getVercelOidcToken = () => "app-oidc";\n';
        return null;
      },
    };

    const gatewayChunk = await buildSingleRolldownChunk("hosted-graph gateway oidc test", {
      input: gatewayEntry,
      output: { comments: false, format: "esm" },
      platform: "node",
      plugins: [
        createHostedGraphPlugin({
          appRoot,
          authoredPackageRoot: appRoot,
          externals: NO_EXTERNALS,
        }),
        virtualEntries,
      ],
    });
    expect(gatewayChunk.code).not.toContain("app-oidc");
    expect(gatewayChunk.code).toContain("VERCEL_OIDC_TOKEN");

    const appChunk = await buildSingleRolldownChunk("hosted-graph app oidc test", {
      input: appEntry,
      output: { comments: false, format: "esm" },
      platform: "node",
      plugins: [
        createHostedGraphPlugin({
          appRoot,
          authoredPackageRoot: appRoot,
          externals: NO_EXTERNALS,
        }),
        virtualEntries,
      ],
    });
    expect(appChunk.code).toContain("app-oidc");
  });

  it("prunes compiled @vercel/oidc/cli-refresh only when pruneVercelCliOidcRefresh is enabled", async () => {
    const appRoot = await createDirectory("eve-hosted-graph-oidc-refresh-");
    const entry = join(appRoot, "entry.js");
    await writeFile(
      entry,
      'export { getVercelToken, refreshToken } from "#compiled/@vercel/oidc/cli-refresh.js";\n',
    );
    const fallback = {
      name: "test:cli-refresh-fallback",
      resolveId(source: string) {
        return source === "#compiled/@vercel/oidc/cli-refresh.js" ? "\0real-cli-refresh" : null;
      },
      load(id: string) {
        return id === "\0real-cli-refresh"
          ? 'export const getVercelToken = () => "real-token"; export const refreshToken = () => "real-refresh";\n'
          : null;
      },
    };

    const prunedChunk = await buildSingleRolldownChunk("hosted-graph pruned cli-refresh test", {
      input: entry,
      output: { comments: false, format: "esm" },
      platform: "node",
      plugins: [
        createHostedGraphPlugin({
          appRoot,
          authoredPackageRoot: appRoot,
          externals: { ...NO_EXTERNALS, pruneVercelCliOidcRefresh: true },
        }),
        fallback,
      ],
    });
    expect(prunedChunk.code).toContain(
      "Vercel CLI OIDC token refresh is unavailable in hosted Vercel deployments.",
    );
    expect(prunedChunk.code).not.toContain("real-token");

    const keptChunk = await buildSingleRolldownChunk("hosted-graph kept cli-refresh test", {
      input: entry,
      output: { comments: false, format: "esm" },
      platform: "node",
      plugins: [
        createHostedGraphPlugin({
          appRoot,
          authoredPackageRoot: appRoot,
          externals: { ...NO_EXTERNALS, pruneVercelCliOidcRefresh: false },
        }),
        fallback,
      ],
    });
    expect(keptChunk.code).toContain("real-token");
    expect(keptChunk.code).not.toContain("unavailable in hosted Vercel deployments");
  });
});
