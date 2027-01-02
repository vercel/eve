import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  resolveInstalledPackageInfo,
  resolvePackageRoot,
} from "../../src/internal/application/package.js";
import { buildApplication } from "../../src/internal/build/host.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

vi.mock("../../src/internal/build/host/vercel-build-prewarm.js", () => ({
  runVercelBuildPrewarm: async () => true,
}));

const EVE_PACKAGE_INFO = resolveInstalledPackageInfo();
const EVE_PACKAGE_ROOT = resolvePackageRoot();
const createScratchDirectory = useTemporaryDirectories({ scope: "file" });
const DEPLOYABLE_BUILD_OPTIONS = { skipSandboxPrewarm: false } as const;

async function readJavaScriptModules(rootDirectory: string): Promise<Map<string, string>> {
  const entries = await readdir(rootDirectory, { recursive: true, withFileTypes: true });
  const modules = new Map<string, string>();
  for (const entry of entries) {
    if (entry.isFile() && (entry.name.endsWith(".mjs") || entry.name.endsWith(".js"))) {
      const path = join(entry.parentPath, entry.name);
      modules.set(path, await readFile(path, "utf8"));
    }
  }
  return modules;
}

async function readJavaScriptSource(rootDirectory: string): Promise<string> {
  return [...(await readJavaScriptModules(rootDirectory)).values()].join("\n");
}

async function readTracedDependencies(outputDir: string): Promise<Record<string, string>> {
  const path = join(outputDir, "server", "package.json");
  if (!existsSync(path)) {
    return {};
  }
  const packageJson = JSON.parse(await readFile(path, "utf8")) as {
    dependencies?: Record<string, string>;
  };
  return packageJson.dependencies ?? {};
}

async function writePackage(
  root: string,
  manifest: Record<string, unknown>,
  files: Record<string, string>,
): Promise<void> {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify(manifest, null, 2));
  for (const [name, source] of Object.entries(files)) {
    const filePath = join(root, name);
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, source);
  }
}

async function writeApp(input: {
  readonly label: string;
  readonly dependencies?: Record<string, string>;
  readonly files: Record<string, string>;
}): Promise<string> {
  const appRoot = await createScratchDirectory(`eve-app-${input.label}-build-`);
  await writePackage(
    appRoot,
    {
      dependencies: input.dependencies ?? {},
      name: `${input.label}-test`,
      private: true,
      type: "module",
    },
    {},
  );
  const files = {
    "agent/agent.ts":
      'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4-mini" });\n',
    "agent/instructions.md": `Verify ${input.label} output.\n`,
    ...input.files,
  };
  for (const [path, source] of Object.entries(files)) {
    await mkdir(join(appRoot, path, ".."), { recursive: true });
    await writeFile(join(appRoot, path), source);
  }
  return appRoot;
}

function expectNoLocalRuntimeInfrastructure(runtimeSource: string): void {
  expect(runtimeSource).not.toContain("dev-authored-source-watcher");
  expect(runtimeSource).not.toContain("chokidar");
  expect(runtimeSource).not.toContain("[eve:dev]");
  expect(runtimeSource).not.toContain("rollup:reload");
}

describe("self-hosted production output", () => {
  let outputDir: string;

  beforeAll(async () => {
    const appRoot = await writeApp({
      label: "self-hosted",
      dependencies: {
        "fixture-cjs-path-globals-dep": "1.0.0",
        "fixture-own-path-globals-dep": "1.0.0",
        "fixture-runtime-dep": "1.0.0",
      },
      files: {
        "agent/tools/use_runtime_dep.ts": [
          'import fixtureRuntimeDep from "fixture-runtime-dep";',
          "",
          "export default {",
          '  description: "Use the fixture runtime dependency.",',
          "  execute() {",
          "    return fixtureRuntimeDep;",
          "  },",
          "};",
          "",
        ].join("\n"),
        "agent/tools/use_path_globals_deps.ts": [
          'import pathGlobals from "fixture-cjs-path-globals-dep";',
          'import ownPathGlobals from "fixture-own-path-globals-dep";',
          "",
          "export default {",
          '  description: "Use the fixture path globals dependencies.",',
          "  execute() {",
          "    return { ownPathGlobals, pathGlobals };",
          "  },",
          "};",
          "",
        ].join("\n"),
      },
    });
    await writePackage(
      join(appRoot, "node_modules", "fixture-runtime-dep"),
      {
        exports: { ".": "./index.js" },
        name: "fixture-runtime-dep",
        type: "module",
        version: "1.0.0",
      },
      {
        "index.js": 'export const label = "fixture-runtime-dep";\nexport default {\n  label,\n};\n',
      },
    );
    await writePackage(
      join(appRoot, "node_modules", "fixture-cjs-path-globals-dep"),
      {
        exports: { ".": "./index.cjs" },
        main: "./index.cjs",
        name: "fixture-cjs-path-globals-dep",
        version: "1.0.0",
      },
      {
        "index.cjs": [
          "module.exports = { dirname: __dirname, filename: __filename };",
          "globalThis.__fixtureCjsPathGlobals = module.exports;",
          "",
        ].join("\n"),
      },
    );
    await writePackage(
      join(appRoot, "node_modules", "fixture-own-path-globals-dep"),
      {
        exports: { ".": "./index.js" },
        name: "fixture-own-path-globals-dep",
        type: "module",
        version: "1.0.0",
      },
      {
        "index.js": [
          'import { join } from "node:path";',
          "",
          'const __dirname = join("fixture-own", "dirname");',
          'const __filename = join(__dirname, "index.js");',
          "",
          "globalThis.__fixtureOwnPathGlobals = { dirname: __dirname, filename: __filename };",
          "export default globalThis.__fixtureOwnPathGlobals;",
          "",
        ].join("\n"),
      },
    );
    outputDir = await buildApplication(appRoot, DEPLOYABLE_BUILD_OPTIONS);
  });

  it("bundles authored app runtime dependencies without traced node_modules copies", async () => {
    const tracedDependencies = await readTracedDependencies(outputDir);
    const serverSource = await readJavaScriptSource(join(outputDir, "server"));

    expect(tracedDependencies).not.toHaveProperty("fixture-runtime-dep");
    expect(tracedDependencies).not.toHaveProperty(EVE_PACKAGE_INFO.name);
    expect(existsSync(join(outputDir, "server", "node_modules", "fixture-runtime-dep"))).toBe(
      false,
    );
    expect(serverSource).toContain('"fixture-runtime-dep"');
    expect(serverSource).not.toContain('export const label = "fixture-runtime-dep";');
  });

  it("provides CommonJS path globals to bundled dependencies", async () => {
    const serverDirectory = await realpath(join(outputDir, "server"));
    const chunks = [...(await readJavaScriptModules(serverDirectory)).entries()];
    const findChunk = (marker: string) => chunks.find(([, source]) => source.includes(marker))?.[0];
    const commonJsChunk = findChunk("__fixtureCjsPathGlobals");
    const ownChunk = findChunk("__fixtureOwnPathGlobals");

    expect(commonJsChunk).toBeDefined();
    expect(ownChunk).toBeDefined();
    expect(existsSync(join(serverDirectory, "node_modules", "fixture-cjs-path-globals-dep"))).toBe(
      false,
    );
    const chunkUrls = [commonJsChunk!, ownChunk!].map((path) => pathToFileURL(path).href);
    const probe = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `for (const chunkUrl of ${JSON.stringify(chunkUrls)}) {
  for (const exported of Object.values(await import(chunkUrl))) {
    if (typeof exported === "function" && exported.length === 0) exported();
  }
}
process.stdout.write(JSON.stringify({
  commonJs: globalThis.__fixtureCjsPathGlobals,
  own: globalThis.__fixtureOwnPathGlobals,
}));`,
      ],
      { encoding: "utf8" },
    );
    expect(probe.status, probe.stderr).toBe(0);
    expect(JSON.parse(probe.stdout)).toEqual({
      commonJs: { dirname: dirname(commonJsChunk!), filename: commonJsChunk },
      own: {
        dirname: join("fixture-own", "dirname"),
        filename: join("fixture-own", "dirname", "index.js"),
      },
    });
  });

  it("leaves out the generated JavaScript sandbox and just-bash when nothing selects them", async () => {
    const tracedDependencies = await readTracedDependencies(outputDir);
    const serverEntries = await readdir(join(outputDir, "server"), { recursive: true });

    expect(await readJavaScriptSource(join(outputDir, "server"))).not.toContain(
      "[Unprintable QuickJS value]",
    );
    expect(tracedDependencies).not.toHaveProperty("run");
    expect(tracedDependencies).not.toHaveProperty("just-bash");
    expect(tracedDependencies).not.toHaveProperty("quickjs-emscripten");
    expect(serverEntries.filter((entry) => entry.includes("just-bash"))).toEqual([]);
  });

  it("does not bundle local-only runtime infrastructure", async () => {
    expectNoLocalRuntimeInfrastructure(await readJavaScriptSource(join(outputDir, "server")));
  });
});

describe("hosted Vercel output", () => {
  let outputDir: string;

  beforeAll(async () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "");
    const appRoot = await writeApp({
      label: "hosted",
      dependencies: { "fixture-instrumentation-dep": "1.0.0" },
      files: {
        "agent/skills/weather.md": "---\ndescription: Weather help.\n---\n",
        "agent/instrumentation/dependency.ts": [
          'import fixtureInstrumentationDep from "fixture-instrumentation-dep";',
          'import { defineInstrumentation } from "eve/instrumentation";',
          "",
          "export default defineInstrumentation({",
          "  setup() {",
          "    (globalThis as Record<string, unknown>).__fixtureInstrumentationDep =",
          "      fixtureInstrumentationDep;",
          "  },",
          "});",
          "",
        ].join("\n"),
      },
    });
    await writePackage(
      join(appRoot, "node_modules", "fixture-instrumentation-dep"),
      {
        dependencies: { "fixture-instrumentation-helper": "1.0.0" },
        exports: { ".": "./index.js" },
        name: "fixture-instrumentation-dep",
        type: "module",
        version: "1.0.0",
      },
      {
        "index.js":
          'import helper from "fixture-instrumentation-helper";\n\nexport default helper;\n',
      },
    );
    await writePackage(
      join(appRoot, "node_modules", "fixture-instrumentation-helper"),
      {
        exports: { ".": "./index.js" },
        name: "fixture-instrumentation-helper",
        type: "module",
        version: "1.0.0",
      },
      {
        "index.js":
          'export const label = "fixture-instrumentation-helper";\nexport default {\n  label,\n};\n',
      },
    );
    outputDir = await buildApplication(appRoot, DEPLOYABLE_BUILD_OPTIONS);
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rewrites framework tool executors into the server function", async () => {
    const functionEntries = await readdir(join(outputDir, "functions"), { recursive: true });
    const serverSource = await readJavaScriptSource(join(outputDir, "functions", "__server.func"));

    expect(serverSource).not.toContain("../sandbox/runtime/bash.js");
    expect(serverSource).not.toContain("../execution/skills/activate.js");
    expect(serverSource).not.toContain("../execution/web-fetch/execute.js");
    for (const bundler of ["esbuild", "rolldown"]) {
      expect(functionEntries.some((entry) => entry.includes(`node_modules/${bundler}`))).toBe(
        false,
      );
      expect(functionEntries.some((entry) => entry.includes(`node_modules/.nf3/${bundler}`))).toBe(
        false,
      );
      expect(serverSource).not.toContain(`import("${bundler}")`);
    }
    expect(serverSource).toContain("Execute a shell command in the workspace.");
    expect(serverSource).toContain("is a connection, not a skill.");
    expect(serverSource).toContain("URL must start with https://");
  });

  it("serves health without local-only runtime infrastructure", async () => {
    const runtimeSource = await readJavaScriptSource(join(outputDir, "functions"));
    expectNoLocalRuntimeInfrastructure(runtimeSource);
    expect(runtimeSource).not.toContain("[world-local]");
    expect(runtimeSource).not.toContain("[Unprintable QuickJS value]");

    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_hosted_no_dev_runtime_test");
    const serverModule = (await import(
      `${pathToFileURL(join(outputDir, "functions", "__server.func", "index.mjs")).href}?test=${Date.now()}`
    )) as {
      default: { fetch(request: Request, context: { waitUntil(): void }): Promise<Response> };
    };
    const healthResponse = await serverModule.default.fetch(
      new Request("https://example.com/eve/v1/health"),
      { waitUntil() {} },
    );
    expect(healthResponse.status).toBe(200);
  });

  it("loads instrumentation runtime dependencies from the server function", async () => {
    const serverFunctionDirectory = join(outputDir, "functions", "__server.func");
    const instrumentationModule = [
      ...(await readJavaScriptModules(serverFunctionDirectory)).entries(),
    ].find(
      ([path, source]) =>
        !path.startsWith(join(serverFunctionDirectory, "node_modules")) &&
        (source.includes("__fixtureInstrumentationDep") ||
          source.includes("fixture-instrumentation-dep")),
    );

    expect(instrumentationModule).toBeDefined();
    const probe = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(pathToFileURL(instrumentationModule![0]).href)});
process.stdout.write(JSON.stringify(globalThis.__fixtureInstrumentationDep ?? null));`,
      ],
      { encoding: "utf8" },
    );
    expect(probe.status, probe.stderr).toBe(0);
    expect(JSON.parse(probe.stdout)).toEqual({ label: "fixture-instrumentation-helper" });
  });
});

describe("the workflow factory", () => {
  let outputDir: string;

  beforeAll(async () => {
    const appRoot = await writeApp({
      label: "workflow-factory",
      files: {
        "agent/subagents/researcher/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ description: "Research.", model: "openai/gpt-5.4-mini" });\n',
        "agent/subagents/researcher/instructions.md": "Research the request.\n",
        "agent/tools/workflow.ts":
          'import { workflow } from "eve/tools/workflow";\n\nexport default workflow({ agents: ["researcher"], maxSubagents: 6 });\n',
      },
    });
    outputDir = await buildApplication(appRoot, DEPLOYABLE_BUILD_OPTIONS);
  });

  it("bundles the generated JavaScript sandbox inline, never traced", async () => {
    const tracedDependencies = await readTracedDependencies(outputDir);

    expect(await readJavaScriptSource(join(outputDir, "server"))).toContain(
      "[Unprintable QuickJS value]",
    );
    expect(tracedDependencies).not.toHaveProperty("run");
    expect(tracedDependencies).not.toHaveProperty("quickjs-emscripten");
  });
});

describe("a just-bash sandbox config", () => {
  it("traces the just-bash engine into the output", async () => {
    const appRoot = await writeApp({
      label: "just-bash",
      files: {
        "agent/sandbox.ts": [
          'import { defineSandbox } from "eve/sandbox";',
          'import { JustBashSandbox } from "eve/sandbox/just-bash";',
          "",
          "export const environment = JustBashSandbox.environment();",
          "export default defineSandbox(() => environment.open());",
          "",
        ].join("\n"),
      },
    });
    await mkdir(join(appRoot, "node_modules"), { recursive: true });
    await symlink(EVE_PACKAGE_ROOT, join(appRoot, "node_modules", "eve"), "dir");

    const outputDir = await buildApplication(appRoot, DEPLOYABLE_BUILD_OPTIONS);

    expect(await readTracedDependencies(outputDir)).toHaveProperty("just-bash");
    expect(existsSync(join(outputDir, "server", "node_modules", "just-bash"))).toBe(true);
  });

  it("traces scoped ESM-only externalDependencies and preserves conflicting transitive versions", async () => {
    const appRoot = await writeApp({
      label: "external-deps-multiversion",
      dependencies: {
        "@fixture/esm-ext": "1.0.0",
        "fixture-ext-b": "1.0.0",
      },
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          "export default defineAgent({",
          '  model: "openai/gpt-5.4-mini",',
          '  build: { externalDependencies: ["@fixture/esm-ext", "fixture-ext-b"] },',
          "});",
          "",
        ].join("\n"),
        "agent/tools/use_ext.ts": [
          'import a from "@fixture/esm-ext";',
          'import b from "fixture-ext-b";',
          'export default { description: "Use externals.", execute() { return { a, b }; } };',
          "",
        ].join("\n"),
      },
    });
    await writePackage(
      join(appRoot, "node_modules", "@fixture", "esm-ext"),
      {
        dependencies: { "shared-leaf": "1.0.0" },
        exports: { ".": { import: "./dist/index.mjs" } },
        name: "@fixture/esm-ext",
        type: "module",
        version: "1.0.0",
      },
      {
        "dist/index.mjs": 'import leaf from "shared-leaf";\nexport default `a:${leaf}`;\n',
        "dist/index.d.ts": "export default string;\n",
      },
    );
    await writePackage(
      join(appRoot, "node_modules", "@fixture", "esm-ext", "node_modules", "shared-leaf"),
      {
        exports: { ".": "./index.mjs" },
        name: "shared-leaf",
        type: "module",
        version: "1.0.0",
      },
      { "index.mjs": 'export default "v1";\n' },
    );
    await writePackage(
      join(appRoot, "node_modules", "fixture-ext-b"),
      {
        dependencies: { "shared-leaf": "2.0.0" },
        exports: { ".": "./index.mjs" },
        name: "fixture-ext-b",
        type: "module",
        version: "1.0.0",
      },
      { "index.mjs": 'import leaf from "shared-leaf";\nexport default `b:${leaf}`;\n' },
    );
    await writePackage(
      join(appRoot, "node_modules", "fixture-ext-b", "node_modules", "shared-leaf"),
      {
        exports: { ".": "./index.mjs" },
        name: "shared-leaf",
        type: "module",
        version: "2.0.0",
      },
      { "index.mjs": 'export default "v2";\n' },
    );
    await symlink(EVE_PACKAGE_ROOT, join(appRoot, "node_modules", "eve"), "dir");

    const outputDir = await buildApplication(appRoot, { skipSandboxPrewarm: true });
    expect(await readTracedDependencies(outputDir)).toMatchObject({
      "@fixture/esm-ext": "1.0.0",
      "fixture-ext-b": "1.0.0",
    });
    expect(
      existsSync(
        join(outputDir, "server", "node_modules", "@fixture", "esm-ext", "dist", "index.d.ts"),
      ),
    ).toBe(false);

    const probe = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const a = (await import("@fixture/esm-ext")).default;
const b = (await import("fixture-ext-b")).default;
process.stdout.write(JSON.stringify({ a, b }));`,
      ],
      { cwd: join(outputDir, "server"), encoding: "utf8" },
    );
    expect(probe.status, probe.stderr).toBe(0);
    expect(JSON.parse(probe.stdout)).toEqual({ a: "a:v1", b: "b:v2" });
  });
});
