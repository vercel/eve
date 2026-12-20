import { describe, expect, it } from "vitest";

import { QUICKJS_ASSET_NAMES, loadQuickJSAsset, readVerifiedQuickJSAssets } from "./index.js";

describe("@eve/quickjs", () => {
  it("loads and verifies all 5 QuickJS-WASI assets against @workflow/core digests", async () => {
    const { quickjsAssetDigests } = await import("@workflow/core/runtime/quickjs-assets");
    expect(Object.keys(quickjsAssetDigests).sort()).toEqual([...QUICKJS_ASSET_NAMES].sort());

    const assets = await readVerifiedQuickJSAssets(quickjsAssetDigests);
    for (const name of QUICKJS_ASSET_NAMES) {
      expect(assets[name]).toBeInstanceOf(Uint8Array);
      expect(assets[name]!.byteLength).toBeGreaterThan(0);
    }
  });

  it("rejects unknown or traversal asset names", async () => {
    await expect(loadQuickJSAsset("../package.json")).rejects.toThrow(/Unknown QuickJS asset/);
  });

  it("rejects tampered SHA-256 digests", async () => {
    await expect(readVerifiedQuickJSAssets({ "quickjs.wasm": "0".repeat(64) })).rejects.toThrow(
      /failed SHA-256 verification/,
    );
  });
});
