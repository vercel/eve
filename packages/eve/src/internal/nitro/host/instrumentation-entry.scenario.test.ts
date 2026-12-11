import { execFile } from "node:child_process";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { build, createNitro, prepare } from "nitro/builder";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useTemporaryAppRoots, useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import { createInstrumentationEntry } from "#internal/nitro/host/instrumentation-entry.js";
import { buildApplication } from "#internal/nitro/host.js";

vi.mock("#internal/nitro/host/vercel-build-prewarm.js", () => ({
  runVercelBuildPrewarm: async () => true,
}));

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const createDirectory = useTemporaryDirectories();
const createAppRoot = useTemporaryAppRoots();

async function installMockOpentelemetryApi(appRoot: string, version: string): Promise<void> {
  const sourceRoot = dirname(dirname(dirname(require.resolve("@opentelemetry/api"))));
  const targetRoot = join(appRoot, "node_modules", "@opentelemetry", "api");
  await mkdir(dirname(targetRoot), { recursive: true });
  await cp(sourceRoot, targetRoot, { recursive: true });
  const manifestPath = join(targetRoot, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { version: string };
  const previousVersion = manifest.version;
  manifest.version = version;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  for (const variant of ["esm", "esnext", "src"]) {
    const versionFile = join(targetRoot, "build", variant, "version.js");
    const source = await readFile(versionFile, "utf8");
    await writeFile(versionFile, source.replaceAll(previousVersion, version));
  }
}
const ENTRY_TARGETS = [
  "vercel-web",
  "vercel-node",
  "node-server",
  "node-middleware",
  "development",
  "setup-failure",
];

afterEach(() => vi.unstubAllEnvs());

describe("instrumentation before the Nitro entry", () => {
  it.each(ENTRY_TARGETS)(
    "awaits asynchronous setup before application imports with %s",
    async (target) => {
      const root = await createDirectory("eve-instrumentation-entry-");
      const driverDirectory = join(root, "node_modules", "fixture-driver");
      await mkdir(driverDirectory, { recursive: true });
      await writeFile(
        join(driverDirectory, "package.json"),
        JSON.stringify({ name: "fixture-driver", version: "1.0.0", main: "index.cjs" }),
      );
      await writeFile(
        join(driverDirectory, "index.cjs"),
        "globalThis.startup.push(`driver:${globalThis.instrumentationReady === true}`);",
      );
      const instrumentationPath = join(root, "instrumentation.mjs");
      await writeFile(
        instrumentationPath,
        [
          'import { setImmediate } from "node:timers/promises";',
          "await setImmediate();",
          ...(target === "setup-failure"
            ? ["throw new Error('Instrumentation setup failed');"]
            : []),
          "globalThis.instrumentationReady = true;",
          "globalThis.startup.push('instrumentation');",
          "export default app => {",
          "  app.hooks.hook('close', () => globalThis.startup.push('shutdown'));",
          "  globalThis.closeNitro = () => app.hooks.callHook('close');",
          "};",
        ].join("\n"),
      );
      const applicationPath = join(root, "application.mjs");
      await writeFile(applicationPath, 'import "fixture-driver"; export default () => {};');
      const entry = createInstrumentationEntry(instrumentationPath);
      const nitro = await createNitro({
        rootDir: root,
        dev: target === "development",
        preset: target.startsWith("node-") ? target : "vercel",
        vercel: { entryFormat: target === "vercel-node" ? "node" : "web" },
        logLevel: 0,
        plugins: [applicationPath, instrumentationPath],
        traceDeps: ["fixture-driver"],
        inlineDynamicImports: entry.inlineDynamicImports,
        modules: [entry.module],
        rolldownConfig: { external: ["fixture-driver"], plugins: [entry.plugin] },
      });

      try {
        await prepare(nitro);
        const compiled = new Promise<void>((resolve) =>
          nitro.hooks.hookOnce("compiled", () => resolve()),
        );
        await build(nitro);
        await compiled;
        const entry = pathToFileURL(join(nitro.options.output.serverDir, "index.mjs")).href;
        const { stdout } = await execFileAsync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `globalThis.startup = [];
           try {
             const { default: server, middleware } = await import(${JSON.stringify(entry)});
             await import(${JSON.stringify(entry)});
             if (${JSON.stringify(target)} === 'vercel-web' && typeof server.fetch !== 'function') throw new Error('Missing Vercel fetch handler');
             if (${JSON.stringify(target)} === 'vercel-node' && typeof server !== 'function') throw new Error('Missing Vercel Node handler');
             if (${JSON.stringify(target)} === 'node-middleware' && typeof middleware !== 'function') throw new Error('Missing Node middleware handler');
             if (${JSON.stringify(target)} === 'development' && typeof server.ipc.onClose !== 'function') throw new Error('Missing development close handler');
             await globalThis.closeNitro();
           } catch (error) {
             globalThis.startup.push(error.message);
           }
           console.log('RESULT ' + JSON.stringify(globalThis.startup));
           process.exit(0);`,
          ],
          {
            cwd: root,
            env: { ...process.env, NITRO_PORT: "0", NITRO_HOST: "127.0.0.1" },
            timeout: 10_000,
          },
        );
        const result = stdout.split("\n").find((line) => line.startsWith("RESULT "));
        expect(JSON.parse(result!.slice("RESULT ".length))).toEqual(
          target === "setup-failure"
            ? ["Instrumentation setup failed"]
            : ["instrumentation", "driver:true", "shutdown"],
        );
      } finally {
        await nitro.close();
      }
    },
  );

  it("registers the authored OTel pipeline before eve's external tool dependencies load", async () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "");
    const { appRoot } = await createAppRoot("eve-instrumentation-tool-dependency-", {
      files: {
        "package.json": JSON.stringify({
          name: "instrumentation-tool-dependency",
          type: "module",
          dependencies: { "fixture-driver": "1.0.0" },
        }),
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4-mini", build: { externalDependencies: ["fixture-driver"] } });',
        "agent/channels/eve.mjs":
          'import { eveChannel } from "eve/channels/eve";\nexport default eveChannel({ auth: () => ({ allowAgentInfo: true, principalId: "test" }) });',
        "agent/channels/probe.mjs": [
          'import { defineChannel, GET } from "eve/channels";',
          'export default defineChannel({ routes: [GET("/probe", async (_req, args) => Response.json(await args.describe()))] });',
        ].join("\n"),
        "agent/instructions.md": "Help Alice check her database.",
        "agent/tools/check.mjs": [
          'import { defineTool } from "eve/tools";',
          'import driver from "fixture-driver";',
          'export default defineTool({ description: "Check the database.", inputSchema: {}, execute: () => driver });',
        ].join("\n"),
        "agent/instrumentation/audit.mjs": [
          'import { setImmediate } from "node:timers/promises";',
          'import { defineInstrumentation } from "eve/instrumentation";',
          "export default defineInstrumentation({ async setup() {",
          "  await setImmediate();",
          "  globalThis.startup.push('setup');",
          "} });",
        ].join("\n"),
        "agent/instrumentation/otel.mjs": [
          'import { otel } from "eve/instrumentation/otel";',
          "export default otel({ instrumentations: [{",
          "  getConfig: () => ({ enabled: false }),",
          "  setTracerProvider() {}, setMeterProvider() {}, disable() {},",
          "  enable() { globalThis.instrumentationReady = true; globalThis.startup.push('instrumentation'); },",
          "}] });",
        ].join("\n"),
        "node_modules/fixture-driver/package.json": JSON.stringify({
          name: "fixture-driver",
          version: "1.0.0",
          main: "index.cjs",
        }),
        "node_modules/fixture-driver/index.cjs": [
          "const ready = globalThis.instrumentationReady === true;",
          "(globalThis.startup ??= []).push(`driver:${ready}`);",
          "module.exports = { ready };",
        ].join("\n"),
      },
    });
    const output = await buildApplication(appRoot, { skipSandboxPrewarm: false });
    for (const functionPath of ["__server.func", ".well-known/workflow/v1/flow.func"]) {
      const entry = pathToFileURL(join(output, "functions", functionPath, "index.mjs")).href;
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `globalThis.startup = [];
         const { default: server } = await import(${JSON.stringify(entry)});
         const healthResponse = await server.fetch(new Request('http://localhost/eve/v1/health'), { waitUntil() {} });
         if (healthResponse.status !== 200) throw new Error(await healthResponse.text());
         const afterHealth = [...globalThis.startup];
         const infoResponse = await server.fetch(new Request('http://localhost/eve/v1/info'), { waitUntil() {} });
         if (infoResponse.status !== 200) throw new Error(await infoResponse.text());
         const afterInfo = [...globalThis.startup];
         const probeResponse = await server.fetch(new Request('http://localhost/probe'), { waitUntil() {} });
         if (probeResponse.status !== 200) throw new Error(await probeResponse.text());
         console.log(JSON.stringify({ status: infoResponse.status, afterHealth, afterInfo, startup: globalThis.startup }));
         process.exit(0);`,
        ],
        {
          cwd: appRoot,
          env: { ...process.env, VERCEL_DEPLOYMENT_ID: "dpl_instrumentation_entry_test" },
          timeout: 10_000,
        },
      );
      expect(JSON.parse(stdout.trim())).toEqual({
        status: 200,
        afterHealth: ["setup", "instrumentation"],
        afterInfo: ["setup", "instrumentation"],
        startup: ["setup", "instrumentation", "driver:true"],
      });
    }
  });

  it("shares an app's @opentelemetry/api 1.10 install across authored setup and eve's OTel pipeline", async () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "");
    const { appRoot } = await createAppRoot("eve-instrumentation-otel-api-1-10-", {
      files: {
        "package.json": JSON.stringify({
          name: "instrumentation-otel-api-1-10",
          type: "module",
          dependencies: { "@opentelemetry/api": "1.10.0" },
        }),
        "agent/agent.mjs":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4-mini" });',
        "agent/instructions.md": "Help Alice check her notes.",
        "agent/instrumentation/otel.mjs": [
          'import { otel } from "eve/instrumentation/otel";',
          "export default otel({});",
        ].join("\n"),
        "agent/instrumentation/collector.mjs": [
          'import { otelIntegration } from "eve/instrumentation/otel";',
          "export default otelIntegration({",
          "  spanProcessors: [{",
          "    forceFlush: async () => {},",
          "    onEnd: (span) => { (globalThis.exportedSpans ??= []).push(span.name); },",
          "    onStart: () => {},",
          "    shutdown: async () => {},",
          "  }],",
          "});",
        ].join("\n"),
        "agent/instrumentation/startup.mjs": [
          'import { DiagConsoleLogger, DiagLogLevel, diag, trace } from "@opentelemetry/api";',
          'import { defineInstrumentation } from "eve/instrumentation";',
          "export default defineInstrumentation({",
          "  setup: () => {",
          "    diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.WARN);",
          '    globalThis.appTracer = trace.getTracer("app-startup");',
          "  },",
          "});",
        ].join("\n"),
      },
    });
    await installMockOpentelemetryApi(appRoot, "1.10.0");
    const output = await buildApplication(appRoot, { skipSandboxPrewarm: false });
    const neutralCwd = await createDirectory("eve-instrumentation-otel-cwd-");
    const entry = pathToFileURL(join(output, "functions", "__server.func", "index.mjs")).href;
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { default: server } = await import(${JSON.stringify(entry)});
         const response = await server.fetch(new Request('http://localhost/eve/v1/health'), { waitUntil() {} });
         if (response.status !== 200) throw new Error(await response.text());
         const span = globalThis.appTracer.startSpan('app.work');
         const recording = span.isRecording();
         span.end();
         const globalApi = globalThis[Symbol.for('opentelemetry.js.api.1')];
         console.log(JSON.stringify({
           status: response.status,
           globalVersion: globalApi?.version,
           recording,
           exportedSpans: globalThis.exportedSpans ?? [],
         }));
         process.exit(0);`,
      ],
      {
        cwd: neutralCwd,
        env: { ...process.env, VERCEL_DEPLOYMENT_ID: "dpl_instrumentation_otel_1_10_test" },
        timeout: 10_000,
      },
    );
    expect(JSON.parse(stdout.trim())).toEqual({
      status: 200,
      globalVersion: "1.10.0",
      recording: true,
      exportedSpans: ["app.work"],
    });
  });
});
