import { eveGlobal } from "#shared/eve-global.js";

const MAX_RETAINED_SESSIONS = 1_000;

export interface InProcessToolStubSessionState {
  readonly matched: Set<string>;
  failure?: string;
}

const sessions = eveGlobal(
  "eve.in-process.tool-stub-sessions",
  () => new Map<string, InProcessToolStubSessionState>(),
);

export function openInProcessToolStubSession(sessionId: string): InProcessToolStubSessionState {
  if (sessions.size >= MAX_RETAINED_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest !== undefined) sessions.delete(oldest);
  }
  const state: InProcessToolStubSessionState = { matched: new Set() };
  sessions.set(sessionId, state);
  return state;
}

export function getInProcessToolStubSession(
  sessionId: string,
): InProcessToolStubSessionState | undefined {
  return sessions.get(sessionId);
}

export function readInProcessMatchedStubRules(sessionId: string): readonly string[] | undefined {
  const state = sessions.get(sessionId);
  return state === undefined ? undefined : [...state.matched];
}

export function readInProcessStubFailure(sessionId: string): string | undefined {
  return sessions.get(sessionId)?.failure;
}
