import { readFile } from "node:fs/promises";

import { normalizeEsmImportSpecifier } from "#internal/application/import-specifier.js";
import {
  parseExtensionMountId,
  resolveExtensionMountForId,
  type WorkflowExtensionMount,
} from "#internal/bundler/extension-mount-plugin.js";
import {
  createManifestRelativeFilepath,
  GENERATED_FILE_BANNER,
  mergeWorkflowManifest,
  writeGeneratedWorkflowFile,
} from "#internal/workflow-bundle/builder-support.js";
import {
  applyWorkflowTransform,
  type WorkflowManifest,
} from "#internal/workflow-bundle/workflow-builders.js";

export interface NitroStepEntrypointDiscoveredEntries {
  readonly discoveredSerdeFiles: readonly string[];
  readonly discoveredSteps: readonly string[];
}

export async function writeNitroStepEntrypoint(input: {
  readonly builtinsPath: string;
  readonly discoveredEntries: NitroStepEntrypointDiscoveredEntries;
  readonly extensionMounts?: readonly WorkflowExtensionMount[];
  readonly outfile: string;
  readonly projectRoot: string;
  readonly sideEffectFiles: readonly string[];
  readonly workingDir: string;
}): Promise<{ readonly manifest: WorkflowManifest; readonly stepTargets: readonly string[] }> {
  const stepFiles = [...input.discoveredEntries.discoveredSteps].sort();
  const stepFileSet = new Set(stepFiles);
  const serdeOnlyFiles = [...input.discoveredEntries.discoveredSerdeFiles]
    .sort()
    .filter((filePath) => !stepFileSet.has(filePath));
  const manifest: WorkflowManifest = {};

  for (const entryId of [...stepFiles, ...serdeOnlyFiles]) {
    const { filePath } = parseExtensionMountId(entryId);
    const transformed = await applyWorkflowTransform(
      createManifestRelativeFilepath(input.workingDir, filePath),
      await readFile(filePath, "utf8"),
      "step",
      filePath,
      input.projectRoot,
      undefined,
      resolveExtensionMountForId(entryId, input.extensionMounts),
    );
    mergeWorkflowManifest(manifest, transformed.workflowManifest);
  }

  const stepTargets = [
    input.builtinsPath,
    ...input.sideEffectFiles,
    ...stepFiles,
    ...serdeOnlyFiles,
  ];
  const lines = [
    GENERATED_FILE_BANNER,
    ...stepTargets.map((path) => `import ${JSON.stringify(normalizeEsmImportSpecifier(path))};`),
    "export const __steps_registered = true;",
  ];
  await writeGeneratedWorkflowFile(input.outfile, `${lines.join("\n")}\n`);

  return { manifest, stepTargets };
}
