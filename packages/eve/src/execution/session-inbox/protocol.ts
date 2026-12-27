import type {
  DeliverHookPayload,
  SessionCommand,
  SessionTimeoutHookPayload,
} from "#channel/types.js";
import { withoutPreV27Answers } from "#backcompat/v26/pre-v27-inbox.js";
import { validateDeliveryIdempotencyKey } from "#channel/delivery-idempotency.js";

import type { SessionPrewarmPayload } from "#execution/session-inbox/prewarm-payload.js";

type DecodedSessionInbox =
  | SessionPrewarmPayload
  | DeliverHookPayload
  | SessionTimeoutHookPayload
  | Extract<
      SessionCommand,
      { readonly kind: "cancel" | "clear" | "compact" | "reset" | "emit-data" }
    >;

export class SessionInboxPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionInboxPayloadError";
  }
}

export function withoutOfferedTakeover(delivery: DeliverHookPayload): DeliverHookPayload {
  if (delivery.offeredTakeover === undefined) return delivery;
  const { offeredTakeover: _offeredTakeover, ...rest } = delivery;
  return rest;
}

export function decodeSessionInboxPayload(value: unknown): DecodedSessionInbox {
  if (value === null || typeof value !== "object" || !("kind" in value)) {
    throw new SessionInboxPayloadError("Session inbox payload must be an object with a kind.");
  }
  const payload = value as Record<string, unknown>;
  if (payload.kind === "send" || payload.kind === "deliver") {
    try {
      validateDeliveryIdempotencyKey(payload.idempotencyKey);
    } catch (error) {
      throw new SessionInboxPayloadError((error as Error).message);
    }
  }
  switch (payload.kind) {
    case "send": {
      if (payload.payload === null || typeof payload.payload !== "object") {
        throw new SessionInboxPayloadError("Session send payload must be an object.");
      }
      const command = value as Extract<SessionCommand, { readonly kind: "send" }>;
      return {
        idempotencyKey: command.idempotencyKey,
        auth: command.auth,
        schedule: command.schedule,
        title: command.title,
        caller: command.caller,
        deliveryMetadata:
          command.delivery === undefined ? undefined : [{ ...command.delivery, payloadIndex: 0 }],
        kind: "deliver",
        payloads: [withoutPreV27Answers(command.payload)],
        requestId: command.requestId,
        turnPolicy: command.turnPolicy,
        ...(command.principalPolicy !== undefined && {
          principalPolicy: command.principalPolicy,
        }),
        ...(command.preserveAuthAttributes !== undefined && {
          preserveAuthAttributes: command.preserveAuthAttributes,
        }),
        ...(command.offeredTakeover !== undefined && {
          offeredTakeover: command.offeredTakeover,
        }),
        ...(command.steeredBy !== undefined && { steeredBy: command.steeredBy }),
        ...(command.reply === true && { reply: true }),
      };
    }
    case "deliver": {
      if (!Array.isArray(payload.payloads)) {
        throw new SessionInboxPayloadError("Session delivery payloads must be an array.");
      }
      const delivery = value as DeliverHookPayload;
      return { ...delivery, payloads: delivery.payloads.map(withoutPreV27Answers) };
    }
    case "session-prewarm":
      if (
        typeof payload.expectedOwnerRunId !== "string" ||
        typeof payload.targetDeploymentId !== "string" ||
        payload.targetDeploymentId.length === 0 ||
        payload.targetDeploymentId === "latest"
      )
        throw new SessionInboxPayloadError("Invalid session prewarm hint.");
      return value as SessionPrewarmPayload;
    case "cancel":
    case "clear":
    case "compact":
    case "reset":
      if (typeof payload.deliveryId !== "string" || payload.deliveryId.length === 0) {
        throw new SessionInboxPayloadError("Session controls require a nonempty deliveryId.");
      }
      return value as DecodedSessionInbox;
    case "emit-data": {
      const data =
        payload.data !== null && typeof payload.data === "object"
          ? (payload.data as Record<string, unknown>)
          : undefined;
      if (
        data === undefined ||
        typeof data.kind !== "string" ||
        data.kind.trim().length === 0 ||
        (data.id !== undefined && (typeof data.id !== "string" || data.id.length === 0)) ||
        !("value" in data) ||
        data.value === undefined
      ) {
        throw new SessionInboxPayloadError(
          "Session emit-data command needs a valid custom data payload.",
        );
      }
      return value as DecodedSessionInbox;
    }
    case "session-timeout":
      return value as DecodedSessionInbox;
    default:
      throw new SessionInboxPayloadError(
        `This session does not support the ${JSON.stringify(payload.kind)} command.`,
      );
  }
}
