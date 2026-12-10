import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SRC_ROOT = join(PACKAGE_ROOT, "src");
const COMPILED_ROOT = join(PACKAGE_ROOT, ".generated", "compiled");

export interface CoreBrowserBundle {
  readonly code: string;
  readonly exports: readonly string[];
  readonly imports: readonly string[];
}

export async function buildCoreBrowserBundle(): Promise<CoreBrowserBundle> {
  const require = createRequire(import.meta.url);
  const { rolldown } = require("rolldown") as {
    rolldown(input: Record<string, unknown>): Promise<{
      generate(output: Record<string, unknown>): Promise<{
        readonly output: readonly {
          readonly type: string;
          readonly code?: string;
          readonly exports?: readonly string[];
          readonly imports?: readonly string[];
        }[];
      }>;
      close(): Promise<void>;
    }>;
  };
  const bundle = await rolldown({
    input: join(SRC_ROOT, "embed", "core-entry.ts"),
    platform: "browser",
    plugins: [
      {
        name: "eve-core-browser-resolve",
        resolveId(source: string) {
          if (source.startsWith("#compiled/")) {
            const target = join(COMPILED_ROOT, source.slice("#compiled/".length));
            if (existsSync(target)) return target;
          }
          if (source.startsWith("#")) {
            const target = join(SRC_ROOT, source.slice(1).replace(/\.js$/, ".ts"));
            if (existsSync(target)) return target;
          }
          return null;
        },
      },
    ],
  });
  try {
    const generated = await bundle.generate({ codeSplitting: false, format: "esm" });
    const chunk = generated.output.find((entry) => entry.type === "chunk");
    if (chunk?.code === undefined) {
      throw new Error("Expected Rolldown to emit a single chunk for @eve/core browser bundle.");
    }
    return {
      code: chunk.code,
      exports: chunk.exports ?? [],
      imports: chunk.imports ?? [],
    };
  } finally {
    await bundle.close();
  }
}
