import type {
  RuntimeActionResultHookPayload,
  SessionAuthContext,
  SessionControlIdentity,
} from "#channel/types.js";
import { pendingContinuation, pendingSessionEnd } from "#definitions/continuation.js";
import { readDurableSession } from "#execution/durable-session-read.js";
import { reportDroppedWirePayloadStep } from "#execution/report-dropped-wire-payload-step.js";
import {
  isWorkflowMessage,
  type SessionInbox,
  type SessionInboxHandle,
  type SessionInboxPayload,
  type SessionInboxReader,
} from "#execution/session-inbox/inbox.js";
import {
  SessionInboxPayloadError,
  decodeSessionInboxPayload,
} from "#execution/session-inbox/protocol.js";
import { controlDeliveryOf } from "#execution/session/control-delivery.js";
import type {
  ControlOrigin,
  DeliveryAdmission,
  SessionControl,
  SessionInputQueue,
  TurnSelection,
} from "#execution/session/input-queue.js";
import { routeSelectedDelivery } from "#execution/session/route-selected-delivery.js";
import { settleDuplicateDeliveryStep } from "#execution/session/settle-duplicate-delivery-step.js";
import type { SessionStateCursor } from "#execution/session/state-cursor.js";
import type { WorkflowToolRunMessage } from "#execution/tools/workflow/messages.js";
import type { ControlSettlement } from "#harness/facts.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { activeTurnIdOf, latestTurnIdOf } from "#protocol/session-projection.js";
import { openRequests } from "#protocol/session-projection/reader.js";

export type NextTurnInstruction =
  | { readonly kind: "prewarm"; readonly targetDeploymentId: string }
  | { readonly kind: "workflow"; readonly message: WorkflowToolRunMessage }
  | { readonly kind: SessionControl; readonly origin?: ControlOrigin }
  | { readonly kind: "end"; readonly hook: string }
  | { readonly kind: "closed" }
  | { readonly kind: "cancel-turn"; readonly origin?: ControlOrigin }
  | { readonly kind: "cancel-working-tasks"; readonly origin?: ControlOrigin }
  | TurnSelection;

export async function nextTurnDelivery(input: {
  readonly inbox: SessionInboxReader &
    Pick<SessionInboxHandle, "awaitingHandover" | "whenHandoverSettled">;
  readonly cursor: SessionStateCursor;
  readonly hasWorkingTasks: () => boolean;
  readonly queue: SessionInputQueue;
  readonly ignore: (settlement: ControlSettlement) => Promise<void>;
  readonly whileWaiting?: () => Promise<void>;
}): Promise<NextTurnInstruction> {
  const { inbox, cursor, queue } = input;
  let freshSequence: number | undefined;
  while (true) {
    const end = pendingSessionEnd(cursor.serializedContext);
    if (end !== undefined) return { kind: "end", ...end };

    const selected = queue.takeNext({
      freshSequence: inbox.hasPending() ? undefined : freshSequence,
    });
    if (selected?.kind === "control")
      return selected.origin === undefined
        ? { kind: selected.control }
        : { kind: selected.control, origin: selected.origin };
    if (selected?.kind === "turn") {
      const routed = await routeSelectedDelivery(selected, cursor);
      const endAfterRoute = pendingSessionEnd(cursor.serializedContext);
      if (endAfterRoute !== undefined) return { kind: "end", ...endAfterRoute };
      if (routed.kind === "cancel-turn") return routed;
      if (routed.kind === "consumed") continue;
      return routed;
    }

    if (queue.pendingCount === 0 && !inbox.hasPending()) {
      const continuation = pendingContinuation(
        cursor.serializedContext,
        latestTurnIdOf(storedProjection(readDurableSession(cursor.sessionState).state)),
      );
      if (continuation !== undefined) {
        if (inbox.awaitingHandover) {
          await inbox.whenHandoverSettled();
          continue;
        }
        if (queue.enqueueDelivery(continuation) !== undefined) continue;
      }
    }

    if (!inbox.hasPending()) {
      const targetDeploymentId = queue.takePrewarmDeployment();
      if (targetDeploymentId !== undefined) return { kind: "prewarm", targetDeploymentId };
    }

    if (!inbox.hasPending()) await input.whileWaiting?.();
    const wasIdle = queue.pendingCount === 0;
    const payload = await inbox.next();
    if (payload === undefined) return { kind: "closed" };

    const admitted = await admitSessionInboxPayload(payload, input);
    freshSequence =
      wasIdle && admitted.kind === "delivery" ? admitted.admission.sequence : undefined;
    if (admitted.kind === "workflow") return { kind: "workflow", message: admitted.message };
    if (admitted.kind === "unsupported") {
      await input.ignore(admitted.settlement);
      continue;
    }
    if (admitted.kind !== "cancel") continue;
    const projection = storedProjection(readDurableSession(cursor.sessionState).state);
    const view = projection.view;
    const stale =
      payload.kind === "cancel" &&
      payload.turnId !== undefined &&
      payload.turnId !== activeTurnIdOf(projection);
    if (!stale && openRequests(view).some((row) => row.request.kind === "budget")) {
      return { kind: "cancel-turn", origin: admitted.origin };
    }
    if (!stale && input.hasWorkingTasks()) {
      return { kind: "cancel-working-tasks", origin: admitted.origin };
    }
    if (admitted.origin !== undefined)
      await input.ignore({
        control: controlDeliveryOf(admitted.origin),
        outcome: "ignored",
        source: "cancel",
      });
  }
}

type SessionAdmission =
  | { readonly admission: DeliveryAdmission; readonly kind: "delivery" }
  | { readonly kind: "cancel"; readonly origin?: ControlOrigin }
  | { readonly kind: "consumed" }
  | { readonly kind: "unsupported"; readonly settlement: ControlSettlement }
  | { readonly kind: "runtime-action-result"; readonly payload: RuntimeActionResultHookPayload }
  | { readonly kind: "workflow"; readonly message: WorkflowToolRunMessage };

export async function admitSessionInboxPayload(
  value: SessionInboxPayload,
  input: {
    readonly queue: SessionInputQueue;
    readonly cursor: SessionStateCursor;
    readonly inbox: Pick<SessionInbox, "ownerRunId">;
  },
): Promise<SessionAdmission> {
  if (value.kind === "session-failure") throw new Error(value.error);
  if (value.kind === "runtime-action-result")
    return { kind: "runtime-action-result", payload: value };
  if (isWorkflowMessage(value)) return { kind: "workflow", message: value };
  if (value.kind === "authorization-callback") {
    input.queue.enqueueAuthorization(value.payloads);
    return { kind: "consumed" };
  }
  if (value.kind === "subagent-interaction") {
    return { kind: "consumed" };
  }

  let command;
  try {
    command = decodeSessionInboxPayload(value);
  } catch (error) {
    if (!(error instanceof SessionInboxPayloadError)) throw error;
    await reportDroppedWirePayloadStep({ detail: error.message, family: "session-inbox" });
    const settlement = unsupportedControl(value, error.message);
    return settlement === undefined ? { kind: "consumed" } : { kind: "unsupported", settlement };
  }

  switch (command.kind) {
    case "session-prewarm":
      if (command.expectedOwnerRunId === input.inbox.ownerRunId())
        input.queue.prepareOnDeployment(command.targetDeploymentId);
      return { kind: "consumed" };
    case "deliver": {
      const admission = input.queue.enqueueDelivery(command);
      if (admission === undefined) {
        await input.cursor.advance((state) =>
          settleDuplicateDeliveryStep({ ...state, delivery: command }),
        );
        return { kind: "consumed" };
      }
      return { admission, kind: "delivery" };
    }
    case "clear":
      input.queue.enqueueControl("clear", controlOrigin(command));
      return { kind: "cancel" };
    case "compact":
      input.queue.enqueueControl("compact", controlOrigin(command));
      return { kind: "consumed" };
    case "session-timeout":
      if (command.ownerRunId === input.inbox.ownerRunId()) {
        input.queue.enqueueControl("expired");
      }
      return { kind: "consumed" };
    case "reset":
      input.queue.enqueueControl("reset", controlOrigin(command));
      return { kind: "cancel" };
    case "cancel": {
      const origin = controlOrigin(command);
      return origin === undefined ? { kind: "cancel" } : { kind: "cancel", origin };
    }
  }
}

export function controlOrigin(command: SessionControlIdentity): ControlOrigin {
  return command.auth === undefined
    ? { deliveryId: command.deliveryId }
    : { auth: command.auth, deliveryId: command.deliveryId };
}

function unsupportedControl(
  value: SessionInboxPayload,
  reason: string,
): ControlSettlement | undefined {
  const { auth, deliveryId, kind } = value as Record<string, unknown>;
  if (typeof deliveryId !== "string" || deliveryId.length === 0) return undefined;
  const origin =
    typeof auth === "object" && auth !== null
      ? { auth: auth as SessionAuthContext, deliveryId }
      : { deliveryId };
  return {
    control: controlDeliveryOf(origin),
    outcome: "failed",
    reason,
    source: typeof kind === "string" && kind.length > 0 ? kind : "unknown",
  };
}
