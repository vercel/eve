import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { copyFile, cp, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";
import { parseWithRolldownAst } from "../../src/internal/bundler/rolldown.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";
const createTemporaryRoot = useTemporaryAppRoots();

const EVE_PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const EVE_CATALOG_ROOT = join(EVE_PACKAGE_ROOT, "..", "eve-catalog");
const EVE_CATALOG_FINGERPRINT_FILES = [
  "../../tsconfig.json",
  "package.json",
  "src/index.ts",
  "tsconfig.build.json",
  "tsconfig.json",
] as const;
const COMPILED_VENDOR_ROOT = join(EVE_PACKAGE_ROOT, ".generated", "compiled");
const DIST_SOURCE_ROOT = join(EVE_PACKAGE_ROOT, "dist", "src");
const BROWSER_ENTRY_FILES = [
  "client/index.js",
  "public/react/index.js",
  "public/solid/index.js",
  "public/svelte/index.js",
  "public/vue/index.js",
] as const;

function installedVersion(name: string, from: string): string {
  let directory = dirname(createRequire(from).resolve(name));
  for (;;) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as {
        name?: string;
        version: string;
      };
      if (manifest.name === name) return manifest.version;
    } catch {}
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`Cannot find the manifest of ${name}.`);
    directory = parent;
  }
}
const execFileAsync = promisify(execFile);
const createTemporaryDirectory = useTemporaryDirectories();
const require = createRequire(import.meta.url);
const VERCEL_BLOB_DIST_ROOT = dirname(require.resolve("@vercel/blob"));
const VERCEL_SANDBOX_DIST_ROOT = join(
  dirname(require.resolve("@vercel/sandbox/package.json")),
  "dist",
);

async function installDualBuildOpentelemetryApi(appDir: string): Promise<string> {
  const sourceRoot = dirname(dirname(dirname(require.resolve("@opentelemetry/api"))));
  const peerRoot = join(appDir, "node_modules", "@opentelemetry", "api");
  await mkdir(dirname(peerRoot), { recursive: true });
  await cp(sourceRoot, peerRoot, { recursive: true });
  const manifestPath = join(peerRoot, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    exports?: unknown;
    version: string;
  };
  const previousVersion = manifest.version;
  for (const variant of ["esm", "esnext", "src"]) {
    const versionFile = join(peerRoot, "build", variant, "version.js");
    const source = await readFile(versionFile, "utf8");
    await writeFile(versionFile, source.replaceAll(previousVersion, "1.10.0"));
  }
  await cp(join(peerRoot, "build", "src"), join(peerRoot, "esm-build"), { recursive: true });
  await writeFile(join(peerRoot, "index.mjs"), 'export * from "./esm-build/index.js";\n');
  manifest.version = "1.10.0";
  manifest.exports = {
    ".": { require: "./build/src/index.js", default: "./index.mjs" },
  };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return previousVersion;
}

function containsSourceMapComment(source: string): boolean {
  return /(?:^|\n)\/\/# sourceMappingURL=[^\n]*\s*$/u.test(source);
}

function resolveDistImport(importer: string, specifier: string): string | undefined {
  if (specifier.startsWith("#compiled/")) {
    return join(DIST_SOURCE_ROOT, "compiled", specifier.slice("#compiled/".length));
  }
  if (specifier.startsWith("#")) return join(DIST_SOURCE_ROOT, specifier.slice(1));
  if (specifier.startsWith(".")) return resolve(dirname(importer), specifier);
  return undefined;
}

function rewriteDeclarationImports(
  source: string,
  rewrites: Readonly<Record<string, string>>,
): string {
  let rewritten = source;
  for (const [moduleName, replacement] of Object.entries(rewrites)) {
    rewritten = rewritten
      .replaceAll(`from '${moduleName}'`, `from '${replacement}'`)
      .replaceAll(`from "${moduleName}"`, `from "${replacement}"`)
      .replaceAll(`import '${moduleName}'`, `import '${replacement}'`)
      .replaceAll(`import "${moduleName}"`, `import "${replacement}"`)
      .replaceAll(`import('${moduleName}')`, `import('${replacement}')`)
      .replaceAll(`import("${moduleName}")`, `import("${replacement}")`);
  }
  return rewritten;
}

describe("compiled vendor assets", () => {
  it("copies and rewrites transitive declaration chunks for an isolated consumer", async () => {
    const { appRoot: root } = await createTemporaryRoot("eve-vendor-declarations-");
    const upstream = join(root, "upstream");
    const destinationRoot = join(root, "consumer");
    await mkdir(join(upstream, "dist", "nested"), { recursive: true });
    await mkdir(destinationRoot);
    await writeFile(
      join(upstream, "dist", "index.d.ts"),
      `/// <reference path="./ambient.d.ts" />
export type { Item } from "./nested/chunk.js";
type Note = 'request from "./not-an-import"';`,
    );
    await writeFile(
      join(upstream, "dist", "nested", "chunk.d.ts"),
      'export interface Item { value: import("external-types").Value; meta: VendorFixture.Metadata; next?: import("./cycle.js").Next }',
    );
    await writeFile(
      join(upstream, "dist", "nested", "cycle.d.ts"),
      'export type Next = import("../index.js").Item;',
    );
    await writeFile(
      join(upstream, "dist", "ambient.d.ts"),
      "declare namespace VendorFixture { interface Metadata { declaredByReference: true } }",
    );
    const { createDeclarationCopier } = await import(
      pathToFileURL(join(EVE_PACKAGE_ROOT, "scripts", "vendor-compiled", "_shared.mjs")).href
    );
    await createDeclarationCopier({
      rewrites: {
        "external-types": {
          kind: "stub",
          stubBaseName: "_value",
          build: () => "export type Value = string;",
        },
      },
    })({
      destinationRoot,
      packageInfo: { packageRoot: upstream, packageJson: { name: "example" } },
    });
    await writeFile(
      join(destinationRoot, "consumer.ts"),
      'import type { Item } from "./index.js"; const item: Item = { value: "ok", meta: { declaredByReference: true } }; const value: string = item.value; const referenced: true = item.meta.declaredByReference;',
    );
    await execFileAsync(process.execPath, [
      join(EVE_PACKAGE_ROOT, "..", "..", "node_modules", "typescript", "bin", "tsc"),
      "--ignoreConfig",
      "--noEmit",
      "--strict",
      "--skipLibCheck",
      "false",
      "--types",
      "node",
      "--typeRoots",
      join(EVE_PACKAGE_ROOT, "..", "..", "node_modules", "@types"),
      "--module",
      "NodeNext",
      join(destinationRoot, "consumer.ts"),
    ]).catch((error) => {
      throw new Error(error.stdout || error.message, { cause: error });
    });
  });

  it("vendors a symlinked workspace package before its compiled export exists", async () => {
    const root = await createTemporaryDirectory("eve-vendor-workspace-");
    const packageRoot = join(root, "packages", "consumer");
    const libraryRoot = join(root, "packages", "library");
    const compiledRoot = join(packageRoot, "compiled");
    await mkdir(join(packageRoot, "node_modules", "@example"), { recursive: true });
    await mkdir(join(libraryRoot, "src"), { recursive: true });
    await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }));
    await writeFile(join(root, "tsconfig.json"), "{}");
    await writeFile(
      join(libraryRoot, "package.json"),
      JSON.stringify({
        name: "@example/library",
        version: "0.0.0",
        type: "module",
        exports: { ".": "./dist/index.js" },
      }),
    );
    await writeFile(join(libraryRoot, "src", "index.ts"), "export const answer = 42;");
    await symlink(
      libraryRoot,
      join(packageRoot, "node_modules", "@example", "library"),
      "junction",
    );

    const { runVendor } = await import(
      pathToFileURL(join(EVE_PACKAGE_ROOT, "scripts", "vendor-compiled", "_shared.mjs")).href
    );
    await runVendor({
      packageRoot,
      compiledRoot,
      scriptFiles: [],
      modules: [
        {
          packageName: "@example/library",
          compiledPath: "library",
          entry: "src/index.ts",
          bundling: "standalone",
          fingerprintFiles: ["../../tsconfig.json", "src/index.ts"],
        },
      ],
    });

    const { answer } = await import(pathToFileURL(join(compiledRoot, "library", "index.js")).href);
    expect(answer).toBe(42);
  });

  it("leaves Zod's process-global configuration to the app", async () => {
    const zodUrl = pathToFileURL(join(COMPILED_VENDOR_ROOT, "zod", "index.js")).href;
    const { z } = await import(zodUrl);
    const schema = z.object({ id: z.string() });

    expect(schema.parse({ id: "agent" })).toEqual({ id: "agent" });
    expect(
      (globalThis as { __zod_globalConfig?: { postProcessor?: unknown } }).__zod_globalConfig
        ?.postProcessor,
    ).toBeUndefined();
    expect(schema._zod.bag.validator).toBeUndefined();
  });

  it("stamps the tool and bundled server versions that drive vendored output", async () => {
    const stamp = JSON.parse(
      await readFile(join(COMPILED_VENDOR_ROOT, ".vendor-stamp.json"), "utf8"),
    ) as { toolVersions?: Record<string, string> };
    const envRunnerEntry = require.resolve("env-runner");

    expect(stamp.toolVersions).toEqual({
      "env-runner>crossws": installedVersion("crossws", envRunnerEntry),
      "env-runner>srvx": installedVersion("srvx", envRunnerEntry),
      rolldown: (require("rolldown/package.json") as { version: string }).version,
      typescript: (require("typescript/package.json") as { version: string }).version,
    });
  });

  it("copies generated catalog declarations and fingerprints their sources", async () => {
    const sourceHash = createHash("sha256");
    for (const file of EVE_CATALOG_FINGERPRINT_FILES) {
      sourceHash.update(file);
      sourceHash.update("\0");
      sourceHash.update(await readFile(join(EVE_CATALOG_ROOT, file), "utf8"));
      sourceHash.update("\0");
    }

    const stamp = JSON.parse(
      await readFile(join(COMPILED_VENDOR_ROOT, ".vendor-stamp.json"), "utf8"),
    ) as { moduleFingerprints?: Record<string, string> };
    const [catalogDeclaration, vendoredDeclaration] = await Promise.all([
      readFile(join(EVE_CATALOG_ROOT, "dist", "src", "index.d.ts"), "utf8"),
      readFile(join(COMPILED_VENDOR_ROOT, "@eve", "catalog", "index.d.ts"), "utf8"),
    ]);

    expect(stamp.moduleFingerprints?.["@eve/catalog"]).toBe(sourceHash.digest("hex"));
    expect(vendoredDeclaration.trimEnd()).toBe(
      catalogDeclaration.replace(/\n?\/\/# sourceMappingURL=.*$/u, "").trimEnd(),
    );
  });

  it("shares the OpenTelemetry provider registered through @vercel/otel", async () => {
    const apiUrl = pathToFileURL(
      join(COMPILED_VENDOR_ROOT, "@opentelemetry", "api", "index.js"),
    ).href;
    const vercelOtelUrl = pathToFileURL(
      join(COMPILED_VENDOR_ROOT, "@vercel", "otel", "index.js"),
    ).href;
    const { stdout } = await execFileAsync(process.execPath, [
      "--input-type=module",
      "--eval",
      [
        'import { createRequire } from "node:module";',
        `import { ROOT_CONTEXT, context, trace } from ${JSON.stringify(apiUrl)};`,
        `import { registerOTel } from ${JSON.stringify(vercelOtelUrl)};`,
        "const require = createRequire(import.meta.url);",
        'const authoredApi = require("@opentelemetry/api");',
        "const endedSpans = [];",
        "const spanProcessor = {",
        "  forceFlush: async () => {},",
        "  onEnd: (span) => endedSpans.push(span),",
        "  onStart: () => {},",
        "  shutdown: async () => {},",
        "};",
        'const earlyTracer = trace.getTracer("early");',
        'const before = earlyTracer.startSpan("before").isRecording();',
        "registerOTel({",
        "  autoDetectResources: false,",
        "  instrumentations: [],",
        '  serviceName: "eve-vendored-opentelemetry-test",',
        "  spanProcessors: [spanProcessor],",
        "});",
        'const earlySpan = earlyTracer.startSpan("early-after-registration");',
        'const lateSpan = trace.getTracer("late").startSpan("late-after-registration");',
        "const earlyAfter = earlySpan.isRecording();",
        "const lateAfter = lateSpan.isRecording();",
        "earlySpan.end();",
        "lateSpan.end();",
        'const parent = trace.getTracer("vendored").startSpan("vendored-parent");',
        "await context.with(trace.setSpan(ROOT_CONTEXT, parent), async () => {",
        "  await Promise.resolve();",
        '  authoredApi.trace.getTracer("authored").startSpan("authored-child").end();',
        "});",
        "parent.end();",
        'const child = endedSpans.find((span) => span.name === "authored-child");',
        "process.stdout.write(JSON.stringify({",
        "  before,",
        "  childParentSpanId: child?.parentSpanContext?.spanId,",
        "  childParentTraceId: child?.parentSpanContext?.traceId,",
        "  earlyAfter,",
        "  lateAfter,",
        "  parentSpanId: parent.spanContext().spanId,",
        "  parentTraceId: parent.spanContext().traceId,",
        "}));",
      ].join("\n"),
    ]);

    const result = JSON.parse(stdout) as {
      readonly before: boolean;
      readonly childParentSpanId: string;
      readonly childParentTraceId: string;
      readonly earlyAfter: boolean;
      readonly lateAfter: boolean;
      readonly parentSpanId: string;
      readonly parentTraceId: string;
    };
    expect(result).toMatchObject({ before: false, earlyAfter: true, lateAfter: true });
    expect(result.childParentTraceId).toBe(result.parentTraceId);
    expect(result.childParentSpanId).toBe(result.parentSpanId);
  });

  it("uses an installed @opentelemetry/api 1.10 peer at runtime and falls back to vendored when absent", async () => {
    const appDir = await createTemporaryDirectory("eve-otel-peer-runtime-");
    const previousVersion = await installDualBuildOpentelemetryApi(appDir);

    const apiUrl = pathToFileURL(
      join(COMPILED_VENDOR_ROOT, "@opentelemetry", "api", "index.js"),
    ).href;
    const vercelOtelUrl = pathToFileURL(
      join(COMPILED_VENDOR_ROOT, "@vercel", "otel", "index.js"),
    ).href;
    const { stdout: peerStdout } = await execFileAsync(
      process.execPath,
      [
        "--conditions=eve-source",
        "--input-type=module",
        "--eval",
        [
          'import { createRequire } from "node:module";',
          `const appRequire = createRequire(${JSON.stringify(join(appDir, "package.json"))});`,
          'const appApi = appRequire("@opentelemetry/api");',
          "appApi.diag.setLogger(new appApi.DiagConsoleLogger(), appApi.DiagLogLevel.WARN);",
          'const appEsmApi = await import("@opentelemetry/api");',
          'const cachedTracer = appEsmApi.trace.getTracer("cached-before-registration");',
          `const vendoredApi = await import(${JSON.stringify(apiUrl)});`,
          `const { registerOTel } = await import(${JSON.stringify(vercelOtelUrl)});`,
          "const endedSpans = [];",
          "registerOTel({",
          "  autoDetectResources: false,",
          "  instrumentations: [],",
          '  serviceName: "eve-peer-otel-test",',
          "  spanProcessors: [{ forceFlush: async () => {}, onEnd: (span) => endedSpans.push(span.name), onStart: () => {}, shutdown: async () => {} }],",
          "});",
          'const span = appApi.trace.getTracer("app").startSpan("app-span");',
          "const recording = span.isRecording();",
          "span.end();",
          'const cachedSpan = cachedTracer.startSpan("cached-span");',
          "const cachedRecording = cachedSpan.isRecording();",
          "cachedSpan.end();",
          'vendoredApi.trace.getTracer("eve").startSpan("eve-span").end();',
          "process.stdout.write(JSON.stringify({",
          "  globalVersion: globalThis[Symbol.for('opentelemetry.js.api.1')]?.version,",
          "  recording,",
          "  cachedRecording,",
          "  endedSpans,",
          "}));",
        ].join("\n"),
      ],
      {
        cwd: appDir,
        env: { ...process.env, EVE_DEV_WORKER_APP_ROOT: appDir },
      },
    );
    expect(JSON.parse(peerStdout)).toEqual({
      globalVersion: "1.10.0",
      recording: true,
      cachedRecording: true,
      endedSpans: ["app-span", "cached-span", "eve-span"],
    });

    const isolatedDir = await createTemporaryDirectory("eve-otel-fallback-runtime-");
    const copiedApiPath = join(isolatedDir, "api.mjs");
    await copyFile(join(COMPILED_VENDOR_ROOT, "@opentelemetry", "api", "index.js"), copiedApiPath);
    const { stdout: fallbackStdout } = await execFileAsync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        [
          `const api = await import(${JSON.stringify(pathToFileURL(copiedApiPath).href)});`,
          "api.diag.setLogger(new api.DiagConsoleLogger(), api.DiagLogLevel.WARN);",
          'const span = api.trace.getTracer("fallback").startSpan("noop");',
          "process.stdout.write(JSON.stringify({",
          "  globalVersion: globalThis[Symbol.for('opentelemetry.js.api.1')]?.version,",
          "  hasTraceId: typeof span.spanContext().traceId === 'string',",
          "}));",
        ].join("\n"),
      ],
      {
        cwd: isolatedDir,
        env: { ...process.env, EVE_DEV_WORKER_APP_ROOT: "" },
      },
    );
    expect(JSON.parse(fallbackStdout)).toEqual({
      globalVersion: previousVersion,
      hasTraceId: true,
    });
  });

  it("delegates app CommonJS and ESM tracers cached before registerOtelPipeline from a separate dev-worker app root", async () => {
    const appDir = await createTemporaryDirectory("eve-otel-dev-worker-app-");
    await installDualBuildOpentelemetryApi(appDir);
    const registrationUrl = pathToFileURL(
      join(DIST_SOURCE_ROOT, "instrumentation", "tracing", "eve", "otel-registration.js"),
    ).href;
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        [
          'import { createRequire } from "node:module";',
          `const appRequire = createRequire(${JSON.stringify(join(appDir, "package.json"))});`,
          'const appCjsApi = appRequire("@opentelemetry/api");',
          'const appEsmApi = await import("@opentelemetry/api");',
          'const cjsCached = appCjsApi.trace.getTracer("cjs-cached");',
          'const esmCached = appEsmApi.trace.getTracer("esm-cached");',
          `const { registerOtelPipeline } = await import(${JSON.stringify(registrationUrl)});`,
          "const endedSpans = [];",
          "const pipeline = registerOtelPipeline({",
          '  serviceName: "eve-dev-worker-otel-test",',
          "  otel: { spanProcessors: [{ forceFlush: async () => {}, onEnd: (span) => endedSpans.push(span.name), onStart: () => {}, shutdown: async () => {} }] },",
          "});",
          'cjsCached.startSpan("cjs-cached").end();',
          'esmCached.startSpan("esm-cached").end();',
          'appCjsApi.trace.getTracer("late").startSpan("cjs-late").end();',
          'appEsmApi.trace.getTracer("late").startSpan("esm-late").end();',
          "await pipeline.forceFlush();",
          "process.stdout.write(JSON.stringify(endedSpans));",
        ].join("\n"),
      ],
      {
        cwd: appDir,
        env: { ...process.env, EVE_DEV_WORKER_APP_ROOT: appDir },
      },
    );
    expect(JSON.parse(stdout)).toEqual(["cjs-cached", "esm-cached", "cjs-late", "esm-late"]);
  });

  it("does not generate source maps for vendored packages", async () => {
    const entries = await readdir(COMPILED_VENDOR_ROOT, {
      recursive: true,
    });
    const sourceMapFiles = entries.filter((entry) => entry.endsWith(".map"));
    const javaScriptFiles = entries.filter((entry) => entry.endsWith(".js"));
    const javaScriptSources = await Promise.all(
      javaScriptFiles.map((entry) => readFile(join(COMPILED_VENDOR_ROOT, entry), "utf8")),
    );

    expect(sourceMapFiles).toEqual([]);
    expect(javaScriptSources.some(containsSourceMapComment)).toBe(false);
  });

  it("keeps class expressions out of shared declarations in browser modules", async () => {
    const visited = new Set<string>();
    const pending = BROWSER_ENTRY_FILES.map((entry) => join(DIST_SOURCE_ROOT, entry));
    const joinedClasses: string[] = [];
    for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
      const path = relative(DIST_SOURCE_ROOT, file);
      if (visited.has(path)) continue;
      visited.add(path);
      const program = (await parseWithRolldownAst(file, await readFile(file, "utf8"))) as {
        body: {
          type: string;
          source?: { value: string } | null;
          declarations?: { id: { name?: string }; init: { type: string } | null }[];
        }[];
      };
      for (const statement of program.body) {
        if (statement.source) {
          const target = resolveDistImport(file, statement.source.value);
          if (target !== undefined) pending.push(target);
        }
        if (statement.type !== "VariableDeclaration") continue;
        for (const declarator of statement.declarations!.slice(0, -1)) {
          if (declarator.init?.type === "ClassExpression") {
            joinedClasses.push(`${path}: ${declarator.id.name}`);
          }
        }
      }
    }

    expect(visited).toContain("client/client-error.js");
    expect([...visited].some((path) => path.startsWith("compiled/_chunks/client/"))).toBe(true);
    expect(joinedClasses).toEqual([]);
  });

  it("emits no node_modules path under dist", async () => {
    const entries = await readdir(join(EVE_PACKAGE_ROOT, "dist"), { recursive: true });
    expect(entries.filter((entry) => entry.split(/[\\/]/u).includes("node_modules"))).toEqual([]);
  });

  it("copies the complete @vercel/blob declaration tree", async () => {
    const upstreamDeclarations = (await readdir(VERCEL_BLOB_DIST_ROOT, { recursive: true }))
      .filter((entry) => entry.endsWith(".d.ts"))
      .sort();
    const generatedStubNames = new Set(["_undici.d.ts"]);
    const vendoredDeclarations = (
      await readdir(join(COMPILED_VENDOR_ROOT, "@vercel/blob"), { recursive: true })
    )
      .filter((entry) => entry.endsWith(".d.ts") && !generatedStubNames.has(entry))
      .sort();

    expect(vendoredDeclarations).toEqual(upstreamDeclarations);
    await Promise.all(
      upstreamDeclarations.map(async (declaration) => {
        const [upstreamSource, vendoredSource] = await Promise.all([
          readFile(join(VERCEL_BLOB_DIST_ROOT, declaration), "utf8"),
          readFile(join(COMPILED_VENDOR_ROOT, "@vercel/blob", declaration), "utf8"),
        ]);
        expect(vendoredSource).toBe(
          rewriteDeclarationImports(upstreamSource, { undici: "./_undici.js" }),
        );
      }),
    );
  });

  it("copies @workflow/core declaration files from the installed package", async () => {
    const [indexDts, createHookDts, workflowDts, workflowIndexDts, runtimeRunDts] =
      await Promise.all([
        readFile(join(COMPILED_VENDOR_ROOT, "@workflow/core/index.d.ts"), "utf8"),
        readFile(join(COMPILED_VENDOR_ROOT, "@workflow/core/create-hook.d.ts"), "utf8"),
        readFile(join(COMPILED_VENDOR_ROOT, "@workflow/core/workflow.d.ts"), "utf8"),
        readFile(join(COMPILED_VENDOR_ROOT, "@workflow/core/workflow/index.d.ts"), "utf8"),
        readFile(join(COMPILED_VENDOR_ROOT, "@workflow/core/runtime/run.d.ts"), "utf8"),
      ]);

    expect(indexDts).toContain("Core utilities intended for import by user");
    expect(indexDts).toContain("from '#compiled/@workflow/errors/index.js'");
    expect(createHookDts).toContain("Creates a {@link Hook}");
    expect(workflowDts).toBe(
      `export * from "./workflow/index.js";\nexport type { PendingQueueDrain } from "./_workflow-vm.js";\n`,
    );
    expect(workflowIndexDts).toContain("from '#compiled/@workflow/errors/index.js'");
    expect(runtimeRunDts).toContain("from '../_workflow-serde.js'");
  });

  it("vendors the Workflow world targets selected by generated Nitro plugins", async () => {
    const [localWorld, vercelWorld] = await Promise.all([
      readFile(join(COMPILED_VENDOR_ROOT, "@workflow/world-local/index.js"), "utf8"),
      readFile(join(COMPILED_VENDOR_ROOT, "@workflow/world-vercel/index.js"), "utf8"),
    ]);

    expect(localWorld).toContain("createWorld");
    expect(vercelWorld).toContain("createWorld");
  });

  it("copies the complete stable @vercel/sandbox declaration tree", async () => {
    const [upstreamEntries, vendoredEntries] = await Promise.all([
      readdir(VERCEL_SANDBOX_DIST_ROOT, { recursive: true }),
      readdir(join(COMPILED_VENDOR_ROOT, "@vercel/sandbox"), { recursive: true }),
    ]);
    const upstreamDeclarations = upstreamEntries.filter((entry) => entry.endsWith(".d.ts")).sort();
    const generatedStubNames = new Set([
      "_async-retry.d.ts",
      "_vercel-drives.d.ts",
      "_workflow-serde.d.ts",
    ]);
    const vendoredDeclarations = vendoredEntries
      .filter((entry) => entry.endsWith(".d.ts") && !generatedStubNames.has(entry))
      .sort();

    expect(vendoredDeclarations).toEqual(upstreamDeclarations);

    const [upstreamIndex, vendoredIndex, vendoredSandbox, vendoredBaseClient, vendoredWithRetry] =
      await Promise.all([
        readFile(join(VERCEL_SANDBOX_DIST_ROOT, "index.d.ts"), "utf8"),
        readFile(join(COMPILED_VENDOR_ROOT, "@vercel/sandbox/index.d.ts"), "utf8"),
        readFile(join(COMPILED_VENDOR_ROOT, "@vercel/sandbox/sandbox.d.ts"), "utf8"),
        readFile(join(COMPILED_VENDOR_ROOT, "@vercel/sandbox/api-client/base-client.d.ts"), "utf8"),
        readFile(join(COMPILED_VENDOR_ROOT, "@vercel/sandbox/api-client/with-retry.d.ts"), "utf8"),
      ]);

    expect(vendoredIndex).toBe(
      upstreamIndex.replaceAll('from "@vercel/drives"', 'from "./_vercel-drives.js"'),
    );
    expect(vendoredSandbox).toContain('from "./_vercel-drives.js"');
    expect(vendoredSandbox).toContain('from "./_workflow-serde.js"');
    expect(vendoredWithRetry).toContain('from "../_async-retry.js"');
    expect(vendoredBaseClient).toContain('import "#compiled/zod/index.js"');
    expect(vendoredEntries.filter((entry) => entry.endsWith(".js"))).toEqual(["index.js"]);
  });

  it("copies AI SDK declarations from the installed packages without authored stubs", async () => {
    const packages = [
      {
        name: "@ai-sdk/anthropic",
        rewrites: {
          "@ai-sdk/provider": "#compiled/@ai-sdk/provider/index.js",
          "@ai-sdk/provider-utils": "#compiled/@ai-sdk/provider-utils/index.js",
          "zod/v4": "#compiled/zod/index.js",
        },
      },
      {
        name: "@ai-sdk/google",
        rewrites: {
          "@ai-sdk/provider": "#compiled/@ai-sdk/provider/index.js",
          "@ai-sdk/provider-utils": "#compiled/@ai-sdk/provider-utils/index.js",
          "zod/v4": "#compiled/zod/index.js",
        },
      },
      {
        name: "@ai-sdk/mcp",
        rewrites: {
          "@ai-sdk/provider": "#compiled/@ai-sdk/provider/index.js",
          "@ai-sdk/provider-utils": "#compiled/@ai-sdk/provider-utils/index.js",
          "zod/v4": "#compiled/zod/index.js",
        },
      },
      {
        name: "@ai-sdk/openai",
        rewrites: {
          "@ai-sdk/provider": "#compiled/@ai-sdk/provider/index.js",
          "@ai-sdk/provider-utils": "#compiled/@ai-sdk/provider-utils/index.js",
          "zod/v4": "#compiled/zod/index.js",
        },
      },
      {
        name: "@ai-sdk/otel",
        rewrites: {
          "@ai-sdk/provider": "#compiled/@ai-sdk/provider/index.js",
          "@ai-sdk/provider-utils": "#compiled/@ai-sdk/provider-utils/index.js",
          "@opentelemetry/api": "#compiled/@opentelemetry/api/index.js",
        },
      },
      {
        name: "@ai-sdk/provider",
        rewrites: {
          "json-schema": "#compiled/json-schema/index.js",
        },
      },
      {
        name: "@ai-sdk/provider-utils",
        rewrites: {
          "@ai-sdk/provider": "#compiled/@ai-sdk/provider/index.js",
          "@standard-schema/spec": "#compiled/@standard-schema/spec/index.js",
          "@workflow/serde": "#compiled/@workflow/serde/index.js",
          "eventsource-parser/stream": "#compiled/eventsource-parser/stream/index.js",
          "zod/v3": "#compiled/zod/index.js",
          "zod/v4": "#compiled/zod/index.js",
        },
      },
    ] as const;

    for (const packageDefinition of packages) {
      const upstreamRoot = dirname(require.resolve(`${packageDefinition.name}/package.json`));
      const [upstream, vendored] = await Promise.all([
        readFile(join(upstreamRoot, "dist/index.d.ts"), "utf8"),
        readFile(join(COMPILED_VENDOR_ROOT, packageDefinition.name, "index.d.ts"), "utf8"),
      ]);

      expect(vendored).toBe(rewriteDeclarationImports(upstream, packageDefinition.rewrites));
    }
  });

  it("copies AI SDK declaration dependencies from their installed packages", async () => {
    const jsonSchemaRoot = dirname(require.resolve("@types/json-schema/package.json"));
    const serdeRoot = dirname(dirname(require.resolve("@workflow/serde")));
    const eventSourceParserRoot = dirname(require.resolve("eventsource-parser/package.json"));
    const comparisons = [
      [join(jsonSchemaRoot, "index.d.ts"), join(COMPILED_VENDOR_ROOT, "json-schema/index.d.ts")],
      [
        join(serdeRoot, "dist/index.d.ts"),
        join(COMPILED_VENDOR_ROOT, "@workflow/serde/index.d.ts"),
      ],
      [
        join(eventSourceParserRoot, "dist/stream.d.ts"),
        join(COMPILED_VENDOR_ROOT, "eventsource-parser/stream/index.d.ts"),
      ],
    ] as const;

    for (const [upstreamPath, vendoredPath] of comparisons) {
      const [upstream, vendored] = await Promise.all([
        readFile(upstreamPath, "utf8"),
        readFile(vendoredPath, "utf8"),
      ]);
      expect(vendored).toBe(upstream);
    }
  });
});
