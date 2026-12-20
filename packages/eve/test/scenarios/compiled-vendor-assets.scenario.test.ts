import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const execFileAsync = promisify(execFile);
const createTemporaryDirectory = useTemporaryDirectories();
const require = createRequire(import.meta.url);

const EVE_PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DIST_ROOT = join(EVE_PACKAGE_ROOT, "dist");
const DIST_SOURCE_ROOT = join(DIST_ROOT, "src");
const DIST_VENDOR_ROOT = join(DIST_ROOT, "vendor");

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
  await writeFile(
    join(appDir, "package.json"),
    JSON.stringify({ name: "otel-peer-app", type: "module" }),
  );
  return previousVersion;
}

describe("dist/vendor build assets", () => {
  it("emits SBOM, third-party notices, zero package.json, zero node_modules, and zero source maps", async () => {
    const entries = await readdir(DIST_VENDOR_ROOT, { recursive: true });
    expect(entries.filter((entry) => entry.endsWith(".map"))).toEqual([]);
    expect(entries.filter((entry) => entry.endsWith("package.json"))).toEqual([]);
    expect(entries.filter((entry) => entry.split(/[\\/]/u).includes("node_modules"))).toEqual([]);

    const sbom = JSON.parse(await readFile(join(DIST_VENDOR_ROOT, "sbom.cdx.json"), "utf8")) as {
      readonly bomFormat: string;
      readonly components: ReadonlyArray<{ readonly name: string; readonly version: string }>;
    };
    expect(sbom.bomFormat).toBe("CycloneDX");
    expect(sbom.components.length).toBeGreaterThan(20);

    const notices = await readFile(join(DIST_ROOT, "THIRD_PARTY_NOTICES.txt"), "utf8");
    expect(notices).toContain("THIRD-PARTY SOFTWARE NOTICES AND INFORMATION");
    expect(existsSync(join(DIST_VENDOR_ROOT, "windows.ps1"))).toBe(true);
  });

  it("shares the OpenTelemetry provider registered through @vercel/otel", async () => {
    const vercelOtelUrl = pathToFileURL(join(DIST_VENDOR_ROOT, "vercel-otel.js")).href;
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        [
          'import { createRequire } from "node:module";',
          'import { ROOT_CONTEXT, context, trace } from "@opentelemetry/api";',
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
      ],
      { cwd: EVE_PACKAGE_ROOT },
    );
    const result = JSON.parse(stdout) as {
      readonly before: boolean;
      readonly childParentSpanId?: string;
      readonly childParentTraceId?: string;
      readonly earlyAfter: boolean;
      readonly lateAfter: boolean;
      readonly parentSpanId: string;
      readonly parentTraceId: string;
    };
    expect(result.before).toBe(false);
    expect(result.earlyAfter).toBe(true);
    expect(result.lateAfter).toBe(true);
    expect(result.childParentTraceId).toBe(result.parentTraceId);
    expect(result.childParentSpanId).toBe(result.parentSpanId);
  });

  it("delegates app CommonJS and ESM tracers cached before registerOtelPipeline from a separate dev-worker app root", async () => {
    const appDir = await createTemporaryDirectory("eve-otel-dev-worker-app-");
    await installDualBuildOpentelemetryApi(appDir);
    const hookUrl = pathToFileURL(
      join(DIST_SOURCE_ROOT, "internal", "package-imports-hook.js"),
    ).href;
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
          `await import(${JSON.stringify(hookUrl)});`,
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

  it("vendors workflow worlds and supports synchronous require() without top-level await", async () => {
    const [localWorld, vercelWorld] = await Promise.all([
      readFile(join(DIST_VENDOR_ROOT, "workflow-world-local.js"), "utf8"),
      readFile(join(DIST_VENDOR_ROOT, "workflow-world-vercel.js"), "utf8"),
    ]);
    expect(localWorld.length).toBeGreaterThan(0);
    expect(vercelWorld.length).toBeGreaterThan(0);

    const localWrapper = require(join(DIST_SOURCE_ROOT, "hosts", "workflow", "world-local.js")) as {
      readonly createWorld?: unknown;
    };
    const vercelFacade = require(join(DIST_VENDOR_ROOT, "workflow-world-vercel.js")) as {
      readonly createWorld?: unknown;
    };
    expect(typeof localWrapper.createWorld).toBe("function");
    expect(typeof vercelFacade.createWorld).toBe("function");
  });

  it("keeps all browser client entrypoint closures free of Zod, dist/vendor, and Node builtins", async () => {
    const { collectModuleSpecifiers, loadRolldownParseAst, ZERO_ZOD_BROWSER_ENTRY_STEMS } =
      (await import(pathToFileURL(join(EVE_PACKAGE_ROOT, "scripts", "rolldown.mjs")).href)) as {
        readonly ZERO_ZOD_BROWSER_ENTRY_STEMS: readonly string[];
        readonly collectModuleSpecifiers: (ast: unknown) => readonly string[];
        readonly loadRolldownParseAst: () => Promise<{
          readonly parseAst: (
            code: string,
            options: {
              readonly astType: string;
              readonly lang: string;
              readonly sourceType: string;
            },
            filename: string,
          ) => unknown;
        }>;
      };
    const { parseAst } = await loadRolldownParseAst();
    const violations: string[] = [];

    for (const stem of ZERO_ZOD_BROWSER_ENTRY_STEMS) {
      const entry = join(DIST_SOURCE_ROOT, `${stem}.js`);
      const visited = new Set<string>();
      const queue = [entry];
      while (queue.length > 0) {
        const file = queue.pop()!;
        if (visited.has(file) || !existsSync(file)) continue;
        visited.add(file);
        const source = await readFile(file, "utf8");
        const rel = relative(EVE_PACKAGE_ROOT, file).replaceAll("\\", "/");
        const ast = parseAst(source, { astType: "ts", lang: "js", sourceType: "module" }, rel);
        for (const spec of collectModuleSpecifiers(ast)) {
          if (spec.startsWith("node:") || isBuiltin(spec)) {
            violations.push(`${stem}: reaches Node builtin ${spec} via ${rel}`);
          } else if (spec === "zod" || spec.startsWith("zod/")) {
            violations.push(`${stem}: reaches Zod ${spec} via ${rel}`);
          } else if (spec.startsWith(".")) {
            const target = resolve(dirname(file), spec.split(/[?#]/u, 1)[0]!);
            const relVendor = relative(DIST_VENDOR_ROOT, target).replaceAll("\\", "/");
            if (!relVendor.startsWith("..")) {
              violations.push(`${stem}: reaches dist/vendor/${relVendor} via ${rel}`);
            } else if (!visited.has(target)) {
              queue.push(target);
            }
          }
        }
      }
      expect(visited.size).toBeGreaterThan(0);
    }

    expect(violations).toEqual([]);
  });
});
