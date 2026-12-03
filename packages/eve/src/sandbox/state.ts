import type { SandboxSession } from "#public/definitions/sandbox.js";
import type { SandboxProviderRuntime } from "#sandbox/provider.js";
import type { SandboxEnvironmentIdentity } from "#shared/sandbox-environment.js";
import type { SandboxDeleteOptions, SandboxPreparedArtifact } from "#shared/sandbox-provider.js";

export type SandboxSessionEndReason = "completed" | "expired" | "failed";

export interface SandboxSessionState {
  readonly generation?: string;
  readonly providerName: string;
  readonly state: SandboxPreparedArtifact;
  readonly stateProtocolVersion: number;
}

export interface SandboxRunning {
  readonly idleTimeoutMs: number;
}

export interface SandboxState {
  readonly session: SandboxSessionState | null;
  readonly running?: SandboxRunning;
}

export function clearSandboxRunning(state: SandboxState | undefined): SandboxState | undefined {
  return state?.running === undefined ? state : { session: state.session };
}

export function markSandboxRunning<Session extends { readonly sandboxState?: SandboxState }>(
  session: Session,
  idleTimeoutMs: number | undefined,
): Session {
  if (idleTimeoutMs === undefined) return session;
  return {
    ...session,
    sandboxState: { session: session.sandboxState?.session ?? null, running: { idleTimeoutMs } },
  };
}

export function isRetiredSandboxSessionState(state: SandboxSessionState): boolean {
  return state.providerName === undefined || state.providerName === "microsandbox";
}

type SandboxSessionStateAdopter = (
  state: SandboxSessionState,
) => SandboxPreparedArtifact | undefined;

const adopters = new WeakMap<object, SandboxSessionStateAdopter>();

export function withAdoptedSandboxSessionStates<Implementation extends object>(
  implementation: Implementation,
  adopt: SandboxSessionStateAdopter,
): Implementation {
  adopters.set(implementation, adopt);
  return implementation;
}

export function resolvePersistedSandboxSessionState(
  state: SandboxSessionState | null | undefined,
  provider: SandboxProviderRuntime | undefined,
): SandboxSessionState | null {
  if (state === null || state === undefined || isRetiredSandboxSessionState(state)) return null;
  if (provider === undefined || state.providerName === provider.providerName) return state;
  const adopted = adopters.get(provider.implementation)?.(state);
  return adopted === undefined
    ? state
    : {
        ...state,
        providerName: provider.providerName,
        state: adopted,
        stateProtocolVersion: provider.stateProtocolVersion,
      };
}

interface RecordedSandboxProvider {
  readonly implementation: SandboxProviderRuntime["implementation"];
  readonly state: SandboxPreparedArtifact | null;
}

type RecordedSandboxProviderLookup = (
  state: SandboxPreparedArtifact | null,
  artifact: SandboxPreparedArtifact | undefined,
) => Promise<RecordedSandboxProvider | undefined> | RecordedSandboxProvider | undefined;

type RecordedSandboxStopsIdleCheck = (state: SandboxPreparedArtifact | null) => boolean;

const recordedSandboxProviderLookups = new WeakMap<
  object,
  {
    readonly lookup: RecordedSandboxProviderLookup;
    readonly stopsIdle?: RecordedSandboxStopsIdleCheck;
  }
>();

export function withRecordedSandboxProvider<Implementation extends object>(
  implementation: Implementation,
  lookup: RecordedSandboxProviderLookup,
  stopsIdle?: RecordedSandboxStopsIdleCheck,
): Implementation {
  recordedSandboxProviderLookups.set(implementation, { lookup, stopsIdle });
  return implementation;
}

export async function resolveRecordedSandboxProvider(
  provider: Pick<SandboxProviderRuntime, "implementation">,
  state: SandboxPreparedArtifact | null,
  loadArtifact: () => Promise<SandboxPreparedArtifact | undefined>,
): Promise<RecordedSandboxProvider | undefined> {
  const entry = recordedSandboxProviderLookups.get(provider.implementation);
  if (entry === undefined) return { implementation: provider.implementation, state };
  return await entry.lookup(state, await loadArtifact());
}

export function recordedSandboxStopsIdle(
  provider: Pick<SandboxProviderRuntime, "implementation">,
  recorded: SandboxSessionState | null | undefined,
): boolean {
  if (recorded === null || recorded === undefined) return true;
  const entry = recordedSandboxProviderLookups.get(provider.implementation);
  if (entry === undefined) return provider.implementation.onSessionIdle !== undefined;
  if (entry.stopsIdle !== undefined) return entry.stopsIdle(recorded.state);
  const resolved = entry.lookup(recorded.state, undefined);
  if (resolved instanceof Promise) return true;
  return resolved === undefined || resolved.implementation.onSessionIdle !== undefined;
}

export type SandboxPreparation = (open: () => Promise<SandboxSession>) => Promise<void>;

export interface SandboxAccess {
  readonly environment?: SandboxEnvironmentIdentity;
  readonly sessionId?: string;
  captureState(): Promise<SandboxState>;
  currentGeneration?(): string | null;
  delete?(options?: SandboxDeleteOptions): Promise<void>;
  get(): Promise<SandboxSession | null>;
  open(): Promise<SandboxSession | null>;
  prepare(work?: SandboxPreparation): void;
  stop(): Promise<void>;
}
