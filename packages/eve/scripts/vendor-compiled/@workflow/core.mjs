import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import {
  buildOpaqueTypesStub,
  buildUniqueSymbolStub,
  collectFilesRecursively,
  createDeclarationCopier,
} from "../_shared.mjs";

const WORKFLOW_VM_DECLARATION = "_workflow-vm.d.ts";

async function discoverDeclarationFiles({ distDir }) {
  const files = await collectFilesRecursively(distDir, [".d.ts"]);
  return files
    .map((file) => relative(distDir, file).replaceAll("\\", "/"))
    .sort()
    .map((file) => ({
      source: file,
      output: file === "workflow.d.ts" ? WORKFLOW_VM_DECLARATION : file,
    }));
}

function buildMsStub(names, moduleName) {
  const lines = [
    `// Auto-generated stub for \`${moduleName}\` types referenced by a vendored .d.ts.`,
    `// Emitted by scripts/vendor-compiled/@workflow/core.mjs.`,
    ``,
  ];
  for (const name of [...names].sort()) {
    if (name === "StringValue") {
      lines.push(`export type StringValue = string;`);
    } else {
      lines.push(`export type ${name} = unknown;`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function buildWorkflowUtilsStub(names, moduleName) {
  const lines = [
    `// Auto-generated stub for \`${moduleName}\` types referenced by a vendored .d.ts.`,
    `// Emitted by scripts/vendor-compiled/@workflow/core.mjs.`,
    ``,
  ];
  for (const name of [...names].sort()) {
    if (name === "PromiseWithResolvers") {
      lines.push(
        `export interface PromiseWithResolvers<T = unknown> {`,
        `  promise: Promise<T>;`,
        `  resolve(value: T | PromiseLike<T>): void;`,
        `  reject(reason?: unknown): void;`,
        `}`,
      );
    } else {
      lines.push(`export type ${name} = unknown;`);
    }
  }
  return `${lines.join("\n")}\n`;
}

const copyDeclarations = createDeclarationCopier({
  files: discoverDeclarationFiles,
  rewrites: {
    "@opentelemetry/api": {
      kind: "vendored",
      compiledPath: "@opentelemetry/api",
    },
    "@standard-schema/spec": {
      kind: "vendored",
      compiledPath: "@standard-schema/spec",
    },
    "@workflow/errors": {
      kind: "vendored",
      compiledPath: "@workflow/errors",
    },
    "@workflow/serde": {
      kind: "stub",
      stubBaseName: "_workflow-serde",
      build: buildUniqueSymbolStub,
    },
    "@workflow/utils": {
      kind: "stub",
      stubBaseName: "_workflow-utils",
      build: buildWorkflowUtilsStub,
    },
    "@workflow/world": {
      kind: "vendored",
      compiledPath: "@workflow/world",
    },
    "@workflow/world/attributes-validation": {
      kind: "vendored",
      compiledPath: "@workflow/world",
    },
    devalue: {
      kind: "stub",
      stubBaseName: "_devalue",
      build: buildOpaqueTypesStub,
    },
    ms: {
      kind: "stub",
      stubBaseName: "_ms",
      build: buildMsStub,
    },
    zod: {
      kind: "vendored",
      compiledPath: "zod",
    },
    "quickjs-wasi": {
      kind: "stub",
      stubBaseName: "_quickjs-wasi",
      build: buildOpaqueTypesStub,
    },
  },
});

const CORE_WORLD_FACTORY_STUB_ID = "\0eve-core-world-factory-stub";

function stubCoreWorldFactories() {
  return {
    name: "eve:stub-core-world-factories",
    resolveId(source, importer) {
      if (source !== "@workflow/world-local" && source !== "@workflow/world-vercel") return null;
      if (typeof importer !== "string") return null;
      if (!importer.replaceAll("\\", "/").includes("/@workflow/core/")) return null;
      return CORE_WORLD_FACTORY_STUB_ID;
    },
    load(id) {
      if (id !== CORE_WORLD_FACTORY_STUB_ID) return null;
      return [
        "export function createWorld() {",
        '  throw new Error("Unsupported in eve: @workflow/core createWorld(). ' +
          'eve selects and wires the workflow world explicitly at build time.");',
        "}",
        "",
      ].join("\n");
    },
  };
}

const QUICKJS_ASSETS_SOURCE = `import { createHash } from "node:crypto";
import { quickjsAssetDigests } from "./quickjs-assets.generated.js";

function vendoredAssetCandidates(name) {
  if (typeof import.meta.url !== "string" || import.meta.url.length === 0) return [];
  try {
    return [
      new URL(\`../quickjs-assets/\${name}\`, import.meta.url),
      new URL(\`../../@workflow/core/quickjs-assets/\${name}\`, import.meta.url),
      new URL(\`./quickjs-assets/\${name}\`, import.meta.url),
    ];
  } catch {
    return [];
  }
}

function installedLoader() {
  const { createRequire } = process.getBuiltinModule("node:module");
  const { readFile } = process.getBuiltinModule("node:fs/promises");
  const { dirname, join } = process.getBuiltinModule("node:path");
  let quickjsRequire;
  let eveRoot;
  const resolveQuickjsRequire = () => {
    if (quickjsRequire !== undefined) return quickjsRequire;
    const pkg = "quickjs-wasi";
    if (typeof import.meta.url === "string" && import.meta.url.length > 0) {
      try {
        const req = createRequire(import.meta.url);
        req.resolve(pkg);
        quickjsRequire = req;
        return req;
      } catch {}
    }
    try {
      let req = createRequire(join(process.cwd(), "package.json"));
      try {
        req = createRequire(req.resolve("workflow"));
      } catch {}
      req = createRequire(req.resolve("@workflow/core"));
      req.resolve(pkg);
      quickjsRequire = req;
      return req;
    } catch {
      quickjsRequire = null;
      return null;
    }
  };
  const resolveEveRoot = () => {
    if (eveRoot !== undefined) return eveRoot;
    const roots = [
      ...(typeof import.meta.url === "string" && import.meta.url.length > 0
        ? [import.meta.url]
        : []),
      join(process.cwd(), "package.json"),
    ];
    for (const anchor of roots) {
      try {
        const req = createRequire(anchor);
        eveRoot = dirname(req.resolve("eve/package.json"));
        return eveRoot;
      } catch {}
    }
    eveRoot = null;
    return null;
  };
  return async (name) => {
    for (const candidate of vendoredAssetCandidates(name)) {
      try {
        return await readFile(candidate);
      } catch {}
    }
    const root = resolveEveRoot();
    if (root !== null) {
      for (const rel of [
        join(root, "dist", "src", "compiled", "@workflow", "core", "quickjs-assets", name),
        join(root, ".generated", "compiled", "@workflow", "core", "quickjs-assets", name),
      ]) {
        try {
          return await readFile(rel);
        } catch {}
      }
    }
    const req = resolveQuickjsRequire();
    if (req !== null) {
      return await readFile(req.resolve(\`quickjs-wasi/\${name}\`));
    }
    throw new Error(
      \`QuickJS workflow asset "\${name}" was not found. Enable QuickJS at build time with WORKFLOW_VM=quickjs or experimental.workflow.vm: "quickjs" in agent.ts, and rebuild.\`,
    );
  };
}

export async function readQuickJSAssets(loadAsset = installedLoader()) {
  const entries = await Promise.all(
    Object.entries(quickjsAssetDigests).map(async ([name, digest]) => {
      const bytes = await loadAsset(name);
      if (createHash("sha256").update(bytes).digest("hex") !== digest) {
        throw new Error(\`QuickJS asset \${name} does not match the installed engine\`);
      }
      return [name, bytes];
    }),
  );
  return Object.fromEntries(entries);
}
`;

function patchCoreQuickJSAssetsLoader() {
  return {
    name: "eve:patch-core-quickjs-assets-loader",
    transform(_code, id) {
      if (!id.replaceAll("\\", "/").endsWith("/@workflow/core/dist/runtime/quickjs-assets.js")) {
        return null;
      }
      return { code: QUICKJS_ASSETS_SOURCE, map: null };
    },
  };
}

async function copyQuickJSAssets({ destinationRoot, packageInfo }) {
  const generatedAssetsUrl = pathToFileURL(
    join(packageInfo.packageRoot, "dist", "runtime", "quickjs-assets.generated.js"),
  ).href;
  const { quickjsAssetDigests } = await import(generatedAssetsUrl);
  const coreRequire = createRequire(join(packageInfo.packageRoot, "package.json"));
  const assetsRoot = join(destinationRoot, "quickjs-assets");
  await mkdir(assetsRoot, { recursive: true });
  for (const [name, expectedDigest] of Object.entries(quickjsAssetDigests)) {
    const sourcePath = coreRequire.resolve(`quickjs-wasi/${name}`);
    const bytes = await readFile(sourcePath);
    const actualDigest = createHash("sha256").update(bytes).digest("hex");
    if (actualDigest !== expectedDigest) {
      throw new Error(
        `Vendor: QuickJS asset "${name}" digest mismatch (expected ${expectedDigest}, got ${actualDigest}).`,
      );
    }
    await writeFile(join(assetsRoot, name), bytes);
  }
  const quickjsPackageRoot = dirname(coreRequire.resolve("quickjs-wasi/package.json"));
  await copyFile(join(quickjsPackageRoot, "LICENSE"), join(assetsRoot, "LICENSE"));
}

export default {
  packageName: "@workflow/core",
  compiledPath: "@workflow/core",
  plugins: [stubCoreWorldFactories(), patchCoreQuickJSAssetsLoader()],
  requiredFiles: [
    "quickjs-assets/encoding.so",
    "quickjs-assets/headers.so",
    "quickjs-assets/quickjs.wasm",
    "quickjs-assets/structured-clone.so",
    "quickjs-assets/url.so",
    "quickjs-assets/LICENSE",
  ],
  entries: [
    { entry: "dist/serialization.js", outputPath: "serialization" },
    { entry: "dist/runtime/helpers.js", outputPath: "runtime/helpers" },
    { entry: "dist/runtime/quickjs-assets.js", outputPath: "runtime/quickjs-assets" },
    { entry: "dist/runtime/quickjs-baseline.js", outputPath: "runtime/quickjs-baseline" },
    {
      outputPath: "index",
    },
    {
      entry: "dist/workflow/index.js",
      outputPath: "workflow",
      declaration: `export * from "./workflow/index.js";\nexport type { PendingQueueDrain } from "./_workflow-vm.js";\n`,
    },
    {
      input: "@workflow/core/runtime",
      outputPath: "runtime",
    },
    {
      entry: "dist/private.js",
      outputPath: "private",
    },
  ],
  async copyDeclarations(context) {
    await copyDeclarations(context);
    await copyQuickJSAssets(context);
    for (const path of await collectFilesRecursively(context.destinationRoot, [".d.ts"])) {
      const source = await readFile(path, "utf8");
      const portable = source.replace(/Request\[(?:"duplex"|'duplex')\]/g, '"half"');
      if (source !== portable) await writeFile(path, portable);
    }
  },
};
