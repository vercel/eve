export async function readQuickJSFlowAssets(): Promise<Record<string, Uint8Array>> {
  const { readQuickJSAssets } = await import("#compiled/@workflow/core/runtime/quickjs-assets.js");
  return await readQuickJSAssets();
}

export async function createQuickJSFlowBaseline(workflowCode: string) {
  const { createPrebuiltQuickJSBaseline, QUICKJS_BASELINE_ASSET } =
    await import("#compiled/@workflow/core/runtime/quickjs-baseline.js");
  const built = await createPrebuiltQuickJSBaseline(workflowCode);
  return built === undefined ? undefined : { assetName: QUICKJS_BASELINE_ASSET, built };
}
