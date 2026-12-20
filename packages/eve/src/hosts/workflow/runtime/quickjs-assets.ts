import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

type QuickJSAssetLoader = (name: string) => Promise<Uint8Array>;

function createVerifiedLoader(
  loadAsset: QuickJSAssetLoader,
  expectedDigests: Readonly<Record<string, string>>,
): QuickJSAssetLoader {
  return async (name: string): Promise<Uint8Array> => {
    const bytes = await loadAsset(name);
    const expected = Object.hasOwn(expectedDigests, name) ? expectedDigests[name] : undefined;
    if (expected !== undefined) {
      const actual = createHash("sha256").update(bytes).digest("hex");
      if (actual !== expected) {
        throw new Error(
          `QuickJS asset "${name}" failed SHA-256 verification (expected ${expected}, got ${actual}).`,
        );
      }
    }
    return bytes;
  };
}

function resolveQuickJSAssetLoader(): QuickJSAssetLoader {
  const vendorAssetsDir = fileURLToPath(
    new URL("../../../../vendor/quickjs-assets", import.meta.url),
  );
  if (existsSync(join(vendorAssetsDir, "quickjs.wasm"))) {
    return async (name: string) => await readFile(join(vendorAssetsDir, name));
  }
  const eveRequire = createRequire(import.meta.url);
  const workflowRequire = createRequire(eveRequire.resolve("@workflow/core"));
  return async (name: string) => await readFile(workflowRequire.resolve(`quickjs-wasi/${name}`));
}

export async function readQuickJSFlowAssets(): Promise<Record<string, Uint8Array>> {
  const { quickjsAssetDigests, readQuickJSAssets } =
    await import("@workflow/core/runtime/quickjs-assets");
  const loadAsset = createVerifiedLoader(resolveQuickJSAssetLoader(), quickjsAssetDigests);
  return await readQuickJSAssets(loadAsset);
}

export async function createQuickJSFlowBaseline(workflowCode: string) {
  const [{ quickjsAssetDigests }, { createPrebuiltQuickJSBaseline, QUICKJS_BASELINE_ASSET }] =
    await Promise.all([
      import("@workflow/core/runtime/quickjs-assets"),
      import("@workflow/core/runtime/quickjs-baseline"),
    ]);
  const loadAsset = createVerifiedLoader(resolveQuickJSAssetLoader(), quickjsAssetDigests);
  const built = await createPrebuiltQuickJSBaseline(workflowCode, loadAsset);
  return built === undefined ? undefined : { assetName: QUICKJS_BASELINE_ASSET, built };
}
