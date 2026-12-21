import type { DeliverHookPayload, DeliverPayload, SessionAuthContext } from "#channel/types.js";
import type { ConsumedDelivery } from "#harness/session-machine/transitions.js";
import type { HarnessStepInput, StepInput } from "#harness/types.js";
import { defined } from "#harness/facts.js";
import type { AdmittedDelivery } from "#harness/session-machine/deliveries.js";
import { userPartsOf } from "#execution/attachments/user-parts.js";
import type { Principal } from "#protocol/session-events/envelope.js";
import type { DeliverySource } from "#protocol/session-events/families/delivery.js";
import type { DeliveryRow } from "#protocol/session-projection/tables.js";
import type { JsonObject } from "#shared/json.js";
import { isObject } from "#shared/guards.js";
import { toImportedHistoryMessages } from "#internal/session-history.js";

export { toImportedHistoryMessages };

export interface DeliveryAdmission {
  readonly deliveries: readonly AdmittedDelivery[];
  readonly inputs: readonly HarnessStepInput[];
}

export function deliveryMetadataOf(value: unknown): JsonObject | undefined {
  return isObject(value) ? (value as JsonObject) : undefined;
}

export function deliverySourceOf(
  metadata: {
    readonly channelKind?: string;
    readonly channelName?: string;
    readonly hook?: string;
  },
  options?: { readonly fallbackChannel?: string; readonly scheduleId?: string },
): DeliverySource | undefined {
  const channel = metadata.channelKind ?? options?.fallbackChannel;
  if (channel === undefined) return undefined;
  return defined({
    channel,
    channelName: metadata.channelName,
    hook: metadata.hook,
    scheduleId: options?.scheduleId,
  });
}

export function planAdmission(input: {
  readonly delivery: DeliverHookPayload;
  readonly payloads: readonly {
    readonly payload: DeliverPayload;
    readonly input: StepInput | undefined;
  }[];
  readonly status?: (deliveryId: string) => DeliveryRow["status"] | undefined;
  readonly channelKind: string;
}): DeliveryAdmission {
  const { delivery } = input;
  const deliveries: AdmittedDelivery[] = [];
  const inputs: HarnessStepInput[] = [];
  const principal = principalOf(delivery.auth);
  const reply = delivery.reply;
  for (const { input: stepInput, payload } of input.payloads) {
    const index = delivery.payloads.indexOf(payload);
    const metadata = delivery.deliveryMetadata?.find((entry) => entry.payloadIndex === index);
    if (metadata === undefined)
      throw new Error(
        "Session delivery has no identity. Assign delivery metadata at dispatch before admission.",
      );
    const deliveryId = metadata.deliveryId;
    const deliveryMetadata = deliveryMetadataOf(payload.metadata);
    const source = deliverySourceOf(metadata, {
      fallbackChannel: input.channelKind,
      scheduleId: delivery.schedule?.definition,
    })!;
    const status = input.status?.(deliveryId);
    if (stepInput === undefined) {
      if (status !== "settled")
        deliveries.push(
          defined({
            deliveryId,
            ignored: {},
            metadata: deliveryMetadata,
            principal,
            recorded: status !== undefined,
            source,
          }),
        );
      continue;
    }
    if (status === undefined)
      deliveries.push(
        defined({ deliveryId, metadata: deliveryMetadata, principal, reply, source }),
      );
    const consumed: ConsumedDelivery = defined({
      deliveryId,
      history:
        (stepInput.history?.length ?? 0) > 0
          ? toImportedHistoryMessages(stepInput.history!)
          : undefined,
      parts: stepInput.message === undefined || reply ? [] : userPartsOf(stepInput.message),
    });
    const { answers, ...rest } = stepInput;
    inputs.push(
      answers === undefined || answers.length === 0
        ? { ...rest, deliveries: [consumed] }
        : {
            ...rest,
            answers: answers.map((answer, index) =>
              defined({
                interactionId: answer.interactionId,
                optionId: answer.optionId,
                text: answer.text,
                deliveryId,
                responseId: `response_${deliveryId}_${String(index)}`,
              }),
            ),
            deliveries: [consumed],
          },
    );
  }
  return { deliveries, inputs };
}

export function principalOf(auth: SessionAuthContext | null | undefined): Principal | undefined {
  if (auth === undefined || auth === null) return undefined;
  return defined({ id: auth.principalId, issuer: auth.issuer, type: auth.principalType });
}
