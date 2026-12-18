import { relative } from "node:path";

import { collectFilesRecursively, createDeclarationCopier } from "../_shared.mjs";

const VERCEL_BLOB_UNDICI_SHIM_ID = "\0eve-vercel-blob-undici-shim";

function createVercelBlobUndiciShimPlugin() {
  return {
    name: "eve:vercel-blob-undici-shim",
    resolveId(source, importer) {
      if (source !== "undici" || !importer) return null;
      if (!importer.replaceAll("\\", "/").includes("/@vercel/blob/")) return null;
      return VERCEL_BLOB_UNDICI_SHIM_ID;
    },
    load(id) {
      if (id !== VERCEL_BLOB_UNDICI_SHIM_ID) return null;
      return "export const fetch = (...args) => globalThis.fetch(...args);\n";
    },
  };
}

const SUPPORTED_UNDICI_GLOBAL_TYPES = new Set(["File", "Headers"]);

function buildUndiciWebGlobalsStub(names) {
  const unsupported = [...names].filter((name) => !SUPPORTED_UNDICI_GLOBAL_TYPES.has(name));
  if (unsupported.length > 0) {
    throw new Error(
      `Vendor: @vercel/blob declarations import unsupported undici types: ${unsupported.join(", ")}.`,
    );
  }
  return [
    "type GlobalFile = File;",
    "type GlobalHeaders = Headers;",
    "export type { GlobalFile as File, GlobalHeaders as Headers };",
    "",
  ].join("\n");
}

async function discoverDeclarationFiles({ distDir }) {
  const files = await collectFilesRecursively(distDir, [".d.ts"]);
  return files
    .map((file) => relative(distDir, file).replaceAll("\\", "/"))
    .sort()
    .map((file) => ({ source: file, output: file }));
}

export default {
  packageName: "@vercel/blob",
  compiledPath: "@vercel/blob",
  plugins: [createVercelBlobUndiciShimPlugin()],
  copyDeclarations: createDeclarationCopier({
    files: discoverDeclarationFiles,
    rewrites: {
      "node:http": { kind: "external" },
      stream: { kind: "external" },
      undici: {
        kind: "stub",
        stubBaseName: "_undici",
        build: buildUndiciWebGlobalsStub,
      },
    },
  }),
  entry: "dist/index.js",
};
