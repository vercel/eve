import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  resolvePackageCompiledFilePath,
  resolvePackageRoot,
  resolvePackageSourceFilePath,
  resolveWorkflowModulePath,
} from "#internal/application/package.js";
import { buildSingleRolldownChunk } from "#internal/bundler/rolldown.js";
import type { ExternalsPolicy } from "#internal/nitro/host/externals-policy.js";
import { createHostPlugins, type HostPluginsInput } from "#internal/nitro/host/host-plugins.js";
import { createInstrumentationEntry } from "#internal/nitro/host/instrumentation-entry.js";
import { bundleThroughPlugins } from "#internal/testing/rolldown-plugin-harness.js";

const APP_ROOT = "/tmp/weather-agent";
const WORKFLOW_DIR = `${APP_ROOT}/.eve/workflow`;
const STEP_SOURCE = 'export async function add(a, b) { "use step"; return a + b; }\n';

const NO_EXTERNALS: ExternalsPolicy = {
  checkedExternals: [],
  pruneDevelopmentRuntime: false,
  pruneSandboxProviders: false,
  traceDeps: [],
  untracedExternals: [],
};

type Plugin = Record<string, unknown> & { readonly name: string };

function plugins(overrides: Partial<HostPluginsInput> = {}): Plugin[] {
  const list = createHostPlugins({
    appRoot: APP_ROOT,
    authoredPackageRoot: APP_ROOT,
    externals: NO_EXTERNALS,
    extensionMounts: [],
    extensionOverridePaths: new Map(),
    runtimeModules: [],
    workflowArtifacts: {
      stepTargets: [],
      stepsPath: `${WORKFLOW_DIR}/steps.mjs`,
      workflowsPath: `${WORKFLOW_DIR}/workflows.mjs`,
    },
    ...overrides,
  });
  if (!Array.isArray(list)) throw new Error("Expected a plugin list.");
  return list.filter(
    (plugin): plugin is Plugin => typeof plugin === "object" && plugin !== null && "name" in plugin,
  );
}

function expectOrder(names: readonly string[], pairs: readonly (readonly [string, string])[]) {
  for (const [before, after] of pairs) {
    expect(names.indexOf(before), `${before} in ${names.join(", ")}`).toBeGreaterThanOrEqual(0);
    expect(names.indexOf(before), `${before} before ${after}`).toBeLessThan(names.indexOf(after));
  }
}

describe("createHostPlugins", () => {
  it("orders step transforms and side-effect resolution first, then the hosted graph, then extensions", async () => {
    const sourceRoot = `${APP_ROOT}/node_modules/layout-extension/dist/extension`;
    const names = plugins({
      externals: {
        ...NO_EXTERNALS,
        checkedExternals: ["sharp"],
        pruneDevelopmentRuntime: true,
        pruneSandboxProviders: true,
        untracedExternals: ["just-bash"],
      },
      extensionMounts: [
        {
          externalDependencies: [],
          mountId: "extensions/layout",
          mountLogicalPath: "extensions/layout.ts",
          mountSourceId: "extensions/layout.ts",
          mountSourcePath: join(sourceRoot, "layout.ts"),
          namespace: "layout",
          packageName: "layout-extension",
          sourceRoot,
          specifier: "layout-extension",
        },
      ],
      instrumentationEntryPlugin: createInstrumentationEntry(`${APP_ROOT}/.eve/instrumentation.mjs`)
        .plugin,
      instrumentationSourcePaths: [`${APP_ROOT}/agent/instrumentation/audit.ts`],
      workflowArtifacts: {
        stepTargets: [`${APP_ROOT}/agent/steps/add.ts`],
        stepsPath: `${WORKFLOW_DIR}/steps.mjs`,
        workflowsPath: `${WORKFLOW_DIR}/workflows.mjs`,
      },
    }).map((plugin) => plugin.name);

    expectOrder(names, [
      ["eve:workflow-step-transform", "eve:side-effect-modules"],
      ["eve:side-effect-modules", "eve:hosted-graph"],
      ["eve:hosted-graph", "eve-extension-mount"],
    ]);
    expect(names).toContain("eve:instrumentation-entry");
  });

  it("transforms step targets in step mode, giving eve's dist sources their src step ids", async () => {
    const packageRoot = resolvePackageRoot();
    const sourceStep = join(packageRoot, "src", "execution", "fixture-step.ts");
    const distStep = join(packageRoot, "dist", "src", "execution", "fixture-step.js");
    const authoredStep = `${APP_ROOT}/agent/steps/add.ts`;
    const list = plugins({
      workflowArtifacts: {
        stepTargets: [sourceStep, distStep, authoredStep],
        stepsPath: `${WORKFLOW_DIR}/steps.mjs`,
        workflowsPath: `${WORKFLOW_DIR}/workflows.mjs`,
      },
    });
    const bundle = async (id: string) =>
      await bundleThroughPlugins({ files: { [id]: STEP_SOURCE }, plugins: list, reexports: [id] });

    expect(await bundle(authoredStep)).toContain(
      'registerStepFunction("step//./agent/steps/add//add", withWorkflowStepScope(add))',
    );
    expect(await bundle(distStep)).toContain(
      'registerStepFunction("step//./src/execution/fixture-step//add", add)',
    );
    expect(await bundle(sourceStep)).toContain(
      'registerStepFunction("step//./src/execution/fixture-step//add", add)',
    );
    expect(await bundle(`${APP_ROOT}/agent/steps/other.ts`)).not.toContain("registerStepFunction");
  });

  it("keeps the workflow bundle, step targets, and instrumentation modules side-effectful", async () => {
    const stepTarget = `${WORKFLOW_DIR}/imports/step-module.js`;
    const instrumentation = `${APP_ROOT}/agent/instrumentation/audit.ts`;
    const list = plugins({
      instrumentationSourcePaths: [instrumentation],
      workflowArtifacts: {
        stepTargets: [stepTarget, resolveWorkflowModulePath("workflow/internal/builtins")],
        stepsPath: `${WORKFLOW_DIR}/steps.mjs`,
        workflowsPath: `${WORKFLOW_DIR}/workflows.mjs`,
      },
    });
    const builtins = resolveWorkflowModulePath("workflow/internal/builtins");
    const marker = (name: string) => `globalThis.marker = ${JSON.stringify(`${name} kept`)};\n`;
    const code = await bundleThroughPlugins({
      files: {
        [`${WORKFLOW_DIR}/steps.mjs`]: [
          'import "./imports/step-module.js";',
          'import "workflow/internal/builtins";',
          marker("steps"),
        ].join("\n"),
        [`${WORKFLOW_DIR}/workflows-handler.mjs`]: 'import "./workflows.mjs";\n',
        [`${WORKFLOW_DIR}/workflows.mjs`]: marker("workflows"),
        [stepTarget]: marker("step target"),
        [builtins]: marker("builtins"),
        [instrumentation]: marker("instrumentation"),
        "/tmp/other-module.mjs": marker("other"),
      },
      imports: [
        `${WORKFLOW_DIR}/steps.mjs`,
        `${WORKFLOW_DIR}/workflows-handler.mjs`,
        instrumentation,
        "/tmp/other-module.mjs",
      ],
      plugins: list,
      sideEffectFree: true,
    });

    for (const name of ["steps", "workflows", "step target", "builtins", "instrumentation"]) {
      expect(code).toContain(`${name} kept`);
    }
    expect(code).not.toContain("other kept");
  });

  it("loads non-step eve modules and vendored dependencies natively in development hosts while bundling step targets and mounted extensions", async () => {
    const packageRoot = resolvePackageRoot();
    const eveModule = join(packageRoot, "src", "execution", "fixture-step.ts");
    const bundledStep = join(packageRoot, "src", "execution", "nested-step.ts");
    const relativeRuntime = join(packageRoot, "src", "execution", "runtime-helper.ts");
    const extensionRoot = join(packageRoot, "src", "self-modification", "extension");
    const extensionEntry = join(extensionRoot, "fixture-entry.ts");
    const routeModule = `${APP_ROOT}/.eve/generated-route.mjs`;
    const appModule = `${APP_ROOT}/agent/tools/fixture.ts`;
    const nestedDependency = join(packageRoot, "node_modules", "dep", "index.js");
    const internalShellPath = resolvePackageSourceFilePath(
      "src/execution/sandbox/internal-shell.ts",
    );
    const files = {
      [eveModule]: [
        'export { z } from "#compiled/zod/index.js";',
        'export { getConnectionFastPaths } from "#execution/sandbox/internal-shell.js";',
        'export { nested } from "./nested-step.ts";',
        'export { helper } from "./runtime-helper.ts";',
      ].join("\n"),
      [bundledStep]: 'export async function nested() { "use step"; return 1; }\n',
      [relativeRuntime]: "export const helper = 42;\n",
      [extensionEntry]: [
        'export { selfModificationConfigSchema } from "./config-schema.ts";',
        'export { z } from "#compiled/zod/index.js";',
        'export { getConnectionFastPaths } from "#execution/sandbox/internal-shell.js";',
      ].join("\n"),
      [routeModule]: `export { getConnectionFastPaths } from ${JSON.stringify(pathToFileURL(internalShellPath).href)};\n`,
      [appModule]: 'export { z } from "#compiled/zod/index.js";\n',
      [nestedDependency]: 'export { z } from "#compiled/zod/index.js";\n',
    };
    const bundle = async (native: boolean, id: string) =>
      await bundleThroughPlugins({
        files,
        plugins: plugins({
          extensionMounts: [
            {
              externalDependencies: [],
              mountId: "extensions/self",
              mountLogicalPath: "extensions/self.ts",
              mountSourceId: "extensions/self.ts",
              mountSourcePath: join(extensionRoot, "extension.ts"),
              namespace: "self",
              packageName: "eve",
              sourceRoot: extensionRoot,
              specifier: "eve/extensions/self-modification/local",
            },
          ],
          loadPackageModulesNatively: native,
          workflowArtifacts: {
            stepTargets: [eveModule, bundledStep],
            stepsPath: `${WORKFLOW_DIR}/steps.mjs`,
            workflowsPath: `${WORKFLOW_DIR}/workflows.mjs`,
          },
        }),
        reexports: [id],
      });
    const nativeZodUrl = pathToFileURL(
      resolvePackageCompiledFilePath("src/compiled/zod/index.js"),
    ).href;
    const nativeInternalShellUrl = pathToFileURL(internalShellPath).href;
    const nativeRelativeRuntimeUrl = pathToFileURL(relativeRuntime).href;

    const eveBundle = await bundle(true, eveModule);
    expect(eveBundle).toContain(JSON.stringify(nativeZodUrl));
    expect(eveBundle).toContain(JSON.stringify(nativeInternalShellUrl));
    expect(eveBundle).toContain(JSON.stringify(nativeRelativeRuntimeUrl));
    expect(eveBundle).toContain(
      'registerStepFunction("step//./src/execution/nested-step//nested", nested)',
    );
    expect(eveBundle).not.toContain("const helper = 42");

    const extensionBundle = await bundle(true, extensionEntry);
    expect(extensionBundle).toContain("selfModificationConfigSchema");
    expect(extensionBundle).toContain(JSON.stringify(nativeInternalShellUrl));
    expect(extensionBundle).toContain(JSON.stringify(nativeZodUrl));

    expect(await bundle(true, routeModule)).toContain(JSON.stringify(nativeInternalShellUrl));
    expect(await bundle(true, appModule)).toContain("unresolved:#compiled/zod/index.js");
    expect(await bundle(true, nestedDependency)).toContain("unresolved:#compiled/zod/index.js");
    expect(await bundle(false, eveModule)).toContain("unresolved:#compiled/zod/index.js");
  });

  it("fails the development host build when a non-step eve module leaks into the bundle", async () => {
    const packageRoot = resolvePackageRoot();
    const leakedModule = join(packageRoot, "src", "execution", "leaked-runtime.ts");
    const appEntry = `${APP_ROOT}/agent/tools/leak.ts`;
    const list = plugins({ loadPackageModulesNatively: true });
    const forceBundleLeak = {
      name: "test:force-bundle-leak",
      resolveId(source: string) {
        return source === "forced:eve-leak" ? leakedModule : null;
      },
    };

    await expect(
      bundleThroughPlugins({
        files: {
          [appEntry]: 'export { leaked } from "forced:eve-leak";\n',
          [leakedModule]: "export const leaked = true;\n",
        },
        plugins: [forceBundleLeak, ...list],
        reexports: [appEntry],
      }),
    ).rejects.toThrow(
      /Development host bundled 1 eve package module\(s\) that must load natively from eve's install:[\s\S]*src\/execution\/leaked-runtime\.ts \(imported by .*agent\/tools\/leak\.ts\)/u,
    );
  });

  it("binds mounted handle config when a step target is itself a chunk-hoisted handle file", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "eve-host-step-handle-")));
    try {
      const pkgRoot = join(dir, "node_modules", "chunk-step-ext");
      const distRoot = join(pkgRoot, "dist");
      const distExt = join(distRoot, "extension");
      const distChunks = join(distRoot, "_chunks");
      mkdirSync(distExt, { recursive: true });
      mkdirSync(distChunks, { recursive: true });
      writeFileSync(
        join(pkgRoot, "package.json"),
        JSON.stringify({
          name: "chunk-step-ext",
          type: "module",
          sideEffects: false,
          exports: { ".": "./dist/index.mjs" },
        }),
      );
      const chunkPath = join(distChunks, "shared-abc.mjs");
      writeFileSync(
        chunkPath,
        [
          "let bound;",
          "const handle = (v) => { bound = v; };",
          'Object.defineProperty(handle, "config", { get: () => bound ?? { name: "DEFAULT" } });',
          'export async function readName() { "use step"; return handle.config.name; }',
          "export { handle as t };",
        ].join("\n"),
      );
      writeFileSync(
        join(distExt, "extension.mjs"),
        'export { t as default } from "../_chunks/shared-abc.mjs";\n',
      );
      writeFileSync(
        join(distRoot, "index.mjs"),
        'export { t as default } from "./_chunks/shared-abc.mjs";\n',
      );
      const mountFile = join(dir, "agent", "extensions", "chunk.ts");
      mkdirSync(join(dir, "agent", "extensions"), { recursive: true });
      writeFileSync(
        mountFile,
        'import ext from "chunk-step-ext"; export default ext({ name: "CONFIGURED" });\n',
      );
      const stepsPath = join(dir, ".eve", "workflow", "steps.mjs");
      mkdirSync(join(dir, ".eve", "workflow"), { recursive: true });
      const stepTarget = `${chunkPath}?eve-mount=extensions%2Fchunk`;
      writeFileSync(stepsPath, `import ${JSON.stringify(stepTarget)};\n`);
      const list = createHostPlugins({
        appRoot: dir,
        authoredPackageRoot: dir,
        externals: NO_EXTERNALS,
        extensionMounts: [
          {
            externalDependencies: [],
            mountId: "extensions/chunk",
            mountLogicalPath: "extensions/chunk.ts",
            mountSourceId: "extensions/chunk.ts",
            mountSourcePath: mountFile,
            namespace: "chunk",
            packageName: "chunk-step-ext",
            sourceRoot: distExt,
            specifier: "chunk-step-ext",
          },
        ],
        extensionOverridePaths: new Map(),
        runtimeModules: [],
        workflowArtifacts: {
          stepTargets: [stepTarget],
          stepsPath,
          workflowsPath: join(dir, ".eve", "workflow", "workflows.mjs"),
        },
      });
      const stubRuntime = {
        name: "test-stub-step-runtime",
        resolveId(source: string) {
          return source === "workflow/internal/private" ||
            source === "eve/internal/workflow-step-execution"
            ? `\0${source}`
            : null;
        },
        load(id: string) {
          if (id === "\0workflow/internal/private") {
            return "export const registered = new Map(); export function registerStepFunction(name, fn) { registered.set(name, fn); }";
          }
          if (id === "\0eve/internal/workflow-step-execution") {
            return "export const withWorkflowStepScope = (fn) => fn; export const withWorkflowStepAuthorization = (fn) => fn;";
          }
          return null;
        },
      };
      const entryPath = join(dir, "entry.mjs");
      writeFileSync(
        entryPath,
        `import ${JSON.stringify(stepsPath)};\nexport { registered } from "workflow/internal/private";\n`,
      );
      const chunk = await buildSingleRolldownChunk("host step handle bind", {
        input: entryPath,
        platform: "node",
        plugins: [stubRuntime, ...list],
        output: { comments: false, format: "esm" },
      });
      const mod = (await import(`data:text/javascript,${encodeURIComponent(chunk.code)}`)) as {
        registered: Map<string, () => Promise<string>>;
      };
      const readNameStep = mod.registered.get(
        "step//@eve-mount/[extensions/chunk](chunks)/shared-abc//readName",
      );
      expect(readNameStep).toBeTypeOf("function");
      expect(await readNameStep!()).toBe("CONFIGURED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
