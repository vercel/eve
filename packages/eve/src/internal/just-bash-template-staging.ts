import { cp, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import { resolveSandboxCacheDirectory } from "#internal/application/paths.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { loadSandboxPreparedArtifactsManifest } from "#sandbox/prepared-artifacts.js";
import { resolveLocalProviderTemplateRootPath } from "#sandbox/runtime/bindings/local-provider-utils.js";
import { isObject } from "#shared/guards.js";

const JUST_BASH_PROVIDER_NAME = "just-bash";
const SAFE_TEMPLATE_KEY_RE = /^[a-zA-Z0-9_-]+$/u;

export async function copyJustBashSandboxTemplates(input: {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly sourceAppRoot: string;
  readonly targetAppRoots: readonly string[];
}): Promise<void> {
  const manifest = await loadSandboxPreparedArtifactsManifest(input.compiledArtifactsSource);
  const templateKeys = new Set<string>();
  for (const entry of manifest?.entries ?? []) {
    if (entry.providerName !== JUST_BASH_PROVIDER_NAME) continue;
    const templateKey =
      isObject(entry.artifact) && typeof entry.artifact.templateKey === "string"
        ? entry.artifact.templateKey
        : undefined;
    if (templateKey === undefined || !SAFE_TEMPLATE_KEY_RE.test(templateKey)) {
      throw new Error(
        `Invalid prepared just-bash sandbox template key for agent node "${entry.nodeId}".`,
      );
    }
    templateKeys.add(templateKey);
  }

  const sourceCacheDir = resolveSandboxCacheDirectory(input.sourceAppRoot);
  for (const targetAppRoot of input.targetAppRoots) {
    const targetCacheDir = resolveSandboxCacheDirectory(targetAppRoot);
    for (const templateKey of templateKeys) {
      const destination = resolveLocalProviderTemplateRootPath(
        targetCacheDir,
        JUST_BASH_PROVIDER_NAME,
        templateKey,
      );
      await mkdir(dirname(destination), { recursive: true });
      await cp(
        resolveLocalProviderTemplateRootPath(sourceCacheDir, JUST_BASH_PROVIDER_NAME, templateKey),
        destination,
        { recursive: true, verbatimSymlinks: true },
      );
    }
  }
}
