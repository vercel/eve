import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";

import type { RuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import { readBundledCompiledArtifacts } from "#compiler/resolve/bundled-artifacts.js";
import { resolveRuntimeCompilerArtifactPaths } from "#compiler/resolve/bundled-artifacts.js";
import {
  createSandboxPreparedArtifactsManifest,
  type SandboxPreparedArtifactEntry,
  type SandboxPreparedArtifactsManifest,
} from "#shared/sandbox-prepared-artifacts.js";
import { sandboxPreparedArtifactsManifestSchema } from "#shared/sandbox-prepared-artifacts-schemas.js";
import type { SandboxPreparedArtifact } from "#shared/sandbox-provider.js";

export async function writeSandboxPreparedArtifactsManifest(input: {
  readonly compileDirectoryPath: string;
  readonly entries: readonly SandboxPreparedArtifactEntry[];
}): Promise<void> {
  if (input.entries.length === 0) return;
  const path = `${input.compileDirectoryPath}/sandbox-prepared-artifacts.json`;
  let existing: SandboxPreparedArtifactsManifest | null = null;
  try {
    existing = sandboxPreparedArtifactsManifestSchema.parse(
      JSON.parse(await readFile(path, "utf8")),
    );
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const entries = new Map(existing?.entries.map((entry) => [entry.nodeId, entry]));
  for (const entry of input.entries) entries.set(entry.nodeId, entry);
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(
      temporaryPath,
      `${JSON.stringify(createSandboxPreparedArtifactsManifest([...entries.values()]), null, 2)}\n`,
    );
    await rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

export async function loadSandboxPreparedArtifact(input: {
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
  readonly nodeId: string;
  readonly preparedArtifacts?: () => SandboxPreparedArtifactsManifest | null;
  readonly providerName: string;
}): Promise<SandboxPreparedArtifact | undefined> {
  const manifest =
    input.preparedArtifacts !== undefined
      ? input.preparedArtifacts()
      : input.compiledArtifactsSource !== undefined
        ? await loadSandboxPreparedArtifactsManifest(input.compiledArtifactsSource)
        : null;
  const entry = manifest?.entries.find((candidate) => candidate.nodeId === input.nodeId);
  if (entry !== undefined && entry.providerName !== input.providerName) {
    throw new Error(
      `The prepared sandbox artifact for agent node "${input.nodeId}" was created with provider "${entry.providerName}", but this process selects provider "${input.providerName}". ` +
        "The sandbox file must select the same provider during the build and at runtime, so a selection that reads the host, such as `process.env` or Docker availability, can disagree. " +
        "Select one provider explicitly, or use DefaultSandbox, which records its choice when the sandbox is prepared. Then rebuild with `eve build`, or restart `eve dev`.",
    );
  }
  return entry?.artifact;
}

export async function loadSandboxPreparedArtifactsManifest(
  source: RuntimeCompiledArtifactsSource,
): Promise<SandboxPreparedArtifactsManifest | null> {
  if (source.kind === "bundled") {
    return readBundledCompiledArtifacts()?.sandboxPreparedArtifacts ?? null;
  }
  if (source.kind === "memory") {
    return source.sandboxPreparedArtifacts ?? null;
  }
  const path = resolveRuntimeCompilerArtifactPaths(source.appRoot).sandboxPreparedArtifactsPath;
  try {
    return sandboxPreparedArtifactsManifestSchema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}
