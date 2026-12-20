import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export type QuickJSAssetLoader = (name: string) => Promise<Uint8Array>;

interface QuickJSCompanionModule {
  readonly loadQuickJSAsset?: QuickJSAssetLoader;
}

const QUICKJS_COMPANION_PACKAGE = "@eve/quickjs";

function findNearestPackageManifest(startDir: string): string | undefined {
  for (let directory = startDir; ; directory = dirname(directory)) {
    const manifestPath = join(directory, "package.json");
    if (existsSync(manifestPath)) return manifestPath;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
  }
}

async function resolveCompanionQuickJSAssetLoader(
  appRoot?: string,
): Promise<QuickJSAssetLoader | undefined> {
  const anchors = new Set<string>();
  if (appRoot !== undefined && appRoot.length > 0) {
    anchors.add(join(appRoot, "package.json"));
    const nearest = findNearestPackageManifest(appRoot);
    if (nearest !== undefined) anchors.add(nearest);
  }
  anchors.add(join(process.cwd(), "package.json"));

  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor);
      const entryPath = req.resolve(QUICKJS_COMPANION_PACKAGE);
      const mod = (await import(pathToFileURL(entryPath).href)) as QuickJSCompanionModule;
      if (typeof mod.loadQuickJSAsset === "function") {
        return mod.loadQuickJSAsset;
      }
    } catch {}
  }

  return undefined;
}

function createVerifiedLoader(
  loadAsset: QuickJSAssetLoader,
  expectedDigests: Readonly<Record<string, string>>,
): QuickJSAssetLoader {
  return async (name: string) => {
    const expected = Object.hasOwn(expectedDigests, name) ? expectedDigests[name] : undefined;
    if (expected === undefined) {
      throw new Error(`Unexpected QuickJS asset "${name}" requested.`);
    }
    const bytes = await loadAsset(name);
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== expected) {
      throw new Error(
        `QuickJS asset "${name}" from ${QUICKJS_COMPANION_PACKAGE} does not match the installed @workflow/core engine (expected ${expected}, got ${actual}). Align @eve/quickjs with your installed eve version.`,
      );
    }
    return bytes;
  };
}

async function resolveVerifiedQuickJSLoader(
  appRoot: string | undefined,
  expectedDigests: Readonly<Record<string, string>>,
): Promise<QuickJSAssetLoader | undefined> {
  const companionLoader = await resolveCompanionQuickJSAssetLoader(appRoot);
  return companionLoader === undefined
    ? undefined
    : createVerifiedLoader(companionLoader, expectedDigests);
}

function wrapMissingQuickJSAssetsError(error: unknown): Error {
  const code = (error as { readonly code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (
    code === "MODULE_NOT_FOUND" ||
    code === "ERR_MODULE_NOT_FOUND" ||
    message.includes("quickjs-wasi") ||
    message.includes("@workflow/core")
  ) {
    return new Error(
      `QuickJS workflow VM assets are not installed. Install "${QUICKJS_COMPANION_PACKAGE}" in your application (for example: pnpm add ${QUICKJS_COMPANION_PACKAGE}) and rebuild.`,
      { cause: error },
    );
  }
  return error instanceof Error ? error : new Error(message);
}

export async function readQuickJSFlowAssets(appRoot?: string): Promise<Record<string, Uint8Array>> {
  const { quickjsAssetDigests, readQuickJSAssets } =
    await import("@workflow/core/runtime/quickjs-assets");
  const loader = await resolveVerifiedQuickJSLoader(appRoot, quickjsAssetDigests);
  try {
    return await readQuickJSAssets(loader);
  } catch (error) {
    throw wrapMissingQuickJSAssetsError(error);
  }
}

export async function createQuickJSFlowBaseline(workflowCode: string, appRoot?: string) {
  const [{ quickjsAssetDigests }, { createPrebuiltQuickJSBaseline, QUICKJS_BASELINE_ASSET }] =
    await Promise.all([
      import("@workflow/core/runtime/quickjs-assets"),
      import("@workflow/core/runtime/quickjs-baseline"),
    ]);
  const loader = await resolveVerifiedQuickJSLoader(appRoot, quickjsAssetDigests);
  try {
    const built = await createPrebuiltQuickJSBaseline(workflowCode, loader);
    return built === undefined ? undefined : { assetName: QUICKJS_BASELINE_ASSET, built };
  } catch (error) {
    throw wrapMissingQuickJSAssetsError(error);
  }
}
