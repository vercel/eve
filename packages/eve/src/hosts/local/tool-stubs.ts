import type { ToolStubHost } from "#execution/tool-stub-host.js";
import type { StubScope } from "#tool-stubs/types.js";
import {
  getInProcessToolStubSession,
  openInProcessToolStubSession,
} from "#tool-stubs/in-process-state.js";
import { StubPlayback } from "#tool-stubs/playback.js";

export interface InProcessToolStubs extends ToolStubHost {
  open(scope: StubScope, sessionId: string): boolean;
  close(token: string): void;
}

export function createInProcessToolStubs(): InProcessToolStubs {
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
    open(scope, sessionId) {
      if (playbacks.has(scope.token)) return false;
      openInProcessToolStubSession(sessionId);
      playbacks.set(scope.token, { playback: new StubPlayback(scope.rules), sessionId });
      return true;
    },
    close(token) {
      playbacks.delete(token);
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
