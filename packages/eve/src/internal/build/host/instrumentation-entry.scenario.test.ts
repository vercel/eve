import { execFile } from "node:child_process";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import { useTemporaryAppRoots, useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";
import { buildApplication } from "#internal/build/host.js";

vi.mock("#internal/build/host/vercel-build-prewarm.js", () => ({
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
afterEach(() => vi.unstubAllEnvs());

describe("instrumentation before the server entry", () => {
  it.each(["vercel", "node-server", "setup-failure"] as const)(
    "awaits asynchronous setup before application imports with %s",
    async (target) => {
      if (target === "vercel" || target === "setup-failure") {
        vi.stubEnv("VERCEL", "1");
        vi.stubEnv("VERCEL_DEPLOYMENT_ID", "");
      } else {
        vi.stubEnv("VERCEL", "");
      }
      const { appRoot } = await createAppRoot(`eve-instrumentation-entry-${target}-`, {
        files: {
          "package.json": JSON.stringify({
            name: `instrumentation-entry-${target}`,
            type: "module",
            dependencies: { "fixture-driver": "1.0.0" },
          }),
          "agent/agent.mjs":
            'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4-mini", build: { externalDependencies: ["fixture-driver"] } });',
          "agent/channels/eve.mjs":
            'import { eveChannel } from "eve/channels/eve";\nexport default eveChannel({ auth: () => ({ allowAgentInfo: true, principalId: "test" }) });',
          "agent/instructions.md": "Help Alice check her database.",
          "agent/tools/check.mjs": [
            'import { defineTool } from "eve/tools";',
            'import driver from "fixture-driver";',
            'export default defineTool({ description: "Check the database.", inputSchema: {}, execute: () => driver });',
          ].join("\n"),
          "agent/instrumentation/audit.mjs": [
            'import { setImmediate } from "node:timers/promises";',
            'import { defineInstrumentation } from "eve/instrumentation";',
            "export default defineInstrumentation({",
            "  async setup() {",
            "    await setImmediate();",
            ...(target === "setup-failure"
              ? ["    throw new Error('Instrumentation setup failed');"]
              : []),
            "    globalThis.instrumentationReady = true;",
            "    (globalThis.startup ??= []).push('instrumentation');",
            "  },",
            "  async shutdown() {",
            "    (globalThis.startup ??= []).push('shutdown');",
            "  },",
            "});",
          ].join("\n"),
          "node_modules/fixture-driver/package.json": JSON.stringify({
            name: "fixture-driver",
            version: "1.0.0",
            main: "index.cjs",
          }),
          "node_modules/fixture-driver/index.cjs": [
            "(globalThis.startup ??= []).push(`driver:${globalThis.instrumentationReady === true}`);",
            "module.exports = { ready: globalThis.instrumentationReady === true };",
          ].join("\n"),
        },
      });
      const output = await buildApplication(appRoot, { skipSandboxPrewarm: true });
      const entryFile =
        target === "node-server"
          ? join(output, "server", "index.mjs")
          : join(output, "functions", "__server.func", "index.mjs");
      const entry = pathToFileURL(entryFile).href;
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `globalThis.startup = [];
           try {
             const mod = await import(${JSON.stringify(entry)});
             if (${JSON.stringify(target)} === 'vercel') {
               if (typeof mod.default?.fetch !== 'function') throw new Error('Missing Vercel fetch handler');
               const res = await mod.default.fetch(new Request('http://localhost/eve/v1/info'), { waitUntil() {} });
               if (res.status !== 200) throw new Error(await res.text());
             } else if (${JSON.stringify(target)} === 'node-server') {
               const core = await import(${JSON.stringify(pathToFileURL(join(output, "server", "server-app.mjs")).href)});
               const res = await core.default.fetch(new Request('http://localhost/eve/v1/info'));
               if (res.status !== 200) throw new Error(await res.text());
               await core.app.hooks.callHook('close');
             }
           } catch (error) {
             globalThis.startup.push(error.message);
           }
           console.log('RESULT ' + JSON.stringify(globalThis.startup));
           process.exit(0);`,
        ],
        {
          cwd: appRoot,
          env: {
            ...process.env,
            HOST: "127.0.0.1",
            PORT: "0",
            VERCEL_DEPLOYMENT_ID: "dpl_instrumentation_entry_test",
          },
          timeout: 15_000,
        },
      );
      const result = stdout.split("\n").find((line) => line.startsWith("RESULT "));
      expect(JSON.parse(result!.slice("RESULT ".length))).toEqual(
        target === "setup-failure"
          ? ["Instrumentation setup failed"]
          : target === "node-server"
            ? ["instrumentation", "driver:true", "shutdown"]
            : ["instrumentation", "driver:true"],
      );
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
         console.log(JSON.stringify({ status: infoResponse.status, afterHealth, startup: globalThis.startup }));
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
