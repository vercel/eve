import type { ToolStubHost } from "#execution/tool-stub-host.js";
import {
  getInProcessToolStubSession,
  openInProcessToolStubSession,
} from "#tool-stubs/in-process-state.js";
import { StubPlayback } from "#tool-stubs/playback.js";

export interface InProcessToolStubHost extends ToolStubHost {
  ensure(scope: import("#tool-stubs/types.js").StubScope, sessionId: string): void;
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
  return {
    ensure(scope, sessionId) {
      if (playbacks.has(scope.token)) return;
      if (getInProcessToolStubSession(sessionId) === undefined) {
        openInProcessToolStubSession(sessionId);
      }
      playbacks.set(scope.token, { playback: new StubPlayback(scope.rules), sessionId });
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
