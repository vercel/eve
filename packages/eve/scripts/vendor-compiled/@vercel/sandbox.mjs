import { relative } from "node:path";

import {
  buildOpaqueTypesStub,
  buildUniqueSymbolStub,
  collectFilesRecursively,
  createDeclarationCopier,
  createOptionalNativeStubPlugin,
} from "../_shared.mjs";

async function discoverDeclarationFiles({ distDir }) {
  const files = await collectFilesRecursively(distDir, [".d.ts"]);
  return files
    .map((file) => relative(distDir, file).replaceAll("\\", "/"))
    .sort()
    .map((file) => ({ source: file, output: file }));
}

const SUPPORTED_VERCEL_DRIVES_TYPES = new Set(["APIError", "Drive"]);

function buildVercelDrivesStub(names) {
  const unsupported = [...names].filter((name) => !SUPPORTED_VERCEL_DRIVES_TYPES.has(name));
  if (unsupported.length > 0) {
    throw new Error(
      `Vendor: @vercel/sandbox declarations import unsupported @vercel/drives types: ${unsupported.join(", ")}.`,
    );
  }
  return [
    "// Auto-generated stub for `@vercel/drives` types referenced by `@vercel/sandbox` .d.ts.",
    "export declare class APIError extends Error {}",
    "export declare class Drive {",
    "  readonly name: string;",
    '  snapshot(): { drive: string; mode: "snapshot" };',
    "}",
    "",
  ].join("\n");
}

export default {
  packageName: "@vercel/sandbox",
  packageJsonName: "@vercel/sandbox",
  compiledPath: "@vercel/sandbox",
  plugins: [createOptionalNativeStubPlugin(["fsevents"])],
  copyDeclarations: createDeclarationCopier({
    files: discoverDeclarationFiles,
    rewrites: {
      "@vercel/drives": {
        kind: "stub",
        stubBaseName: "_vercel-drives",
        build: buildVercelDrivesStub,
      },
      "@workflow/serde": {
        kind: "stub",
        stubBaseName: "_workflow-serde",
        build: buildUniqueSymbolStub,
      },
      "async-retry": {
        kind: "stub",
        stubBaseName: "_async-retry",
        build: buildOpaqueTypesStub,
      },
      fs: { kind: "external" },
      stream: { kind: "external" },
      zod: { kind: "vendored", compiledPath: "zod" },
    },
  }),
};
