import { importKey, type CryptoKey } from "@workflow/core/encryption";
import { dehydrateStepReturnValue, hydrateStepReturnValue } from "@workflow/core/serialization";
import type { World } from "@workflow/world";

import { createLogger } from "#context/logging.js";
import { sessionAgent } from "#definitions/agent.js";
import { readDurableSession } from "#execution/durable-session-read.js";
import type { LocalCancelSignal } from "#execution/session-inbox/inbox.js";
import type { SessionCheckpoint } from "#execution/session/checkpoint.js";
import { handoffLeaseToken, MAX_HANDOFF_OFFER_BYTES } from "#execution/session/entry-input.js";
import {
  deserializeContext,
  IncompatibleStateLayoutError,
} from "#execution/session/serialize-context.js";
import { isSessionStateIdleForHandoff } from "#hosts/workflow/session/handoff-state.js";
import { isObject } from "#shared/guards.js";

export { handoffLeaseToken, MAX_HANDOFF_OFFER_BYTES };

const log = createLogger("execution.handoff-offer");

export type PreparedCheckpoint = Omit<SessionCheckpoint, "history">;

export type PreparedCheckpointCheck =
  | { readonly durable: ReturnType<typeof readDurableSession>; readonly kind: "valid" }
  | { readonly detail: string; readonly kind: "incompatible" }
  | { readonly detail: string; readonly kind: "invalid" };

export async function validatePreparedCheckpoint(
  checkpoint: PreparedCheckpoint,
): Promise<PreparedCheckpointCheck> {
  const timeout = checkpoint.sessionTimeoutMs;
  if (
    timeout !== false &&
    (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 0)
  ) {
    return { detail: "Session checkpoint contains an invalid timeout duration.", kind: "invalid" };
  }
  let context: Awaited<ReturnType<typeof deserializeContext>>;
  try {
    context = await deserializeContext(checkpoint.serializedContext);
  } catch (error) {
    if (error instanceof IncompatibleStateLayoutError) {
      return { detail: error.message, kind: "incompatible" };
    }
    throw error;
  }
  sessionAgent(context);
  const durable = readDurableSession(checkpoint.sessionState);
  if (!isSessionStateIdleForHandoff(checkpoint)) {
    return {
      detail: "Session checkpoint contains pending work and cannot be handed off.",
      kind: "invalid",
    };
  }
  return { durable, kind: "valid" };
}

export interface HandoffOffer {
  readonly version: 1;
  readonly activationToken: string;
  readonly attemptKey: string;
  readonly checkpoint: SessionCheckpoint;
  readonly hookTokens: readonly string[];
  readonly sessionId: string;
  readonly sessionWritable: WritableStream<Uint8Array>;
  readonly sourceRunId: string;
}

export type WriteHandoffOfferOutcome = "published" | "skipped" | "uncertain";

export type OfferWorld = Pick<World, "getEncryptionKeyForRun"> & {
  readonly streams: Pick<World["streams"], "get" | "write">;
};

export const OFFER_TIMEOUT = Symbol("offer-timeout");

export function handoffOfferStreamName(ownerRunId: string): string {
  return `${ownerRunId.replace("wrun_", "strm_")}_eve_offer`;
}

export async function writeHandoffOffer(
  world: OfferWorld,
  offer: HandoffOffer,
): Promise<WriteHandoffOfferOutcome> {
  let framed: Uint8Array;
  try {
    const keyResult = await resolveOfferCryptoKey(world, offer.sourceRunId, undefined);
    if (!keyResult.ok) return "skipped";
    const ops: Promise<unknown>[] = [];
    const dehydrated = await dehydrateStepReturnValue(
      offer,
      offer.sourceRunId,
      keyResult.key,
      ops,
      globalThis,
      false,
      true,
      true,
    );
    if (ops.length > 0) await Promise.all(ops);
    if (!(dehydrated instanceof Uint8Array) || dehydrated.byteLength === 0) {
      return "skipped";
    }
    if (dehydrated.byteLength > MAX_HANDOFF_OFFER_BYTES) {
      log.debug("skipped publishing handoff offer exceeding size cap", {
        bytes: dehydrated.byteLength,
        maxBytes: MAX_HANDOFF_OFFER_BYTES,
        sessionId: offer.sessionId,
        sourceRunId: offer.sourceRunId,
      });
      return "skipped";
    }
    framed = frameOfferPayload(dehydrated);
  } catch (error) {
    log.warn("failed to encode handoff offer", {
      error: error instanceof Error ? error.message : String(error),
      sessionId: offer.sessionId,
      sourceRunId: offer.sourceRunId,
    });
    return "skipped";
  }

  try {
    await world.streams.write(offer.sourceRunId, handoffOfferStreamName(offer.sourceRunId), framed);
    return "published";
  } catch (error) {
    log.warn("failed to write handoff offer stream", {
      error: error instanceof Error ? error.message : String(error),
      sessionId: offer.sessionId,
      sourceRunId: offer.sourceRunId,
    });
    return "uncertain";
  }
}

export async function readLatestHandoffOffer(
  world: OfferWorld,
  input: {
    readonly deploymentId: string;
    readonly runId: string;
    readonly signal?: LocalCancelSignal;
    readonly timeoutMs: number;
  },
): Promise<HandoffOffer | undefined> {
  const { deploymentId, runId, signal, timeoutMs } = input;
  if (signal?.cancelled === true || timeoutMs <= 0) return undefined;
  const deadline = Date.now() + timeoutMs;
  const chunkPromise = readLatestFramedOfferChunk(world, runId, deadline, signal);
  const keyPromise = resolveOfferCryptoKey(world, runId, deploymentId, deadline, signal);
  const payload = await chunkPromise;
  if (payload === undefined) {
    void keyPromise.catch(() => {});
    return undefined;
  }
  const keyResult = await keyPromise;
  if (!keyResult.ok) return undefined;
  try {
    const hydrated: unknown = await hydrateStepReturnValue(
      payload,
      runId,
      keyResult.key,
      globalThis,
    );
    return isValidHandoffOffer(hydrated, runId) ? hydrated : undefined;
  } catch (error) {
    log.debug("failed to hydrate handoff offer", {
      error: error instanceof Error ? error.message : String(error),
      runId,
    });
    return undefined;
  }
}

function frameOfferPayload(payload: Uint8Array): Uint8Array {
  const framed = new Uint8Array(4 + payload.byteLength);
  new DataView(framed.buffer, framed.byteOffset, 4).setUint32(0, payload.byteLength, false);
  framed.set(payload, 4);
  return framed;
}

function concatBytes(chunks: readonly Uint8Array[], targetLength: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]!.byteLength >= targetLength) {
    return chunks[0]!.subarray(0, targetLength);
  }
  const out = new Uint8Array(targetLength);
  let offset = 0;
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, targetLength - offset);
    out.set(chunk.subarray(0, take), offset);
    offset += take;
    if (offset >= targetLength) break;
  }
  return out;
}

async function resolveOfferCryptoKey(
  world: OfferWorld,
  runId: string,
  deploymentId: string | undefined,
  deadline?: number,
  signal?: LocalCancelSignal,
): Promise<{ readonly ok: true; readonly key: CryptoKey | undefined } | { readonly ok: false }> {
  if (world.getEncryptionKeyForRun === undefined) return { key: undefined, ok: true };
  try {
    const keyRequest = world.getEncryptionKeyForRun(
      runId,
      deploymentId === undefined ? undefined : { deploymentId },
    );
    const raw =
      deadline === undefined ? await keyRequest : await raceDeadline(keyRequest, deadline, signal);
    if (raw === OFFER_TIMEOUT) return { ok: false };
    if (raw === undefined) return { key: undefined, ok: true };
    const imported =
      deadline === undefined
        ? await importKey(raw)
        : await raceDeadline(importKey(raw), deadline, signal);
    if (imported === OFFER_TIMEOUT) return { ok: false };
    return { key: imported, ok: true };
  } catch {
    return { ok: false };
  }
}

async function readLatestFramedOfferChunk(
  world: OfferWorld,
  runId: string,
  deadline: number,
  signal?: LocalCancelSignal,
): Promise<Uint8Array | undefined> {
  let stream: ReadableStream<Uint8Array>;
  try {
    const streamPromise = world.streams.get(runId, handoffOfferStreamName(runId), -1);
    const opened = await raceDeadline(streamPromise, deadline, signal);
    if (opened === OFFER_TIMEOUT) {
      void streamPromise.then(
        (late) => late.cancel().catch(() => {}),
        () => {},
      );
      return undefined;
    }
    stream = opened;
  } catch {
    return undefined;
  }

  const reader = stream.getReader();
  const unsubscribe = signal?.onCancel(() => {
    void reader.cancel().catch(() => {});
  });
  try {
    const chunks: Uint8Array[] = [];
    let totalLength = 0;
    let frameLength: number | undefined;
    while (true) {
      const next = await raceDeadline(reader.read(), deadline, signal);
      if (next === OFFER_TIMEOUT || next.done) return undefined;
      const chunk = next.value;
      if (!(chunk instanceof Uint8Array) || chunk.byteLength === 0) continue;
      chunks.push(chunk);
      totalLength += chunk.byteLength;
      if (frameLength === undefined && totalLength >= 4) {
        const header = concatBytes(chunks, 4);
        frameLength = new DataView(header.buffer, header.byteOffset, 4).getUint32(0, false);
        if (frameLength === 0 || frameLength > MAX_HANDOFF_OFFER_BYTES) return undefined;
      }
      if (frameLength !== undefined && totalLength >= 4 + frameLength) {
        const full = concatBytes(chunks, 4 + frameLength);
        return full.subarray(4, 4 + frameLength);
      }
    }
  } catch {
    return undefined;
  } finally {
    unsubscribe?.();
    void reader.cancel().catch(() => {});
  }
}

export async function raceDeadline<T>(
  promise: Promise<T>,
  deadline: number,
  signal?: LocalCancelSignal,
): Promise<T | typeof OFFER_TIMEOUT> {
  if (signal?.cancelled === true) return OFFER_TIMEOUT;
  const remaining = deadline - Date.now();
  if (remaining <= 0) return OFFER_TIMEOUT;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof OFFER_TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(OFFER_TIMEOUT), remaining);
        unsubscribe = signal?.onCancel(() => resolve(OFFER_TIMEOUT));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    unsubscribe?.();
  }
}

function isValidHandoffOffer(value: unknown, expectedRunId: string): value is HandoffOffer {
  if (!isObject(value)) return false;
  if (value.version !== 1) return false;
  if (value.sourceRunId !== expectedRunId) return false;
  if (typeof value.activationToken !== "string" || value.activationToken.length === 0) return false;
  if (typeof value.attemptKey !== "string" || value.attemptKey.length === 0) return false;
  if (typeof value.sessionId !== "string" || value.sessionId.length === 0) return false;
  if (!Array.isArray(value.hookTokens) || value.hookTokens.length === 0) return false;
  if (!value.hookTokens.every((token) => typeof token === "string" && token.length > 0)) {
    return false;
  }
  if (!isObject(value.checkpoint)) return false;
  if (!(value.sessionWritable instanceof WritableStream)) return false;
  return true;
}
