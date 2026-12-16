import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import { eventsOfLine, linesOf } from "#protocol/session-lines.js";
import type { Delivery } from "#shared/delivery.js";
import type { MessageContent } from "#shared/message-content.js";
import type { SessionHandle, SessionStreamOptions } from "#shared/session.js";

const BASE_TIME = Date.UTC(2026, 0, 1);
const STUB_USAGE = {
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  inputTokens: 1200,
  outputTokens: 150,
};

export type StubSessionTurn = (request: {
  readonly deliveryId: string;
  readonly message: MessageContent;
  readonly turnId: string;
}) => readonly SessionEvent[];

export interface StubSessionHandle extends SessionHandle {
  close(): void;
  emit(events: readonly SessionEvent[]): void;
}

export function createStubSessionHandle(
  options: {
    readonly id?: string;
    readonly onClear?: () => void;
    readonly onEnd?: () => void;
    readonly onSend?: (request: {
      readonly deliveryId: string;
      readonly message: MessageContent;
      readonly turnId: string;
    }) => void;
    readonly respond?: StubSessionTurn;
  } = {},
): StubSessionHandle {
  const id = options.id ?? "session_1";
  const respond = options.respond ?? replyEvents("Done.");
  const log: StoredLine[] = [
    { at: new Date(BASE_TIME).toISOString(), facts: [{ type: "session.started", data: {} }] },
  ];
  const waiters = new Set<() => void>();
  let deliveryCount = 0;
  let eventCount = 0;
  let closed = false;

  const notify = () => {
    for (const wake of waiters) wake();
    waiters.clear();
  };
  const emit = (events: readonly SessionEvent[]) => {
    log.push(...linesOf(events, new Date(BASE_TIME + ++eventCount).toISOString()));
    notify();
  };
  const delivery = (deliveryId: string, sessionEnded = false): Delivery => ({
    deliveryId,
    sessionId: id,
    stream: async function* () {},
    result: async () => ({
      data: undefined,
      deliveryId,
      interactions: [],
      outcome: "handled",
      reply: undefined,
      sessionEnded,
      sessionId: id,
      status: "completed",
    }),
  });
  const control = (name: string, ended = false): Delivery => {
    const deliveryId = `control_${++deliveryCount}`;
    emit([
      { type: "delivery.admitted", data: { deliveryId, source: { control: name } } },
      { type: "delivery.settled", data: { deliveryId, outcome: "applied" } },
      ...(ended ? ([{ type: "session.ended", data: { outcome: "completed" } }] as const) : []),
    ]);
    return delivery(deliveryId, ended);
  };

  return {
    id,
    emit,
    close() {
      closed = true;
      notify();
    },
    async send(message) {
      const deliveryId = `delivery_${++deliveryCount}`;
      const request = { deliveryId, message, turnId: `turn_${deliveryCount}` };
      options.onSend?.(request);
      queueMicrotask(() => emit(respond(request)));
      return delivery(deliveryId);
    },
    respond: async () => control("respond"),
    cancel: async () => control("cancel"),
    clear: async () => {
      options.onClear?.();
      return control("clear");
    },
    compact: async () => control("compact"),
    end: async () => {
      options.onEnd?.();
      return control("reset", true);
    },
    async *stream({
      follow = true,
      signal,
      startIndex = 0,
    }: SessionStreamOptions = {}): AsyncIterable<SessionStreamEvent> {
      let cursor = startIndex < 0 ? Math.max(0, log.length + startIndex) : startIndex;
      while (!signal?.aborted) {
        while (cursor < log.length) {
          yield* eventsOfLine(log[cursor]!, cursor, new Date(BASE_TIME + cursor).toISOString());
          cursor++;
        }
        if (!follow || closed) return;
        await new Promise<void>((resolve) => {
          const done = () => {
            waiters.delete(done);
            signal?.removeEventListener("abort", done);
            resolve();
          };
          waiters.add(done);
          signal?.addEventListener("abort", done, { once: true });
        });
      }
    },
  };
}

export function replyEvents(text: string): StubSessionTurn {
  return ({ deliveryId, message, turnId }) => {
    const runId = `${turnId}.run`;
    const partId = `${runId}.reply`;
    const scope = { turnId, runId };
    return [
      { type: "delivery.admitted", data: { deliveryId } },
      { type: "turn.started", data: { turnId, cause: { deliveryId }, follows: null }, scope },
      {
        type: "delivery.consumed",
        data: {
          deliveryId,
          turnId,
          parts: typeof message === "string" ? [{ kind: "text", text: message }] : [],
        },
      },
      { type: "model.requested", data: { runId, owner: { turnId } }, scope },
      { type: "model.started", data: { attempt: 0, runId, modelId: "fake" }, scope },
      {
        type: "content.completed",
        data: { runId, partId, kind: "text", phase: "reply", value: text },
        scope,
      },
      { type: "model.settled", data: { runId, outcome: "completed", finishReason: "stop" }, scope },
      {
        type: "usage.recorded",
        data: { owner: { runId }, kind: "model", usage: STUB_USAGE },
        scope,
      },
      { type: "turn.settled", data: { turnId, outcome: "completed", reply: [partId] }, scope },
      { type: "delivery.settled", data: { deliveryId, turnId, outcome: "handled" } },
    ];
  };
}
