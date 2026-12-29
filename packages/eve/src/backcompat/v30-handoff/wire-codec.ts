import type { DeliverHookPayload, DeliverPayload, SessionCommand } from "#channel/types.js";
import type { HarnessStepInput, SubmittedAnswer } from "#harness/types.js";
import { toPendingDelivery } from "#hosts/fenced/session-record.js";
import { userPartsOf } from "#hosts/runtime/delivery.js";
import {
  TOKEN_PREFIX,
  type ExternalHookDecodeInput,
  type ExternalHookDecodeResult,
  type ExternalHookPayloadDecoder,
  type MailboxEntry,
} from "#hosts/world/world-actor-io.js";
import type { WorldPort } from "#hosts/world/world-port.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import {
  isSessionInboxHookToken,
  logicalSessionInboxToken,
} from "#shared/session-inbox-address.js";

const ENCR_PREFIX_BYTES = 4;
const AES_GCM_NONCE_BYTES = 12;
const AES_GCM_TAG_BITS = 128;
const text = new TextDecoder();

export interface AddressedMailboxEntry {
  readonly entry: MailboxEntry;
  readonly resumeId: string;
}

export interface DecodeWorldHookPayloadInput {
  readonly deploymentId?: string;
  readonly fallbackDecrypt?: (bytes: Uint8Array) => Promise<Uint8Array | undefined>;
  readonly raw: unknown;
  readonly runId: string;
}

type InboxInputEnvelope = Pick<
  DeliverHookPayload | Extract<SessionCommand, { readonly kind: "send" }>,
  | "auth"
  | "idempotencyKey"
  | "preserveAuthAttributes"
  | "principalPolicy"
  | "reply"
  | "steeredBy"
  | "turnPolicy"
>;

function hasAsciiPrefix(bytes: Uint8Array, prefix: string): boolean {
  if (bytes.byteLength < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix.charCodeAt(i)) return false;
  }
  return true;
}

function resolveDevalueNode(table: readonly unknown[], value: unknown, depth = 0): unknown {
  if (depth > 32 || typeof value !== "number") return value;
  if (value === -1) return undefined;
  if (value === -2) return Number.NaN;
  if (value === -3) return Number.POSITIVE_INFINITY;
  if (value === -4) return Number.NEGATIVE_INFINITY;
  if (value === -5) return -0;
  if (value < 0 || value >= table.length) return undefined;
  const entry = table[value];
  if (Array.isArray(entry)) {
    if (entry.length >= 2 && typeof entry[0] === "string") {
      if (entry[0] === "Date" && typeof entry[1] === "string") return new Date(entry[1]);
      if (entry[0] === "NullProto" && typeof entry[1] === "number") {
        return resolveDevalueNode(table, entry[1], depth + 1);
      }
      return undefined;
    }
    return entry.map((item) =>
      typeof item === "number" ? resolveDevalueNode(table, item, depth + 1) : item,
    );
  }
  if (isObject(entry)) {
    const resolved: Record<string, unknown> = {};
    for (const [key, ref] of Object.entries(entry)) {
      const child = typeof ref === "number" ? resolveDevalueNode(table, ref, depth + 1) : ref;
      if (child !== undefined) resolved[key] = child;
    }
    return resolved;
  }
  return entry;
}

function decodeDevalueBytes(bytes: Uint8Array): unknown {
  if (!hasAsciiPrefix(bytes, "devl") || bytes.byteLength < 5) return undefined;
  try {
    const parsed: unknown = JSON.parse(text.decode(bytes.subarray(4)));
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
    return resolveDevalueNode(parsed, 0);
  } catch {
    return undefined;
  }
}

async function decryptEncrBytes(
  world: Pick<WorldPort, "getEncryptionKeyForRun" | "runs">,
  input: Omit<DecodeWorldHookPayloadInput, "raw">,
  bytes: Uint8Array,
): Promise<Uint8Array | undefined> {
  if (bytes.byteLength <= ENCR_PREFIX_BYTES + AES_GCM_NONCE_BYTES + AES_GCM_TAG_BITS / 8) {
    return undefined;
  }
  if (world.getEncryptionKeyForRun !== undefined) {
    const deploymentId =
      input.deploymentId ??
      (await world.runs.get(input.runId, { resolveData: "none" }).catch(() => undefined))
        ?.deploymentId;
    const rawKey = await world.getEncryptionKeyForRun(
      input.runId,
      deploymentId === undefined ? undefined : { deploymentId },
    );
    if (rawKey !== undefined) {
      if (rawKey.byteLength !== 32) return undefined;
      try {
        const aesKey = await crypto.subtle.importKey(
          "raw",
          new Uint8Array(rawKey),
          "AES-GCM",
          false,
          ["decrypt"],
        );
        const plain = await crypto.subtle.decrypt(
          {
            iv: new Uint8Array(
              bytes.subarray(ENCR_PREFIX_BYTES, ENCR_PREFIX_BYTES + AES_GCM_NONCE_BYTES),
            ),
            name: "AES-GCM",
            tagLength: AES_GCM_TAG_BITS,
          },
          aesKey,
          new Uint8Array(bytes.subarray(ENCR_PREFIX_BYTES + AES_GCM_NONCE_BYTES)),
        );
        return new Uint8Array(plain);
      } catch {
        return undefined;
      }
    }
  }
  if (input.fallbackDecrypt === undefined) return undefined;
  try {
    return await input.fallbackDecrypt(bytes);
  } catch {
    return undefined;
  }
}

export async function decodeWorldHookPayload(
  world: Pick<WorldPort, "getEncryptionKeyForRun" | "runs">,
  input: DecodeWorldHookPayloadInput,
): Promise<unknown> {
  const raw = await Promise.resolve(input.raw);
  if (raw === undefined || raw === null) return undefined;
  if (raw instanceof Uint8Array) {
    const bytes = hasAsciiPrefix(raw, "encr") ? await decryptEncrBytes(world, input, raw) : raw;
    if (bytes === undefined) return undefined;
    const devl = decodeDevalueBytes(bytes);
    if (devl !== undefined) return devl;
    try {
      return JSON.parse(text.decode(bytes));
    } catch {
      return undefined;
    }
  }
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  return raw;
}

function deliveryIdForPayload(
  metadata: readonly unknown[] | undefined,
  index: number,
): string | undefined {
  if (metadata === undefined) return undefined;
  for (const entry of metadata) {
    if (
      isObject(entry) &&
      entry.payloadIndex === index &&
      typeof entry.deliveryId === "string" &&
      entry.deliveryId.length > 0
    ) {
      return entry.deliveryId;
    }
  }
  const positional = metadata[index];
  if (
    isObject(positional) &&
    (positional.payloadIndex === undefined || positional.payloadIndex === index) &&
    typeof positional.deliveryId === "string" &&
    positional.deliveryId.length > 0
  ) {
    return positional.deliveryId;
  }
  return undefined;
}

function buildInboxInputEntry(
  body: DeliverPayload,
  envelope: InboxInputEnvelope,
  deliveryId: string,
  idempotencyKey?: string,
  idempotencyBatchIndex?: number,
): AddressedMailboxEntry {
  const answers: SubmittedAnswer[] | undefined =
    body.answers !== undefined && body.answers.length > 0
      ? body.answers.map((answer, answerIndex) => ({
          deliveryId,
          interactionId: answer.interactionId,
          ...(answer.optionId !== undefined && { optionId: answer.optionId }),
          responder: envelope.auth ?? body.auth ?? null,
          responseId: `r_${deliveryId}_${answerIndex}`,
          ...(answer.text !== undefined && { text: answer.text }),
        }))
      : undefined;
  const effectiveAuth = envelope.auth !== undefined ? envelope.auth : body.auth;
  const parts = body.message !== undefined ? userPartsOf(body.message) : [];
  const stepInput: HarnessStepInput = {
    ...(answers !== undefined && { answers }),
    ...(effectiveAuth !== undefined && { auth: effectiveAuth }),
    ...(body.context !== undefined && body.context.length > 0 && { context: body.context }),
    deliveries: [{ deliveryId, parts, ...(envelope.reply === true && { reply: true }) }],
    ...(body.history !== undefined && body.history.length > 0 && { history: body.history }),
    ...(body.message !== undefined && { message: body.message }),
    ...(isObject(body.metadata) && { metadata: body.metadata as JsonObject }),
    ...(body.outputSchema !== undefined && { outputSchema: body.outputSchema }),
    ...(envelope.preserveAuthAttributes !== undefined && {
      preserveAuthAttributes: envelope.preserveAuthAttributes,
    }),
    ...(envelope.principalPolicy !== undefined && { principalPolicy: envelope.principalPolicy }),
    ...(envelope.steeredBy !== undefined &&
      envelope.steeredBy.length > 0 && { steeredBy: envelope.steeredBy }),
    ...(envelope.turnPolicy !== undefined && { turnPolicy: envelope.turnPolicy }),
  };
  const pending = toPendingDelivery(stepInput);
  return {
    entry: {
      input: {
        ...pending,
        ...(idempotencyBatchIndex !== undefined && { idempotencyBatchIndex }),
        ...(idempotencyKey !== undefined && { idempotencyKey }),
      },
      kind: "input",
    },
    resumeId: deliveryId,
  };
}

export function translateInboxPayloadsToMailbox(
  payloads: readonly unknown[],
  nextFallbackId: () => string,
): readonly AddressedMailboxEntry[] {
  const entries: AddressedMailboxEntry[] = [];
  for (const raw of payloads) {
    if (!isObject(raw) || typeof raw.kind !== "string") continue;
    if (raw.kind === "cancel") {
      const id = nextFallbackId();
      entries.push({
        entry: {
          kind: "cancel",
          ...(typeof raw.turnId === "string" && { turnId: raw.turnId }),
        },
        resumeId: id,
      });
    } else if (raw.kind === "clear") {
      const controlId = nextFallbackId();
      entries.push({
        entry: { control: "clear", controlId, kind: "control" },
        resumeId: controlId,
      });
    } else if (raw.kind === "compact") {
      const controlId = nextFallbackId();
      entries.push({
        entry: { control: "compact", controlId, kind: "control" },
        resumeId: controlId,
      });
    } else if (raw.kind === "reset") {
      const controlId = nextFallbackId();
      entries.push({
        entry: {
          control: {
            kind: "end",
            ...(typeof raw.reason === "string" && { reason: raw.reason }),
          },
          controlId,
          kind: "control",
        },
        resumeId: controlId,
      });
    } else if (raw.kind === "send" && isObject(raw.payload)) {
      const envelope = raw as InboxInputEnvelope;
      const deliveryMeta = isObject(raw.delivery) ? raw.delivery : undefined;
      const deliveryId =
        typeof deliveryMeta?.deliveryId === "string" && deliveryMeta.deliveryId.length > 0
          ? deliveryMeta.deliveryId
          : nextFallbackId();
      const idempotencyKey =
        typeof envelope.idempotencyKey === "string" && envelope.idempotencyKey.length > 0
          ? envelope.idempotencyKey
          : undefined;
      entries.push(
        buildInboxInputEntry(raw.payload as DeliverPayload, envelope, deliveryId, idempotencyKey),
      );
    } else if (raw.kind === "deliver" && Array.isArray(raw.payloads)) {
      const envelope = raw as InboxInputEnvelope;
      const metadata = Array.isArray(raw.deliveryMetadata) ? raw.deliveryMetadata : undefined;
      const idempotencyKey =
        typeof envelope.idempotencyKey === "string" && envelope.idempotencyKey.length > 0
          ? envelope.idempotencyKey
          : undefined;
      const isBatch = idempotencyKey !== undefined && raw.payloads.length > 1;
      for (let i = 0; i < raw.payloads.length; i += 1) {
        const body = raw.payloads[i];
        if (!isObject(body)) continue;
        const deliveryId = deliveryIdForPayload(metadata, i) ?? nextFallbackId();
        entries.push(
          buildInboxInputEntry(
            body as DeliverPayload,
            envelope,
            deliveryId,
            idempotencyKey,
            isBatch ? i : undefined,
          ),
        );
      }
    }
  }
  return entries;
}

function extractLegacySessionIdFromEvent(
  token: unknown,
  attemptKey: unknown,
  fallbackSessionId: string,
): string {
  if (typeof token === "string") {
    const logical = logicalSessionInboxToken(token);
    if (
      logical !== undefined &&
      logical.startsWith(TOKEN_PREFIX) &&
      logical.endsWith(":inbox") &&
      logical.length > TOKEN_PREFIX.length + ":inbox".length
    ) {
      return logical.slice(TOKEN_PREFIX.length, -":inbox".length);
    }
  }
  if (typeof attemptKey === "string") {
    const colon = attemptKey.lastIndexOf(":");
    if (colon > 0) return attemptKey.slice(0, colon);
  }
  return fallbackSessionId;
}

export function createLegacyV30ExternalHookDecoder(
  world: Pick<WorldPort, "getEncryptionKeyForRun" | "runs">,
): ExternalHookPayloadDecoder {
  return async (input: ExternalHookDecodeInput): Promise<ExternalHookDecodeResult | undefined> => {
    const decoded = await decodeWorldHookPayload(world, {
      fallbackDecrypt: input.fallbackDecrypt,
      raw: input.event.eventData?.payload,
      runId: input.runId,
    });
    if (!isObject(decoded)) return undefined;
    if (
      decoded.kind === "handover" &&
      typeof decoded.index === "number" &&
      Number.isSafeInteger(decoded.index) &&
      decoded.index >= 0 &&
      Array.isArray(decoded.payloads)
    ) {
      const sourceSessionId = extractLegacySessionIdFromEvent(
        input.event.eventData?.token,
        decoded.attemptKey,
        input.sessionId,
      );
      const partIndex = decoded.index;
      let entryIndex = 0;
      const entries = translateInboxPayloadsToMailbox(decoded.payloads, () => {
        const id = `handover:${sourceSessionId}:part:${partIndex}:${entryIndex}`;
        entryIndex += 1;
        return id;
      }).map((item) => item.entry);
      const disposeHookId =
        decoded.final === true && typeof input.event.correlationId === "string"
          ? input.event.correlationId
          : undefined;
      return {
        ...(disposeHookId !== undefined && { disposeHookId }),
        entries,
      };
    }
    if (
      typeof input.event.eventData?.token === "string" &&
      isSessionInboxHookToken(input.event.eventData.token)
    ) {
      const sourceSessionId = extractLegacySessionIdFromEvent(
        input.event.eventData.token,
        undefined,
        input.sessionId,
      );
      let entryIndex = 0;
      const entries = translateInboxPayloadsToMailbox([decoded], () => {
        const id = `handover:${sourceSessionId}:slot:${input.slot}:${entryIndex}`;
        entryIndex += 1;
        return id;
      }).map((item) => item.entry);
      return entries.length > 0 ? { entries } : undefined;
    }
    return undefined;
  };
}
