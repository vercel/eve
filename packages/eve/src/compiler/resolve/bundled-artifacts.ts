import { join, resolve } from "node:path";

import type { CompileMetadata } from "#shared/compile-artifact.js";
import { assertBundleFormatVersion, IncompatibleBundleFormatError } from "#shared/bundle-format.js";
import type { BundledAgentEntry, HostBuildMetadata } from "#shared/host-metadata.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import type { RuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import type { ResolvedAgentGraphBundle } from "#compiler/resolve/graph.js";
import type { ResolvedChannelDefinition } from "#compiler/types.js";
import {
  createRuntimeSession,
  getActiveRuntimeSession,
  setRuntimeSessionCompiledArtifacts,
  withRuntimeSession,
} from "#execution/session/runtime-session.js";
import { resolveAppRootPaths } from "#shared/portable-app-root.js";
import type { SandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";

export interface RuntimeCompilerArtifactPaths {
  readonly agentEntryPath: string;
  readonly appRoot: string;
  readonly compileDirectoryPath: string;
  readonly compileMetadataPath: string;
  readonly diagnosticsPath: string;
  readonly discoveryDirectoryPath: string;
  readonly discoveryManifestPath: string;
  readonly modelMetadataPath: string;
  readonly sandboxPreparedArtifactsPath: string;
}

export function resolveRuntimeCompilerArtifactPaths(
  appRoot: string,
  artifactsRoot?: string,
): RuntimeCompilerArtifactPaths {
  const resolvedAppRoot = resolve(appRoot);
  const eveRoot =
    artifactsRoot === undefined ? join(resolvedAppRoot, ".eve") : resolve(artifactsRoot);
  const discoveryDirectoryPath = join(eveRoot, "discovery");
  const compileDirectoryPath = join(eveRoot, "compile");
  return {
    agentEntryPath: join(compileDirectoryPath, "agent-entry.mjs"),
    appRoot: resolvedAppRoot,
    compileDirectoryPath,
    compileMetadataPath: join(compileDirectoryPath, "compile-metadata.json"),
    diagnosticsPath: join(discoveryDirectoryPath, "diagnostics.json"),
    discoveryDirectoryPath,
    discoveryManifestPath: join(discoveryDirectoryPath, "agent-discovery-manifest.json"),
    modelMetadataPath: join(compileDirectoryPath, "model-metadata.json"),
    sandboxPreparedArtifactsPath: join(compileDirectoryPath, "sandbox-prepared-artifacts.json"),
  };
}

export interface BundledCompiledArtifacts {
  readonly agentEntry?: BundledAgentEntry;
  readonly graph?: ResolvedAgentGraphBundle;
  readonly hostMetadata?: HostBuildMetadata;
  readonly loadAgentEntry?: () => Promise<BundledAgentEntry>;
  readonly loadRootChannels?: () => Promise<readonly ResolvedChannelDefinition[]>;
  readonly metadata?: CompileMetadata;
  readonly modelMetadata?: ModelMetadata;
  readonly sandboxPreparedArtifacts?: SandboxPreparedArtifactsManifest;
}

export interface WithBundledCompiledArtifactsInput extends BundledCompiledArtifacts {
  readonly sessionId?: string;
}

export function installBundledCompiledArtifacts(input: BundledCompiledArtifacts): void {
  setRuntimeSessionCompiledArtifacts(getActiveRuntimeSession(), {
    agentEntry: input.agentEntry,
    graph: input.graph,
    hostMetadata: input.hostMetadata,
    loadAgentEntry: input.loadAgentEntry,
    loadRootChannels: input.loadRootChannels,
    metadata: input.metadata,
    modelMetadata: input.modelMetadata,
    sandboxPreparedArtifacts: input.sandboxPreparedArtifacts,
  });
}

export async function withBundledCompiledArtifacts<T>(
  input: WithBundledCompiledArtifactsInput,
  fn: () => Promise<T> | T,
): Promise<T> {
  const session = createRuntimeSession(input.sessionId ?? "bundled-compiled-artifacts");
  return await withRuntimeSession(session, async () => {
    installBundledCompiledArtifacts(input);
    return await fn();
  });
}

export function readBundledCompiledArtifacts(): BundledCompiledArtifacts | null {
  return getActiveRuntimeSession().compiledArtifacts;
}

export class LoadAgentEntryError extends Error {
  readonly agentEntryPath?: string;

  constructor(message: string, agentEntryPath?: string) {
    super(message);
    this.name = "LoadAgentEntryError";
    if (agentEntryPath !== undefined) this.agentEntryPath = agentEntryPath;
  }
}

export async function loadBundledAgentEntry(input: {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly importAgentEntry?: (agentEntryPath: string) => Promise<Record<string, unknown>>;
}): Promise<BundledAgentEntry> {
  if (input.compiledArtifactsSource.kind === "disk") {
    const agentEntryPath = resolveRuntimeCompilerArtifactPaths(
      input.compiledArtifactsSource.appRoot,
    ).agentEntryPath;
    try {
      const mod = (await (input.importAgentEntry?.(agentEntryPath) ??
        import(createFileImportSpecifier(agentEntryPath)))) as {
        agentEntryData?: unknown;
        bundleFormatVersion?: number;
        createAgentEntry?: (data: unknown) => unknown;
      };
      assertBundleFormatVersion(mod.bundleFormatVersion, agentEntryPath);
      if (mod.bundleFormatVersion === undefined || typeof mod.createAgentEntry !== "function") {
        throw new IncompatibleBundleFormatError({
          actualVersion: mod.bundleFormatVersion,
          bundlePath: agentEntryPath,
        });
      }
      return assertBundledAgentEntry(
        mod.createAgentEntry(
          resolveAppRootPaths(mod.agentEntryData, input.compiledArtifactsSource.appRoot),
        ),
        agentEntryPath,
      );
    } catch (error) {
      if (error instanceof LoadAgentEntryError || error instanceof IncompatibleBundleFormatError)
        throw error;
      throw new LoadAgentEntryError(errorText(error), agentEntryPath);
    }
  }
  const bundled = readBundledCompiledArtifacts();
  if (bundled?.agentEntry !== undefined) {
    return assertBundledAgentEntry(bundled.agentEntry, "bundled agent entry");
  }
  if (bundled?.loadAgentEntry !== undefined) {
    return assertBundledAgentEntry(await bundled.loadAgentEntry(), "bundled agent entry");
  }
  throw new LoadAgentEntryError(
    "Compiled agent entry is unavailable without an app root or bundled compiled artifacts.",
    "bundled agent entry",
  );
}

export async function loadHostMetadata(input: {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
}): Promise<HostBuildMetadata> {
  if (input.compiledArtifactsSource.kind === "memory") {
    return input.compiledArtifactsSource.hostMetadata;
  }
  if (input.compiledArtifactsSource.kind === "bundled") {
    const bundled = readBundledCompiledArtifacts();
    const meta = bundled?.hostMetadata ?? bundled?.agentEntry?.hostMetadata;
    if (meta !== undefined) return meta;
    throw new LoadAgentEntryError(
      "Compiled host metadata is unavailable without bundled compiled artifacts.",
      "bundled agent entry",
    );
  }
  return (await loadBundledAgentEntry(input)).hostMetadata;
}

function assertBundledAgentEntry(value: unknown, path: string): BundledAgentEntry {
  if (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<BundledAgentEntry>).agentName === "string" &&
    typeof (value as Partial<BundledAgentEntry>).buildGraph === "function" &&
    typeof (value as Partial<BundledAgentEntry>).hostMetadata === "object" &&
    (value as Partial<BundledAgentEntry>).hostMetadata !== null
  ) {
    return value as BundledAgentEntry;
  }
  throw new LoadAgentEntryError(
    `Expected "${path}" to export a valid compiled eve agent entry.`,
    path,
  );
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : "Unknown compiled artifact load failure.";

function createFileImportSpecifier(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/");
  if (/^[A-Za-z]:\//.test(normalized)) return `file:///${encodeURI(normalized)}`;
  if (normalized.startsWith("/")) return `file://${encodeURI(normalized)}`;
  return normalized;
}
