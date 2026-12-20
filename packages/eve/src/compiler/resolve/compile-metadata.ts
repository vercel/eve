import { z } from "#compiled/zod/index.js";
import { assertBundleFormatVersion } from "#shared/bundle-format.js";
import {
  COMPILE_METADATA_KIND,
  COMPILE_METADATA_VERSION,
  type CompileMetadata,
} from "#shared/compile-artifact.js";
import type { RuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import { formatValidationError } from "#shared/validation.js";
import { resolveRuntimeCompilerArtifactPaths } from "#compiler/resolve/bundled-artifacts.js";
import { readBundledCompiledArtifacts } from "#compiler/resolve/bundled-artifacts.js";

const compileArtifactDigestSchema = z
  .object({
    path: z.string(),
    sha256: z.string(),
  })
  .strict();

const compileMetadataSchema: z.ZodType<CompileMetadata> = z
  .object({
    bundleFormatVersion: z.number().int().optional(),
    compile: z
      .object({
        agentEntry: compileArtifactDigestSchema,
      })
      .strict(),
    discovery: z
      .object({
        diagnostics: compileArtifactDigestSchema,
        manifest: compileArtifactDigestSchema,
        sourceGraphHash: z.string(),
        summary: z
          .object({
            errors: z.number().finite(),
            warnings: z.number().finite(),
          })
          .strict(),
      })
      .strict(),
    generator: z
      .object({
        name: z.string(),
        version: z.string(),
      })
      .strict(),
    kind: z.literal(COMPILE_METADATA_KIND),
    status: z.union([z.literal("failed"), z.literal("ready")]),
    version: z.literal(COMPILE_METADATA_VERSION),
  })
  .strict();

const BUNDLED_COMPILE_METADATA_SOURCE = "bundled compile metadata";

interface LoadCompileMetadataInput {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
}

export class CompileMetadataVersionMismatchError extends Error {
  readonly expectedVersion: number;
  readonly foundVersion: number;
  readonly metadataPath?: string;

  constructor(foundVersion: number, expectedVersion: number, metadataPath?: string) {
    const location = metadataPath === undefined ? "compile metadata" : `"${metadataPath}"`;
    super(
      `Stale eve compile metadata in ${location} (found version ${foundVersion}, expected version ${expectedVersion}). Rebuild the agent to regenerate ".eve/".`,
    );
    this.name = "CompileMetadataVersionMismatchError";
    this.expectedVersion = expectedVersion;
    this.foundVersion = foundVersion;
    if (metadataPath !== undefined) this.metadataPath = metadataPath;
  }
}

class LoadCompileMetadataError extends Error {
  readonly metadataPath?: string;

  constructor(message: string, metadataPath?: string) {
    super(message);
    this.name = "LoadCompileMetadataError";

    if (metadataPath !== undefined) {
      this.metadataPath = metadataPath;
    }
  }
}

export async function loadCompileMetadata(
  input: LoadCompileMetadataInput,
): Promise<CompileMetadata | null> {
  if (input.compiledArtifactsSource.kind === "memory") {
    return input.compiledArtifactsSource.metadata;
  }
  const metadataPath =
    input.compiledArtifactsSource.kind === "disk"
      ? resolveRuntimeCompilerArtifactPaths(input.compiledArtifactsSource.appRoot)
          .compileMetadataPath
      : undefined;

  if (metadataPath !== undefined) {
    const { readFile } = await import("node:fs/promises");
    let metadataJson: unknown;

    try {
      metadataJson = JSON.parse(await readFile(metadataPath, "utf8"));
    } catch (error) {
      throw new LoadCompileMetadataError(formatLoadErrorMessage(error), metadataPath);
    }

    return parseCompileMetadata(metadataJson, metadataPath);
  }

  const bundledArtifacts = readBundledCompiledArtifacts();
  const bundledMetadata = bundledArtifacts?.metadata;

  return bundledMetadata === undefined
    ? null
    : parseCompileMetadata(bundledMetadata, BUNDLED_COMPILE_METADATA_SOURCE);
}

function parseCompileMetadata(value: unknown, metadataPath: string): CompileMetadata {
  if (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly kind?: unknown }).kind === COMPILE_METADATA_KIND &&
    typeof (value as { readonly version?: unknown }).version === "number" &&
    (value as { readonly version: number }).version !== COMPILE_METADATA_VERSION
  ) {
    throw new CompileMetadataVersionMismatchError(
      (value as { readonly version: number }).version,
      COMPILE_METADATA_VERSION,
      metadataPath,
    );
  }
  assertBundleFormatVersion(
    typeof value === "object" && value !== null
      ? (value as { readonly bundleFormatVersion?: number }).bundleFormatVersion
      : undefined,
    metadataPath,
  );
  const parsed = compileMetadataSchema.safeParse(value);

  if (!parsed.success) {
    throw new LoadCompileMetadataError(
      `Expected "${metadataPath}" to contain valid eve compile metadata. ${formatValidationError(parsed.error)}`,
      metadataPath,
    );
  }

  return parsed.data;
}

function formatLoadErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown compile metadata load failure.";
}
