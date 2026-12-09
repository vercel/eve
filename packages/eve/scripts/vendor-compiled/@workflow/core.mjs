import { relative } from "node:path";
import { readFile, writeFile } from "node:fs/promises";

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

const CORE_QUICKJS_ENTRYPOINT_STUB_ID = "\0eve-core-quickjs-entrypoint-stub";

function stubCoreQuickJSEntrypoint() {
  return {
    name: "eve:stub-core-quickjs-entrypoint",
    resolveId(source, importer) {
      if (!/^\.\/(?:runtime\/)?quickjs-entrypoint\.js$/u.test(source)) return null;
      if (typeof importer !== "string") return null;
      if (!importer.replaceAll("\\", "/").includes("/@workflow/core/")) return null;
      return CORE_QUICKJS_ENTRYPOINT_STUB_ID;
    },
    load(id) {
      if (id !== CORE_QUICKJS_ENTRYPOINT_STUB_ID) return null;
      return [
        "export async function runWorkflowWithQuickJS() {",
        '  throw new Error("Unsupported in eve: QuickJS workflow VM. ' +
          'eve uses the Node.js workflow VM.");',
        "}",
        "",
      ].join("\n");
    },
  };
}

const STEP_WRITABLE_RETURN = "    return tracked;\n}";

function exposeStepWritableDrain() {
  let patched = false;
  return {
    name: "eve:expose-step-writable-drain",
    transform(code, id) {
      if (!id.replaceAll("\\", "/").endsWith("/@workflow/core/dist/flushable-stream.js")) {
        return null;
      }
      if (code.split(STEP_WRITABLE_RETURN).length !== 2) {
        throw new Error("@workflow/core trackFlushableWritable changed; update the drain patch.");
      }
      patched = true;
      const next = code.replace(
        STEP_WRITABLE_RETURN,
        [
          "    Object.defineProperty(tracked, STREAM_DRAIN_SYMBOL, {",
          "        value: () => drainFlushableSnapshot(state),",
          "        enumerable: false,",
          "        writable: false,",
          "    });",
          STEP_WRITABLE_RETURN,
        ].join("\n"),
      );
      return { code: next, map: null };
    },
    buildEnd() {
      if (!patched) throw new Error("@workflow/core step writable drain patch was not applied.");
    },
  };
}

export default {
  packageName: "@workflow/core",
  compiledPath: "@workflow/core",
  plugins: [stubCoreWorldFactories(), stubCoreQuickJSEntrypoint(), exposeStepWritableDrain()],
  entries: [
    { entry: "dist/serialization.js", outputPath: "serialization" },
    { entry: "dist/runtime/helpers.js", outputPath: "runtime/helpers" },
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
    for (const path of await collectFilesRecursively(context.destinationRoot, [".d.ts"])) {
      const source = await readFile(path, "utf8");
      const portable = source.replace(/Request\[(?:"duplex"|'duplex')\]/g, '"half"');
      if (source !== portable) await writeFile(path, portable);
    }
  },
};
