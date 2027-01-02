export const SESSION_STATE_KEYS = {
  childSessions: "eve.childSessions",
  nextTaskHold: "eve.harness.nextTaskHold",
  hitlRequests: "eve.runtime.hitl.requests",
  reportedSessionUsage: "eve.harness.reportedSessionUsage",
  reportedSessionUsageByModel: "eve.harness.reportedSessionUsageByModel",
  sessionProjection: "eve.harness.sessionProjection",
  turnClientContext: "eve.harness.turnClientContext",
  turnInterruptions: "eve.turn-interruptions",
  turnState: "eve.harness.turnState",
} as const;

export type SessionStateKey = (typeof SESSION_STATE_KEYS)[keyof typeof SESSION_STATE_KEYS];

type StateMap = Readonly<Record<string, unknown>>;

export interface SessionStateSlot<T> {
  readonly key: SessionStateKey;
  read(state: StateMap | undefined): T | undefined;
  write<S extends StateMap>(state: S | undefined, value: T | undefined): S | undefined;
}

export function sessionStateSlot<T>(key: SessionStateKey): SessionStateSlot<T> {
  return {
    key,
    read: (state) => state?.[key] as T | undefined,
    write<S extends StateMap>(state: S | undefined, value: T | undefined): S | undefined {
      const next: Record<string, unknown> = { ...state };
      if (value === undefined) delete next[key];
      else next[key] = value;
      return Object.keys(next).length === 0 ? undefined : (next as S);
    },
  };
}

export const nextTaskHold = sessionStateSlot<{
  readonly turnId: string;
  readonly taskIds: readonly string[];
  readonly woke?: true;
}>(SESSION_STATE_KEYS.nextTaskHold);

export const MAX_TURN_INTERRUPTIONS = 3;

const TURN_INTERRUPTIONS = sessionStateSlot<{ readonly turnId: string; readonly count: number }>(
  SESSION_STATE_KEYS.turnInterruptions,
);

export function turnInterruptions(state: StateMap | undefined, turnId: string): number {
  const stored = TURN_INTERRUPTIONS.read(state);
  return stored?.turnId === turnId ? stored.count : 0;
}

export function withTurnInterruptions<T extends { readonly state?: StateMap }>(
  session: T,
  turnId: string,
  count: number,
): T {
  return { ...session, state: TURN_INTERRUPTIONS.write(session.state, { count, turnId }) };
}
