import { SandboxTerminalCleanupKey } from "#context/keys.js";
import { withContextScope } from "#execution/session/step-scope/run-step.js";
import {
  unpackSerializedContext,
  unpackSessionState,
} from "#execution/session/compact-state-leaves.js";
import { deserializeContext } from "#context/serialize.js";
import { readDurableSession, type DurableSessionState } from "#execution/durable-session-store.js";
import { hydrateDurableSession } from "#execution/session.js";
import { createLogger, logError } from "#context/logging.js";
import type { SandboxSessionEndReason } from "#sandbox/state.js";

const log = createLogger("execution.session.finalization");

export async function reportSessionSandboxCleanupFailureStep(input: {
  readonly error: unknown;
  readonly outcome: string;
  readonly sessionId: string;
}): Promise<void> {
  "use step";

  logError(log, "failed to clean up terminal session sandbox", input.error, {
    outcome: input.outcome,
    sessionId: input.sessionId,
  });
}

export async function endSessionSandboxStep(input: {
  readonly reason: SandboxSessionEndReason;
  readonly serializedContext: Record<string, unknown>;
  readonly sessionState: DurableSessionState;
}): Promise<void> {
  "use step";

  const ctx = await deserializeContext(unpackSerializedContext(input.serializedContext));
  const durable = readDurableSession(unpackSessionState(input.sessionState));
  const session = hydrateDurableSession(durable);
  await withContextScope(ctx, session, async (enrichedSession) => {
    await ctx.get(SandboxTerminalCleanupKey)?.(input.reason);
    return { result: undefined, session: enrichedSession };
  });
}
