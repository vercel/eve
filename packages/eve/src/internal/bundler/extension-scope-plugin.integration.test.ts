import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RolldownPluginOption } from "rolldown";
import { afterAll, describe, expect, it } from "vitest";

import { buildSingleRolldownChunk } from "#internal/bundler/rolldown.js";
import { createExtensionMountPlugin } from "#internal/bundler/extension-mount-plugin.js";
import {
  createExtensionScopePlugin,
  createFixedMountScopePlugin,
} from "#internal/bundler/extension-scope-plugin.js";

const externalizeEvePlugin = {
  name: "test-externalize-eve",
  resolveId(source: string) {
    return source.startsWith("eve/") ? { id: source, external: true } : undefined;
  },
};

const roots: string[] = [];

function scratchModule(source: string): { modulePath: string; sourceRoot: string } {
  const dir = mkdtempSync(join(tmpdir(), "eve-ext-scope-"));
  roots.push(dir);
  const sourceRoot = join(dir, "extension");
  mkdirSync(join(sourceRoot, "tools"), { recursive: true });
  const modulePath = join(sourceRoot, "tools", "budget.ts");
  writeFileSync(modulePath, source, "utf8");
  return { modulePath, sourceRoot };
}

async function bundle(input: string, plugins: RolldownPluginOption[]): Promise<string> {
  const chunk = await buildSingleRolldownChunk("test module", {
    input,
    platform: "node",
    plugins,
    resolve: { extensions: [".ts", ".js", ".mjs"] },
    output: { comments: false, format: "esm" },
  });
  return chunk.code;
}

const STATE_MODULE = [
  'import { defineState } from "eve/context";',
  'export const budget = defineState("budget", () => ({ count: 0 }));',
  "",
].join("\n");

describe("extension-scope plugin (bundled)", () => {
  it("evaluates shared extension source once per mount, including relative imports", async () => {
    const { sourceRoot } = scratchModule('export { instance } from "../shared.ts";');
    writeFileSync(join(sourceRoot, "shared.ts"), "export const instance = {};");
    const entry = join(sourceRoot, "entry.ts");
    writeFileSync(
      entry,
      [
        'import { instance as research } from "./tools/budget.ts?eve-mount=extensions%2Fresearch";',
        'import { instance as support } from "./tools/budget.ts?eve-mount=extensions%2Fsupport";',
        "export const distinct = research !== support;",
      ].join("\n"),
    );
    const code = await bundle(entry, [
      createExtensionMountPlugin([
        {
          mountId: "extensions/research",
          sourceRoot,
          packageName: "@acme/test",
          specifier: "@acme/test",
        },
        {
          mountId: "extensions/support",
          sourceRoot,
          packageName: "@acme/test",
          specifier: "@acme/test",
        },
      ]),
    ]);
    const result = (await import(`data:text/javascript,${encodeURIComponent(code)}`)) as {
      distinct: boolean;
    };
    expect(result.distinct).toBe(true);
  });
  it.each(["dual", "import-only"])(
    "uses the ESM export for a mounted %s package",
    async (shape) => {
      const { sourceRoot } = scratchModule("export const value = 1;");
      const dir = join(sourceRoot, "..");
      const packageRoot = join(dir, "node_modules", "test-extension");
      mkdirSync(packageRoot, { recursive: true });
      writeFileSync(
        join(packageRoot, "package.json"),
        JSON.stringify({
          name: "test-extension",
          exports: {
            ".":
              shape === "dual"
                ? { import: "./entry.mjs", require: "./entry.cjs" }
                : { import: "./entry.mjs" },
          },
        }),
      );
      writeFileSync(join(packageRoot, "entry.mjs"), 'export const format = "esm";');
      writeFileSync(join(packageRoot, "entry.cjs"), 'exports.format = "cjs";');
      const entry = join(dir, "consumer.ts");
      writeFileSync(entry, 'export { format } from "test-extension?eve-mount=extensions%2Ftest";');
      const code = await bundle(entry, [
        createExtensionMountPlugin([
          {
            mountId: "extensions/test",
            sourceRoot: packageRoot,
            packageName: "test-extension",
            specifier: "test-extension",
          },
        ]),
      ]);
      expect((await import(`data:text/javascript,${encodeURIComponent(code)}`)).format).toBe("esm");
    },
  );
  it("preserves require-call resolution for bundled CommonJS dependencies in mounted extensions", async () => {
    const { sourceRoot } = scratchModule(
      'import cjsHelper from "cjs-helper";\nexport const format = cjsHelper.format;',
    );
    const dir = join(sourceRoot, "..");
    const cjsHelperRoot = join(dir, "node_modules", "cjs-helper");
    const dualDepRoot = join(dir, "node_modules", "dual-dep");
    mkdirSync(cjsHelperRoot, { recursive: true });
    mkdirSync(dualDepRoot, { recursive: true });
    writeFileSync(
      join(cjsHelperRoot, "package.json"),
      JSON.stringify({ name: "cjs-helper", main: "./index.cjs" }),
    );
    writeFileSync(
      join(cjsHelperRoot, "index.cjs"),
      'const dual = require("dual-dep");\nmodule.exports = { format: dual.format };',
    );
    writeFileSync(
      join(dualDepRoot, "package.json"),
      JSON.stringify({
        name: "dual-dep",
        exports: { ".": { import: "./entry.mjs", require: "./entry.cjs" } },
      }),
    );
    writeFileSync(join(dualDepRoot, "entry.mjs"), 'export const format = "esm";');
    writeFileSync(join(dualDepRoot, "entry.cjs"), 'module.exports = { format: "cjs" };');
    const entry = join(dir, "consumer.ts");
    writeFileSync(
      entry,
      'export { format } from "./extension/tools/budget.ts?eve-mount=extensions%2Ftest";',
    );
    const code = await bundle(entry, [
      createExtensionMountPlugin([
        {
          mountId: "extensions/test",
          sourceRoot,
          packageName: "@acme/test",
          specifier: "@acme/test",
        },
      ]),
    ]);
    expect((await import(`data:text/javascript,${encodeURIComponent(code)}`)).format).toBe("cjs");
  });

  it("rejects an application import with two possible mount owners", async () => {
    const { sourceRoot } = scratchModule("export const value = 1;");
    const entry = join(sourceRoot, "..", "consumer.ts");
    writeFileSync(entry, 'export { value } from "./extension/tools/budget.ts";');
    await expect(
      bundle(entry, [
        createExtensionMountPlugin([
          {
            mountId: "extensions/research",
            sourceRoot,
            packageName: "@acme/test",
            specifier: "@acme/test",
          },
          {
            mountId: "extensions/support",
            sourceRoot,
            packageName: "@acme/test",
            specifier: "@acme/test",
          },
        ]),
      ]),
    ).rejects.toThrow(/multiple extension mounts/);
  });

  it("binds an application import to the application's mount over another extension's nested mount", async () => {
    const { sourceRoot } = scratchModule("export const value = 1;");
    const { sourceRoot: hostRoot } = scratchModule("export const host = 1;");
    const entry = join(sourceRoot, "..", "consumer.ts");
    writeFileSync(entry, 'export { value } from "./extension/tools/budget.ts";');
    const code = await bundle(entry, [
      createExtensionMountPlugin([
        {
          mountId: "extensions/code",
          sourceRoot,
          packageName: "@acme/code",
          specifier: "@acme/code",
        },
        {
          mountId: "extensions/host",
          sourceRoot: hostRoot,
          packageName: "@acme/host",
          specifier: "@acme/host",
        },
        {
          mountId: "extensions/host/subagents/worker/extensions/code",
          sourceRoot,
          packageName: "@acme/code",
          specifier: "@acme/code",
        },
      ]),
    ]);
    expect((await import(`data:text/javascript,${encodeURIComponent(code)}`)).value).toBe(1);
  });

  it.fails("resolves a package helper outside the source root when the package is mounted twice", async () => {
    const { sourceRoot } = scratchModule("export const value = 1;");
    const packageRoot = join(sourceRoot, "..");
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "@acme/test" }));
    const helper = join(packageRoot, "helper.ts");
    writeFileSync(helper, 'export { value } from "./extension/tools/budget.ts";');
    const code = await bundle(helper, [
      createExtensionMountPlugin([
        {
          mountId: "extensions/test",
          sourceRoot,
          packageName: "@acme/test",
          specifier: "@acme/test",
        },
        {
          mountId: "subagents/helper/extensions/test",
          sourceRoot,
          packageName: "@acme/test",
          specifier: "@acme/test",
        },
      ]),
    ]);
    expect((await import(`data:text/javascript,${encodeURIComponent(code)}`)).value).toBe(1);
  });

  afterAll(() => {});

  it("bakes the package namespace into an extension-owned module's defineState", async () => {
    const { modulePath, sourceRoot } = scratchModule(STATE_MODULE);
    const code = await bundle(modulePath, [
      createExtensionScopePlugin([{ sourceRoot, mountId: "extensions/crm" }]),
      externalizeEvePlugin,
    ]);
    expect(code).toContain('defineMountedState("extensions/crm", name, initial)');
    expect(code).toContain("eve/internal/mount-state");
  });

  it("leaves a module outside every extension source root unscoped", async () => {
    const { modulePath } = scratchModule(STATE_MODULE);
    const code = await bundle(modulePath, [
      createExtensionScopePlugin([
        {
          sourceRoot: join(tmpdir(), "some-other-extension", "extension"),
          mountId: "extensions/crm",
        },
      ]),
      externalizeEvePlugin,
    ]);
    expect(code).not.toContain("eve/internal/mount-state");
  });

  it("does not scope when there are no extensions", async () => {
    const { modulePath, sourceRoot } = scratchModule(STATE_MODULE);
    const plugins = [createExtensionScopePlugin([]), externalizeEvePlugin].filter(
      (plugin) => plugin !== null,
    );
    const code = await bundle(modulePath, plugins);
    expect(code).not.toContain("eve/internal/mount-state");
    void sourceRoot;
  });

  it("binds package-specifier handle imports independently across duplicate mounts when bindHandles is enabled", async () => {
    const { sourceRoot } = scratchModule('import ext from "dup-ext"; export const tag = ext.tag;');
    const dir = join(sourceRoot, "..");
    const pkgRoot = join(dir, "node_modules", "dup-ext");
    const distExt = join(pkgRoot, "dist", "extension");
    mkdirSync(join(distExt, "tools"), { recursive: true });
    writeFileSync(
      join(pkgRoot, "package.json"),
      JSON.stringify({ name: "dup-ext", type: "module", exports: { ".": "./dist/index.mjs" } }),
    );
    writeFileSync(
      join(pkgRoot, "dist", "index.mjs"),
      'export { default } from "./extension/extension.mjs";',
    );
    writeFileSync(
      join(distExt, "extension.mjs"),
      "let bound; const h = (v) => { bound = v; }; Object.defineProperty(h, 'tag', { get: () => bound?.tag }); export default h;",
    );
    writeFileSync(
      join(distExt, "tools", "read.mjs"),
      'import ext from "dup-ext"; export const tag = ext.tag;',
    );
    const alphaMount = join(dir, "alpha.mjs");
    const betaMount = join(dir, "beta.mjs");
    writeFileSync(alphaMount, 'import ext from "dup-ext"; export default ext({ tag: "alpha" });');
    writeFileSync(betaMount, 'import ext from "dup-ext"; export default ext({ tag: "beta" });');
    const entry = join(dir, "entry.mjs");
    writeFileSync(
      entry,
      [
        `export { tag as alpha } from ${JSON.stringify(join(distExt, "tools", "read.mjs") + "?eve-mount=extensions%2Falpha")};`,
        `export { tag as beta } from ${JSON.stringify(join(distExt, "tools", "read.mjs") + "?eve-mount=extensions%2Fbeta")};`,
      ].join("\n"),
    );
    const code = await bundle(entry, [
      createExtensionMountPlugin(
        [
          {
            mountId: "extensions/alpha",
            mountSourcePath: alphaMount,
            packageName: "dup-ext",
            sourceRoot: distExt,
            specifier: "dup-ext",
          },
          {
            mountId: "extensions/beta",
            mountSourcePath: betaMount,
            packageName: "dup-ext",
            sourceRoot: distExt,
            specifier: "dup-ext",
          },
        ],
        new Map(),
        { bindHandles: true },
      ),
    ]);
    const result = (await import(`data:text/javascript,${encodeURIComponent(code)}`)) as {
      alpha: string;
      beta: string;
    };
    expect({ alpha: result.alpha, beta: result.beta }).toEqual({ alpha: "alpha", beta: "beta" });
  });

  it("binds chunk-hoisted handle imports independently across duplicate mounts and consumer entrypoints when bindHandles is enabled", async () => {
    const { sourceRoot } = scratchModule("export const unused = 1;");
    const dir = join(sourceRoot, "..");
    const pkgRoot = join(dir, "node_modules", "chunk-ext");
    const distRoot = join(pkgRoot, "dist");
    const distExt = join(distRoot, "extension");
    const distChunks = join(distRoot, "_chunks");
    mkdirSync(join(distExt, "lib"), { recursive: true });
    mkdirSync(distChunks, { recursive: true });
    writeFileSync(
      join(pkgRoot, "package.json"),
      JSON.stringify({ name: "chunk-ext", type: "module", exports: { ".": "./dist/index.mjs" } }),
    );
    writeFileSync(
      join(distChunks, "extension-abc123.mjs"),
      [
        "let bound;",
        "const h = (v) => { bound = v; };",
        'Object.defineProperty(h, "config", { get: () => bound ?? { name: "DEFAULT" } });',
        'const shared = "SCHEMA_TAG";',
        "export { shared as n, h as t };",
      ].join("\n"),
    );
    writeFileSync(
      join(distExt, "extension.mjs"),
      'export { t as default } from "../_chunks/extension-abc123.mjs";',
    );
    writeFileSync(
      join(distRoot, "index.mjs"),
      'export { t as default, t as chunkExt } from "./_chunks/extension-abc123.mjs";',
    );
    writeFileSync(
      join(distExt, "lib", "read.mjs"),
      'import { t as ext } from "../../_chunks/extension-abc123.mjs"; export const name = ext.config.name;',
    );
    writeFileSync(
      join(distExt, "lib", "read_facade.mjs"),
      'import ext from "../extension.mjs"; export const facadeName = ext.config.name;',
    );
    const alphaMount = join(dir, "alpha.mjs");
    const betaMount = join(dir, "beta.mjs");
    writeFileSync(
      alphaMount,
      'import ext from "chunk-ext"; export default ext({ name: "CONFIGURED_ALPHA" });',
    );
    writeFileSync(
      betaMount,
      'import ext from "chunk-ext"; export default ext({ name: "CONFIGURED_BETA" });',
    );
    const entry = join(dir, "entry.mjs");
    writeFileSync(
      entry,
      [
        `export { name as alpha } from ${JSON.stringify(join(distExt, "lib", "read.mjs") + "?eve-mount=extensions%2Falpha")};`,
        `export { name as beta } from ${JSON.stringify(join(distExt, "lib", "read.mjs") + "?eve-mount=extensions%2Fbeta")};`,
        `export { facadeName as alphaFacade } from ${JSON.stringify(join(distExt, "lib", "read_facade.mjs") + "?eve-mount=extensions%2Falpha")};`,
      ].join("\n"),
    );
    const code = await bundle(entry, [
      createExtensionMountPlugin(
        [
          {
            mountId: "extensions/alpha",
            mountSourcePath: alphaMount,
            packageName: "chunk-ext",
            sourceRoot: distExt,
            specifier: "chunk-ext",
          },
          {
            mountId: "extensions/beta",
            mountSourcePath: betaMount,
            packageName: "chunk-ext",
            sourceRoot: distExt,
            specifier: "chunk-ext",
          },
        ],
        new Map(),
        { bindHandles: true },
      ),
    ]);
    const result = (await import(`data:text/javascript,${encodeURIComponent(code)}`)) as {
      alpha: string;
      alphaFacade: string;
      beta: string;
    };
    expect({
      alpha: result.alpha,
      alphaFacade: result.alphaFacade,
      beta: result.beta,
    }).toEqual({
      alpha: "CONFIGURED_ALPHA",
      alphaFacade: "CONFIGURED_ALPHA",
      beta: "CONFIGURED_BETA",
    });

    const consumerEntry = join(dir, "consumer-entry.mjs");
    writeFileSync(
      consumerEntry,
      'import ext from "chunk-ext"; export const consumerName = ext.config.name;',
    );
    const consumerCode = await bundle(consumerEntry, [
      createExtensionMountPlugin(
        [
          {
            mountId: "extensions/alpha",
            mountSourcePath: alphaMount,
            packageName: "chunk-ext",
            sourceRoot: distExt,
            specifier: "chunk-ext",
          },
        ],
        new Map(),
        { bindHandles: true },
      ),
    ]);
    const consumerResult = (await import(
      `data:text/javascript,${encodeURIComponent(consumerCode)}`
    )) as { consumerName: string };
    expect(consumerResult.consumerName).toBe("CONFIGURED_ALPHA");
  });

  it("handles CommonJS extension declarations and entrypoints under bindHandles", async () => {
    const { sourceRoot } = scratchModule("export const unused = 1;");
    const dir = join(sourceRoot, "..");
    const pkgRoot = join(dir, "node_modules", "cjs-ext");
    const distExt = join(pkgRoot, "extension");
    mkdirSync(distExt, { recursive: true });
    writeFileSync(
      join(pkgRoot, "package.json"),
      JSON.stringify({ name: "cjs-ext", main: "./extension/extension.cjs" }),
    );
    writeFileSync(
      join(distExt, "extension.cjs"),
      [
        "if (false) return;",
        "let bound;",
        "const h = (v) => { bound = v; };",
        'Object.defineProperty(h, "config", { get: () => bound ?? { name: "DEFAULT" } });',
        "module.exports = h;",
      ].join("\n"),
    );
    const mountFile = join(dir, "mount.mjs");
    writeFileSync(mountFile, 'import ext from "cjs-ext"; export default ext({ name: "BOUND" });');
    const entry = join(dir, "entry.mjs");
    writeFileSync(entry, 'import ext from "cjs-ext"; export const name = ext.config.name;');
    const code = await bundle(entry, [
      createExtensionMountPlugin(
        [
          {
            mountId: "extensions/cjs",
            mountSourcePath: mountFile,
            packageName: "cjs-ext",
            sourceRoot: distExt,
            specifier: "cjs-ext",
          },
        ],
        new Map(),
        { bindHandles: true },
      ),
    ]);
    const result = (await import(`data:text/javascript,${encodeURIComponent(code)}`)) as {
      name: string;
    };
    expect(result.name).toBe("BOUND");
  });

  it("bakes the namespace via the fixed-namespace (dev per-module) plugin", async () => {
    const { modulePath } = scratchModule(STATE_MODULE);
    const code = await bundle(modulePath, [
      createFixedMountScopePlugin("extensions/crm"),
      externalizeEvePlugin,
    ]);
    expect(code).toContain('defineMountedState("extensions/crm", name, initial)');
  });

  it("rejects externalized subpath exports of a mounted extension", async () => {
    const { sourceRoot } = scratchModule("export const ok = true;");
    const entry = join(sourceRoot, "consumer.mjs");
    writeFileSync(entry, 'export { readTeam } from "@acme/review/handlers";');
    await expect(
      bundle(entry, [
        createExtensionMountPlugin([
          {
            mountId: "extensions/review",
            packageName: "@acme/review",
            sourceRoot,
            specifier: "@acme/review",
          },
        ]),
        {
          name: "externalize-review-subpath",
          resolveId(source) {
            return source === "@acme/review/handlers" ? { external: true, id: source } : undefined;
          },
        },
      ]),
    ).rejects.toThrow(
      /Extension export "@acme\/review\/handlers" for mount "extensions\/review" was externalized/,
    );
  });

  it("deduplicates symlinked extension modules and direct mount imports under bindHandles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eve-ext-symlink-"));
    roots.push(dir);
    const realDir = join(dir, "real");
    const linkDir = join(dir, "link");
    const distExt = join(realDir, "node_modules", "@acme", "review", "extension");
    mkdirSync(distExt, { recursive: true });
    symlinkSync(realDir, linkDir);
    writeFileSync(
      join(realDir, "node_modules", "@acme", "review", "package.json"),
      JSON.stringify({
        name: "@acme/review",
        type: "module",
        exports: {
          ".": "./extension/extension.mjs",
          "./handlers": "./extension/handlers.mjs",
        },
      }),
    );
    writeFileSync(
      join(distExt, "extension.mjs"),
      [
        "let bound;",
        "const handle = (value) => { bound = value; return { mounted: true }; };",
        'Object.defineProperty(handle, "config", { get: () => bound ?? { team: "MISSING" } });',
        "export default handle;",
      ].join("\n"),
    );
    writeFileSync(
      join(distExt, "handlers.mjs"),
      'import ext from "./extension.mjs"; export const readTeam = () => ext.config.team;',
    );
    const realMount = join(realDir, "mount.mjs");
    const linkMount = join(linkDir, "mount.mjs");
    writeFileSync(
      realMount,
      [
        'import ext from "@acme/review";',
        "globalThis.__eveSymlinkMountCalls = (globalThis.__eveSymlinkMountCalls ?? 0) + 1;",
        'export default ext({ team: "vercel/eve" });',
      ].join("\n"),
    );
    const entry = join(linkDir, "entry.mjs");
    writeFileSync(
      entry,
      [
        `import ${JSON.stringify(linkMount)};`,
        'import { readTeam } from "@acme/review/handlers";',
        "export const team = readTeam();",
      ].join("\n"),
    );
    const code = await bundle(entry, [
      createExtensionMountPlugin(
        [
          {
            mountId: "extensions/review",
            mountSourcePath: realMount,
            packageName: "@acme/review",
            sourceRoot: distExt,
            specifier: "@acme/review",
          },
        ],
        new Map(),
        { bindHandles: true },
      ),
    ]);
    (globalThis as Record<string, unknown>).__eveSymlinkMountCalls = 0;
    try {
      const result = (await import(`data:text/javascript,${encodeURIComponent(code)}`)) as {
        team: string;
      };
      expect(result.team).toBe("vercel/eve");
      expect((globalThis as Record<string, unknown>).__eveSymlinkMountCalls).toBe(1);
    } finally {
      delete (globalThis as Record<string, unknown>).__eveSymlinkMountCalls;
    }
  });
});
