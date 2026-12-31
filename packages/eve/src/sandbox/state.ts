import { getSandboxEnvironmentRuntime } from "#context/sandbox-environment.js";
import type { SandboxProviderRuntime } from "#sandbox/provider.js";
import type { SandboxPreparedArtifact } from "#shared/sandbox-provider.js";
import {
  SANDBOX_ENVIRONMENT_SYMBOL,
  type SandboxAccess,
  type SandboxEnvironmentIdentity,
  type SandboxPreparation,
  type SandboxRunning,
  type SandboxSessionEndReason,
  type SandboxSessionState,
  type SandboxState,
} from "#shared/sandbox-session.js";

export type {
  SandboxAccess,
  SandboxPreparation,
  SandboxRunning,
  SandboxSessionEndReason,
  SandboxSessionState,
  SandboxState,
};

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

/**
 * Converts persisted session state recorded by another sandbox provider into
 * state owned by the adopting provider, or returns `undefined` to leave the
 * record unadopted.
 */
export type SandboxSessionStateAdopter = (
  state: SandboxSessionState,
) => SandboxPreparedArtifact | undefined;

const adopters = new WeakMap<object, SandboxSessionStateAdopter>();

/**
 * Registers a persisted-state adopter on a {@link SandboxProviderImplementation}
 * so existing sessions created under a previous provider name can resume
 * without losing their sandbox across a provider migration.
 */
export function withAdoptedSandboxSessionStates<Implementation extends object>(
  implementation: Implementation,
  adopt: SandboxSessionStateAdopter,
): Implementation {
  adopters.set(implementation, adopt);
  return implementation;
}

/**
 * Target provider accepted by {@link resolvePersistedSandboxSessionState}: either a configured
 * sandbox environment or a provider descriptor containing the registered implementation.
 */
export type SandboxSessionStateTarget =
  | SandboxEnvironmentIdentity
  | {
      readonly implementation: object;
      readonly providerName: string;
      readonly stateProtocolVersion?: number;
    };

/**
 * Resolves a persisted {@link SandboxSessionState} against the target sandbox
 * environment or provider descriptor, applying any adopter registered with
 * {@link withAdoptedSandboxSessionStates}.
 */
export function resolvePersistedSandboxSessionState(
  state: SandboxSessionState | null | undefined,
  provider: SandboxSessionStateTarget | undefined,
): SandboxSessionState | null {
  if (state === null || state === undefined || isRetiredSandboxSessionState(state)) return null;
  const runtime =
    provider !== undefined && SANDBOX_ENVIRONMENT_SYMBOL in provider
      ? getSandboxEnvironmentRuntime(provider)
      : provider;
  if (runtime === undefined || state.providerName === runtime.providerName) return state;
  const adopted = adopters.get(runtime.implementation)?.(state);
  return adopted === undefined
    ? state
    : {
        ...state,
        providerName: runtime.providerName,
        state: adopted,
        stateProtocolVersion: runtime.stateProtocolVersion ?? 1,
      };
}

interface RecordedSandboxProvider {
  readonly implementation: SandboxProviderRuntime["implementation"];
  readonly state: SandboxPreparedArtifact | null;
}

type RecordedSandboxProviderLookup = (
  state: SandboxPreparedArtifact | null,
  artifact: SandboxPreparedArtifact | undefined,
) => Promise<RecordedSandboxProvider | undefined>;

type RecordedSandboxStopsIdleCheck = (state: SandboxPreparedArtifact | null) => boolean;

const recordedSandboxProviderLookups = new WeakMap<
  object,
  {
    readonly lookup: RecordedSandboxProviderLookup;
    readonly stopsIdle: RecordedSandboxStopsIdleCheck;
  }
>();

export function withRecordedSandboxProvider<Implementation extends object>(
  implementation: Implementation,
  lookup: RecordedSandboxProviderLookup,
  stopsIdle: RecordedSandboxStopsIdleCheck,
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
  return entry === undefined
    ? provider.implementation.onSessionIdle !== undefined
    : entry.stopsIdle(recorded.state);
}
