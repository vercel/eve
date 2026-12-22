import { buildAdapterContext } from "#channel/adapter-context.js";
import { createLogger } from "#context/logging.js";
import { setChannelContext } from "#execution/channel-context.js";
import { readDurableSession, type DurableSessionState } from "#execution/durable-session-store.js";
import { hydrateDurableSession } from "#execution/session.js";
import type { WithSessionStateDelta } from "#execution/session/state-delta.js";
import { withContextScope } from "#execution/session/step-scope/run-step.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { activeTurn } from "#protocol/session-projection/selectors.js";
import { ChannelKey } from "#execution/session/runtime-context-keys.js";
import { deserializeContext, serializeContext } from "#execution/session/serialize-context.js";

const log = createLogger("execution.session.status-keepalive");

export interface RefreshChannelStatusInput {
  readonly serializedContext: Record<string, unknown>;
  readonly sessionState: DurableSessionState;
}

export interface RefreshChannelStatusResult {
  readonly active: boolean;
  readonly serializedContext: Record<string, unknown>;
}

export async function refreshChannelStatus(
  input: RefreshChannelStatusInput,
): Promise<WithSessionStateDelta<RefreshChannelStatusResult>> {
  return await withSessionStateDelta(input, runRefreshChannelStatus);
}

function suspendedTurnOf(state: Parameters<typeof storedProjection>[0]) {
  const { view } = storedProjection(state);
  const turn = activeTurn(view);
  return turn === undefined ? undefined : { turnId: turn.turnId, view };
}

async function runRefreshChannelStatus(
  input: RefreshChannelStatusInput,
): Promise<RefreshChannelStatusResult> {
  try {
    const ctx = await deserializeContext(input.serializedContext);
    const adapter = ctx.get(ChannelKey);
    const keepalive = adapter?.statusKeepalive;
    if (adapter === undefined || keepalive === undefined) {
      return { active: false, serializedContext: input.serializedContext };
    }
    const durable = readDurableSession(input.sessionState);
    const { result: active } = await withContextScope(
      ctx,
      hydrateDurableSession(durable),
      async (session) => {
        const adapterCtx = buildAdapterContext(adapter, ctx);
        const refreshed = await keepalive.refresh(adapterCtx, suspendedTurnOf(durable.state));
        setChannelContext(ctx, { ...adapter, state: { ...adapterCtx.state } });
        return { result: refreshed, session };
      },
    );
    return { active, serializedContext: serializeContext(ctx) };
  } catch (error) {
    log.warn("failed to refresh channel status while turn was suspended", {
      error,
      sessionId: input.sessionState.sessionId,
    });
    return { active: false, serializedContext: input.serializedContext };
  }
}
