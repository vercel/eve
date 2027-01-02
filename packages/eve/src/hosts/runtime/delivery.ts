import { snapshotOf } from "#protocol/session-projection/session-view.js";
import { StreamDelivery } from "#client/delivery.js";
import { deliveryEvents } from "#client/delivery-events.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { UserPart } from "#protocol/session-events/envelope.js";
import { emptySessionView, foldReceivedEvent } from "#protocol/session-projection/fold.js";
import { openInteractions } from "#protocol/session-projection/selectors.js";
import { interaction } from "#protocol/session-projection/ui-selectors.js";
import type { Delivery, DeliveryReadOptions, DeliveryResult } from "#shared/delivery.js";
import type { MessageContent } from "#shared/message-content.js";
import type { SessionStreamOptions } from "#shared/session.js";
import type { RuntimeSessionSnapshot } from "./types.js";

export function userPartsOf(message: MessageContent): UserPart[] {
  if (typeof message === "string") return [{ kind: "text", text: message }];
  const parts: UserPart[] = [];
  for (const part of message) {
    if (part.type === "text") {
      parts.push({ kind: "text", text: part.text });
    } else {
      parts.push({
        kind: "file",
        mediaType: part.mediaType,
        ...(part.filename !== undefined && { filename: part.filename }),
      });
    }
  }
  return parts;
}

export function createIgnoredDelivery(sessionId: string, deliveryId: string): Delivery {
  return {
    deliveryId,
    sessionId,
    result: async () => ({
      data: undefined,
      deliveryId,
      interactions: [],
      outcome: "ignored",
      reply: undefined,
      sessionEnded: false,
      sessionId,
      status: "completed",
    }),
    stream: () => ({ async *[Symbol.asyncIterator]() {} }),
  };
}

export function createTrackedDelivery(input: {
  readonly deliveryId: string;
  readonly sessionId: string;
  readonly drivePromise: Promise<unknown>;
  readonly openStream: (options?: SessionStreamOptions) => AsyncIterable<SessionStreamEvent>;
  readonly startIndex: number;
}): Delivery {
  const driveFailure = input.drivePromise.then(
    () => undefined,
    (error: unknown) => ({ error }),
  );

  return new StreamDelivery({
    createStream: (read?: DeliveryReadOptions) =>
      streamDeliveryWithErrors(
        (streamSignal) =>
          input.openStream({
            follow: true,
            signal: streamSignal,
            startIndex: input.startIndex,
          }),
        input.deliveryId,
        driveFailure,
        read?.signal,
      ),
    deliveryId: input.deliveryId,
    sessionId: input.sessionId,
  });
}

async function* streamDeliveryWithErrors(
  openSource: (signal: AbortSignal) => AsyncIterable<SessionStreamEvent>,
  deliveryId: string,
  driveFailure: Promise<{ readonly error: unknown } | undefined>,
  signal?: AbortSignal,
): AsyncGenerator<SessionStreamEvent> {
  const abort = new AbortController();
  const forwardAbort = () => abort.abort(signal?.reason);
  if (signal?.aborted) abort.abort(signal.reason);
  else signal?.addEventListener("abort", forwardAbort, { once: true });
  let failure: { readonly error: unknown } | undefined;
  void driveFailure.then((result) => {
    if (result !== undefined) {
      failure = result;
      abort.abort(result.error);
    }
  });
  try {
    yield* deliveryEvents(openSource(abort.signal), deliveryId, abort.signal);
    if (failure !== undefined) throw failure.error;
  } catch (error) {
    if (failure !== undefined) throw failure.error;
    throw error;
  } finally {
    signal?.removeEventListener("abort", forwardAbort);
  }
}

export function createControlDelivery(input: {
  readonly deliveryId: string;
  readonly sessionId: string;
  readonly run: Promise<{ readonly sessionEnded: boolean }>;
  readonly openStream: (options?: SessionStreamOptions) => AsyncIterable<SessionStreamEvent>;
  readonly startIndex: number;
}): Delivery {
  let cached: Promise<DeliveryResult> | undefined;
  return {
    deliveryId: input.deliveryId,
    result(options?: DeliveryReadOptions) {
      if (options?.signal?.aborted) {
        return Promise.reject(options.signal.reason ?? new DOMException("Aborted", "AbortError"));
      }
      if (cached === undefined) {
        cached = input.run.then(async ({ sessionEnded }) => {
          const snap = await buildSnapshot(input.sessionId, input.openStream, options?.signal);
          return {
            data: undefined,
            deliveryId: input.deliveryId,
            interactions: snap.pending,
            outcome: "applied" as const,
            reply: undefined,
            sessionEnded,
            sessionId: input.sessionId,
            status: "completed" as const,
          };
        });
      }
      return cached;
    },
    sessionId: input.sessionId,
    async *stream(options?: DeliveryReadOptions) {
      await input.run;
      for await (const event of input.openStream({
        follow: false,
        signal: options?.signal,
        startIndex: input.startIndex,
      })) {
        yield event;
      }
    },
  };
}

export async function buildSnapshot(
  sessionId: string,
  openStream: (options?: SessionStreamOptions) => AsyncIterable<SessionStreamEvent>,
  signal?: AbortSignal,
): Promise<RuntimeSessionSnapshot> {
  const events: SessionStreamEvent[] = [];
  const view = emptySessionView();
  let streamIndex = 0;
  for await (const event of openStream({ follow: false, signal, startIndex: 0 })) {
    events.push(event);
    foldReceivedEvent(view, event);
    const next = event.meta.next ?? event.meta.position.line + 1;
    if (next > streamIndex) streamIndex = next;
  }
  const pending = openInteractions(view).flatMap(
    (row) => interaction(view, row.interactionId) ?? [],
  );
  return {
    events,
    pending,
    session: { sessionId, streamIndex },
    view: snapshotOf(view),
  };
}
