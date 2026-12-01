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

export type SandboxPreparation = (open: () => Promise<SandboxSession>) => Promise<void>;

export interface SandboxAccess {
  readonly environment?: SandboxEnvironmentIdentity;
  captureState(): Promise<SandboxState>;
  delete?(options?: SandboxDeleteOptions): Promise<void>;
  get(): Promise<SandboxSession | null>;
  open(): Promise<SandboxSession | null>;
  prepare(work?: SandboxPreparation): void;
  stop(): Promise<void>;
}

export const clearSandboxRunning = (state: SandboxState | undefined): SandboxState | undefined =>
  state?.running === undefined ? state : { session: state.session };

export function markSandboxRunning<Session extends { readonly sandboxState?: SandboxState }>(
  session: Session,
  idleTimeoutMs: number | undefined,
): Session {
  return idleTimeoutMs === undefined
    ? session
    : {
        ...session,
        sandboxState: {
          session: session.sandboxState?.session ?? null,
          running: { idleTimeoutMs },
        },
      };
}

export const isRetiredSandboxSessionState = (state: SandboxSessionState): boolean =>
  state.providerName === undefined || state.providerName === "microsandbox";

type Adopter = (state: SandboxSessionState) => SandboxPreparedArtifact | undefined;
type RecordedProvider = {
  readonly implementation: SandboxProviderRuntime["implementation"];
  readonly state: SandboxPreparedArtifact | null;
};
type RecordedLookup = (
  state: SandboxPreparedArtifact | null,
  artifact: SandboxPreparedArtifact | undefined,
) => RecordedProvider | undefined;

const adopters = new WeakMap<object, Adopter>();
const recordedLookups = new WeakMap<object, RecordedLookup>();

export function withAdoptedSandboxSessionStates<T extends object>(impl: T, adopt: Adopter): T {
  adopters.set(impl, adopt);
  return impl;
}

export function resolvePersistedSandboxSessionState(
  state: SandboxSessionState | null | undefined,
  provider: SandboxProviderRuntime | undefined,
): SandboxSessionState | null {
  if (state == null || isRetiredSandboxSessionState(state)) return null;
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

export function withRecordedSandboxProvider<T extends object>(impl: T, lookup: RecordedLookup): T {
  recordedLookups.set(impl, lookup);
  return impl;
}

export async function resolveRecordedSandboxProvider(
  provider: Pick<SandboxProviderRuntime, "implementation">,
  state: SandboxPreparedArtifact | null,
  loadArtifact: () => Promise<SandboxPreparedArtifact | undefined>,
): Promise<RecordedProvider | undefined> {
  const lookup = recordedLookups.get(provider.implementation);
  return lookup === undefined
    ? { implementation: provider.implementation, state }
    : lookup(state, await loadArtifact());
}

export function recordedSandboxStopsIdle(
  provider: Pick<SandboxProviderRuntime, "implementation">,
  recorded: SandboxSessionState | null | undefined,
): boolean {
  if (recorded == null) return true;
  const lookup = recordedLookups.get(provider.implementation);
  const resolved = lookup === undefined ? provider : lookup(recorded.state, undefined);
  return resolved === undefined || resolved.implementation.onSessionIdle !== undefined;
}
