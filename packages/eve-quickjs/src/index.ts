import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Absolute path to the directory holding the bundled QuickJS-WASI binaries. */
export const QUICKJS_ASSETS_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), "assets");

/** The exact set of QuickJS-WASI runtime binary asset filenames distributed by `@eve/quickjs`. */
export const QUICKJS_ASSET_NAMES = [
  "quickjs.wasm",
  "encoding.so",
  "headers.so",
  "url.so",
  "structured-clone.so",
] as const;

/** A valid QuickJS-WASI binary asset filename. */
export type QuickJSAssetName = (typeof QUICKJS_ASSET_NAMES)[number];

const ALLOWED_ASSETS = new Set<string>(QUICKJS_ASSET_NAMES);

/**
 * Loads a single QuickJS-WASI binary asset bundled with `@eve/quickjs`.
 *
 * Rejects any name outside {@link QUICKJS_ASSET_NAMES}.
 */
export async function loadQuickJSAsset(name: string): Promise<Uint8Array> {
  if (!ALLOWED_ASSETS.has(name)) {
    throw new Error(`Unknown QuickJS asset "${name}".`);
  }
  return new Uint8Array(await readFile(join(QUICKJS_ASSETS_DIR, name)));
}

/**
 * Loads all assets named in `expectedDigests` and validates each binary's
 * SHA-256 hex digest before returning the map.
 */
export async function readVerifiedQuickJSAssets(
  expectedDigests: Readonly<Record<string, string>>,
): Promise<Record<string, Uint8Array>> {
  const entries = await Promise.all(
    Object.entries(expectedDigests).map(async ([name, expectedDigest]) => {
      const bytes = await loadQuickJSAsset(name);
      const actualDigest = createHash("sha256").update(bytes).digest("hex");
      if (actualDigest !== expectedDigest) {
        throw new Error(
          `QuickJS asset "${name}" failed SHA-256 verification: expected ${expectedDigest}, got ${actualDigest}.`,
        );
      }
      return [name, bytes] as const;
    }),
  );
  return Object.fromEntries(entries);
}
