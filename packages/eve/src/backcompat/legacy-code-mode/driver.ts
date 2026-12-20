import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import {
  continuationsOfKind,
  findContinuation,
  settleContinuationCall,
} from "#execution/core/continuation-driver.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import { asksAbout, withdrawAsks } from "#hosts/fenced/asks.js";
import { SUPERSEDED_BY_MESSAGE } from "#protocol/session-projection/reader.js";
import { isObject } from "#shared/guards.js";

export const LEGACY_CODE_MODE_CONTINUATION_KIND = "code-mode";

const LEGACY_UPGRADE_INTERRUPTED_MESSAGE =
  "This code-mode execution was paused before a runtime upgrade and could not be resumed. Re-run the tool call if still needed.";

function toolNameOf(store: SessionStore, callId: string): string | undefined {
  const entry = findContinuation(store, callId, LEGACY_CODE_MODE_CONTINUATION_KIND);
  if (entry !== undefined && isObject(entry.state) && typeof entry.state.toolName === "string") {
    return entry.state.toolName;
  }
  return store.view().projection.view.calls[callId]?.capability.name;
}

async function cancelOwnedDescendants(
  runtime: StepRuntime,
  store: SessionStore,
  callId: string,
  reason: string,
): Promise<void> {
  for (const batch of store.view().turn.batches.filter((b) => b.owner === callId)) {
    for (const [childId, work] of Object.entries(batch.work)) {
      const { phase } = work;
      if (phase.kind === "settled") continue;
      const driver =
        phase.kind === "running_driver"
          ? runtime.config.continuations?.find((e) => e.kind === phase.driver.kind)
          : undefined;
      if (driver !== undefined) await driver.cancel(runtime, store, childId);
      else await withdrawAsks(store, asksAbout(store, childId), reason);
    }
  }
}

export const legacyCodeModeContinuationDriver: ContinuationDriver = {
  async cancel(runtime, store, callId) {
    await cancelOwnedDescendants(runtime, store, callId, SUPERSEDED_BY_MESSAGE);
    await withdrawAsks(store, asksAbout(store, callId), SUPERSEDED_BY_MESSAGE);
    await settleContinuationCall(runtime, store, callId, toolNameOf(store, callId), {
      type: "json",
      value: { interrupted: true },
    });
  },
  inspect(_runtime, store) {
    const owned = new Set(
      store.view().turn.batches.flatMap((b) => (b.owner === undefined ? [] : [b.owner])),
    );
    return continuationsOfKind(store, LEGACY_CODE_MODE_CONTINUATION_KIND).map((summary) =>
      owned.has(summary.callId)
        ? { ...summary, waiting: { hookTokens: [`batch:${summary.callId}`] as const } }
        : summary,
    );
  },
  kind: LEGACY_CODE_MODE_CONTINUATION_KIND,
  recoverInterrupted(continuation) {
    return continuation;
  },
  async resume(runtime, store, callId) {
    await cancelOwnedDescendants(runtime, store, callId, LEGACY_UPGRADE_INTERRUPTED_MESSAGE);
    await withdrawAsks(store, asksAbout(store, callId), LEGACY_UPGRADE_INTERRUPTED_MESSAGE);
    await settleContinuationCall(runtime, store, callId, toolNameOf(store, callId), {
      type: "error-text",
      value: LEGACY_UPGRADE_INTERRUPTED_MESSAGE,
    });
    return { outcome: { kind: "continue" }, session: store.session() };
  },
  resumeBatch(continuation) {
    const { waiting: _waiting, ...runnable } = continuation;
    return runnable;
  },
};
