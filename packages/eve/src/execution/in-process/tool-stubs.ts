import type { ToolStubHost } from "#execution/tool-stub-host.js";
import { eveGlobal } from "#shared/eve-global.js";
import { StubPlayback } from "#tool-stubs/playback.js";

interface InProcessStubSessionState {
  readonly matched: Set<string>;
  failure?: string;
}

const MAX_RETAINED_SESSIONS = 1_000;
const sessions = eveGlobal(
  "eve.in-process.tool-stub-sessions",
  () => new Map<string, InProcessStubSessionState>(),
);

export function readInProcessMatchedStubRules(sessionId: string): readonly string[] | undefined {
  const state = sessions.get(sessionId);
  return state === undefined ? undefined : [...state.matched];
}

export function readInProcessStubFailure(sessionId: string): string | undefined {
  return sessions.get(sessionId)?.failure;
}

export function createInProcessToolStubs(): ToolStubHost {
  const playbacks = new Map<
    string,
    { readonly playback: StubPlayback; readonly sessionId: string }
  >();
  const entryOf = (token: string) => {
    const entry = playbacks.get(token);
    if (entry === undefined) throw new Error("Tool stub playback ended before its session.");
    return entry;
  };
  return {
    async serve(scope, sessionId, run) {
      if (sessions.size >= MAX_RETAINED_SESSIONS) {
        const oldest = sessions.keys().next().value;
        if (oldest !== undefined) sessions.delete(oldest);
      }
      sessions.set(sessionId, { matched: new Set() });
      playbacks.set(scope.token, { playback: new StubPlayback(scope.rules), sessionId });
      try {
        return await run();
      } finally {
        playbacks.delete(scope.token);
      }
    },
    call: async (scope, call) => {
      const { playback, sessionId } = entryOf(scope.token);
      const result = playback.call(call);
      if (result.kind === "stub") {
        sessions.get(sessionId)?.matched.add(result.ruleId);
      }
      return result;
    },
    async fail(scope, callId, error) {
      const { playback, sessionId } = entryOf(scope.token);
      const result = playback.fail(callId, error);
      if (result.kind === "error") {
        const state = sessions.get(sessionId);
        if (state !== undefined && state.failure === undefined) {
          state.failure = error;
        }
      }
    },
  };
}
