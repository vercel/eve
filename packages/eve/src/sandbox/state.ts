import type { SandboxStopReason } from "#protocol/session-events/families/sandbox.js";
import type { SandboxProviderRuntime } from "#sandbox/provider.js";
import type { SandboxPreparedArtifact } from "#shared/sandbox-provider.js";
import type {
  SandboxAccess,
  SandboxPreparation,
  SandboxRunning,
  SandboxSessionEndReason,
  SandboxSessionState,
  SandboxState,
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
  if (state?.running === undefined) return state;
  const { running: _running, ...rest } = state;
  return rest;
}

export function recordReportedSandboxSession(
  state: SandboxState | undefined,
  providerSessionId: string | undefined,
): SandboxState | undefined {
  if (state === undefined) return state;
  const { pendingStopReason: _cleared, ...rest } = state;
  return providerSessionId === undefined
    ? rest
    : { ...rest, lastReportedSessionId: providerSessionId };
}

export function recordPendingSandboxStopReason(
  state: SandboxState | undefined,
  reason: SandboxStopReason,
): SandboxState | undefined {
  if (state === undefined) return state;
  return { ...state, pendingStopReason: reason };
}

export function markSandboxRunning<Session extends { readonly sandboxState?: SandboxState }>(
  session: Session,
  idleTimeoutMs: number | undefined,
): Session {
  if (idleTimeoutMs === undefined) return session;
  const { lastReportedSessionId, pendingStopReason } = session.sandboxState ?? {};
  return {
    ...session,
    sandboxState: {
      ...(lastReportedSessionId !== undefined && { lastReportedSessionId }),
      ...(pendingStopReason !== undefined && { pendingStopReason }),
      running: { idleTimeoutMs },
      session: session.sandboxState?.session ?? null,
    },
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
  readonly providerName?: string;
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
