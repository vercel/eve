import type { ToolStubHost } from "#execution/tool-stub-host.js";
import type { StubPlaybackSnapshot } from "#shared/tool-stubs.js";
import {
  getInProcessToolStubSession,
  openInProcessToolStubSession,
} from "#tool-stubs/in-process-state.js";
import { StubPlayback } from "#tool-stubs/playback.js";

export interface InProcessToolStubHost extends ToolStubHost {
  ensure(
    scope: import("#tool-stubs/types.js").StubScope,
    sessionId: string,
    persisted?: StubPlaybackSnapshot,
  ): void;
  snapshot(token: string): StubPlaybackSnapshot | undefined;
  close(token: string): void;
  clear(): void;
}

export function createInProcessToolStubs(): InProcessToolStubHost {
  const playbacks = new Map<
    string,
    { readonly playback: StubPlayback; readonly sessionId: string }
  >();
  const entryOf = (token: string) => {
    const entry = playbacks.get(token);
    if (entry === undefined) throw new Error("Tool stub playback ended before its session.");
    return entry;
  };
  const mergePersistedSessionState = (
    sessionId: string,
    persisted: StubPlaybackSnapshot | undefined,
  ) => {
    const state = getInProcessToolStubSession(sessionId) ?? openInProcessToolStubSession(sessionId);
    if (persisted === undefined) return;
    for (const id of persisted.matchedRuleIds) state.matched.add(id);
    if (state.failure === undefined && persisted.failure !== undefined) {
      state.failure = persisted.failure;
    }
  };
  return {
    ensure(scope, sessionId, persisted) {
      const existing = playbacks.get(scope.token);
      if (existing !== undefined) {
        if (persisted !== undefined) {
          existing.playback.mergePositions(persisted.positions);
          mergePersistedSessionState(existing.sessionId, persisted);
        }
        return;
      }
      mergePersistedSessionState(sessionId, persisted);
      playbacks.set(scope.token, {
        playback: new StubPlayback(scope.rules, persisted?.positions),
        sessionId,
      });
    },
    snapshot(token) {
      const entry = playbacks.get(token);
      if (entry === undefined) return undefined;
      const state = getInProcessToolStubSession(entry.sessionId);
      return {
        positions: entry.playback.snapshotPositions(),
        matchedRuleIds: state === undefined ? [] : [...state.matched],
        ...(state?.failure !== undefined && { failure: state.failure }),
      };
    },
    close(token) {
      playbacks.delete(token);
    },
    clear() {
      playbacks.clear();
    },
    async serve(scope, sessionId, run) {
      openInProcessToolStubSession(sessionId);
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
      if (result.kind === "stub")
        getInProcessToolStubSession(sessionId)?.matched.add(result.ruleId);
      else if (result.kind === "error") {
        const state = getInProcessToolStubSession(sessionId);
        if (state !== undefined && state.failure === undefined) state.failure = result.error;
      }
      return result;
    },
    async fail(scope, callId, error) {
      const { playback, sessionId } = entryOf(scope.token);
      if (playback.fail(callId, error).kind === "error") {
        const state = getInProcessToolStubSession(sessionId);
        if (state !== undefined && state.failure === undefined) state.failure = error;
      }
    },
  };
}
