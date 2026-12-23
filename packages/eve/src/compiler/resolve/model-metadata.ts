import { readFile } from "node:fs/promises";

import type { ModelMetadata } from "#internal/model-catalog.js";
import { modelMetadataSchema } from "#internal/model-catalog-schemas.js";
import type { RuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import { resolveRuntimeCompilerArtifactPaths } from "#compiler/resolve/bundled-artifacts.js";
import { readBundledCompiledArtifacts } from "#compiler/resolve/bundled-artifacts.js";

export async function loadModelMetadata(
  source: RuntimeCompiledArtifactsSource,
): Promise<ModelMetadata> {
  if (source.kind === "memory") {
    return source.modelMetadata;
  }
  if (source.kind === "bundled") {
    const metadata = readBundledCompiledArtifacts()?.modelMetadata;
    if (metadata === undefined) {
      throw new Error(
        "The bundled compiled artifacts have no model metadata. Rebuild with `eve build`.",
      );
    }
    return metadata;
  }
  const path = resolveRuntimeCompilerArtifactPaths(source.appRoot).modelMetadataPath;
  try {
    return modelMetadataSchema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error(
        `The compiled artifacts have no model metadata at "${path}". Rebuild with \`eve build\`, or restart \`eve dev\`.`,
        { cause: error },
      );
    }
    throw error;
  }
}
