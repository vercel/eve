export async function readQuickJSFlowAssets(): Promise<Record<string, Uint8Array>> {
  const { readQuickJSAssets } = await import("@workflow/core/runtime/quickjs-assets");
  return await readQuickJSAssets();
}

export async function createQuickJSFlowBaseline(workflowCode: string) {
  const { createPrebuiltQuickJSBaseline, QUICKJS_BASELINE_ASSET } =
    await import("@workflow/core/runtime/quickjs-baseline");
  const built = await createPrebuiltQuickJSBaseline(workflowCode);
  return built === undefined ? undefined : { assetName: QUICKJS_BASELINE_ASSET, built };
}
