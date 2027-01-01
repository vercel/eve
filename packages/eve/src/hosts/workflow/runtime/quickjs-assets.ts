import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

type QuickJSAssetLoader = (name: string) => Promise<Uint8Array>;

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
  const { readQuickJSAssets } = await import("@workflow/core/runtime/quickjs-assets");
  return await readQuickJSAssets(resolveQuickJSAssetLoader());
}

export async function createQuickJSFlowBaseline(workflowCode: string) {
  const { createPrebuiltQuickJSBaseline, QUICKJS_BASELINE_ASSET } =
    await import("@workflow/core/runtime/quickjs-baseline");
  const built = await createPrebuiltQuickJSBaseline(workflowCode, resolveQuickJSAssetLoader());
  return built === undefined ? undefined : { assetName: QUICKJS_BASELINE_ASSET, built };
}
