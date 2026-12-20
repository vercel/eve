import { AsyncLocalStorage } from "node:async_hooks";

import type { DescribedAgent } from "#channel/agent-description.js";
import type { InstalledSkillFiles } from "#channel/skill-files.js";
import type { RuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import type { BundledCompiledArtifacts } from "#compiler/resolve/bundled-artifacts.js";
import type { CompiledRuntimeAgentBundle } from "#execution/session/compiled-agent-cache.js";
import { eveGlobal } from "#shared/eve-global.js";

export interface RuntimeSession {
  readonly id: string;
  compiledArtifacts: BundledCompiledArtifacts | null;
  readonly bundleCache: Map<string, Promise<CompiledRuntimeAgentBundle>>;
  readonly bundleCacheKeyBySourceKey: Map<string, string>;
  readonly materializedSources: Map<string, Promise<RuntimeCompiledArtifactsSource>>;
  readonly describedAgents: Map<
    string,
    { readonly agent: Promise<DescribedAgent>; readonly version: string }
  >;
  skillFiles: InstalledSkillFiles | null;
}

export function createRuntimeSession(id: string = "test-session"): RuntimeSession {
  return {
    bundleCache: new Map(),
    bundleCacheKeyBySourceKey: new Map(),
    materializedSources: new Map(),
    compiledArtifacts: null,
    describedAgents: new Map(),
    id,
    skillFiles: null,
  };
}

export function setRuntimeSessionCompiledArtifacts(
  session: RuntimeSession,
  input: BundledCompiledArtifacts,
): void {
  const installed = session.compiledArtifacts;
  const snapshotChanged = installed === null || !isSameCompiledArtifactSnapshot(installed, input);

  if (snapshotChanged) {
    session.bundleCache.clear();
    session.bundleCacheKeyBySourceKey.clear();
    session.materializedSources.clear();
    session.describedAgents.clear();
  }

  session.compiledArtifacts = input;
}

function isSameCompiledArtifactSnapshot(
  installed: BundledCompiledArtifacts,
  input: BundledCompiledArtifacts,
): boolean {
  const installedSourceGraphHash = installed.metadata?.discovery.sourceGraphHash;
  const inputSourceGraphHash = input.metadata?.discovery.sourceGraphHash;

  if (installedSourceGraphHash && inputSourceGraphHash) {
    return (
      installedSourceGraphHash === inputSourceGraphHash &&
      JSON.stringify(installed.sandboxPreparedArtifacts) ===
        JSON.stringify(input.sandboxPreparedArtifacts)
    );
  }

  return (
    installed.agentEntry === input.agentEntry &&
    installed.loadAgentEntry === input.loadAgentEntry &&
    installed.loadRootChannels === input.loadRootChannels &&
    installed.graph === input.graph &&
    installed.hostMetadata === input.hostMetadata &&
    installed.metadata === input.metadata
  );
}

const runtimeSessionState = eveGlobal("eve.runtime-session", () => ({
  defaultSession: undefined as RuntimeSession | undefined,
  storage: new AsyncLocalStorage<RuntimeSession>(),
}));

function resolveProcessDefaultSession(): RuntimeSession {
  runtimeSessionState.defaultSession ??= createRuntimeSession("process-default");
  return runtimeSessionState.defaultSession;
}

export function getActiveRuntimeSession(): RuntimeSession {
  return runtimeSessionState.storage.getStore() ?? resolveProcessDefaultSession();
}

export async function withRuntimeSession<T>(
  session: RuntimeSession,
  fn: () => Promise<T> | T,
): Promise<T> {
  return await runtimeSessionState.storage.run(session, async () => await fn());
}
