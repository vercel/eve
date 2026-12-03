import { eventsOf } from "#harness/publication.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { Progress, ProgressOf } from "#protocol/session-events/facts.js";
import { isProgressType } from "#protocol/session-events/catalog.js";
import type { HarnessEmitFn, SessionPublication } from "#harness/types.js";

type AppendStreamEvent = ProgressOf<"content.delta"> | ProgressOf<"call.input">;

const MAX_PENDING_EVENTS = 64;
const MAX_PENDING_DELTA_CHARACTERS = 64 * 1024;
const APPEND_WRITE_INTERVAL_MS = 100;

interface PendingEmission {
  deltaCharacters: number;
  deltaParts?: string[];
  event: SessionEvent;
  publication?: SessionPublication;
  messages?: readonly import("ai").ModelMessage[];
  sourceEvents: number;
}

interface OrderedStreamEmitter {
  closeAndDrain(): Promise<void>;
  emit: HarnessEmitFn;
  readonly failureSignal: AbortSignal;
}

export function createOrderedStreamEmitter(
  emitFn: HarnessEmitFn,
  options: { readonly maxPendingEvents?: number } = {},
): OrderedStreamEmitter {
  const maxPendingEvents = options.maxPendingEvents ?? MAX_PENDING_EVENTS;
  if (!Number.isInteger(maxPendingEvents) || maxPendingEvents < 1) {
    throw new RangeError("maxPendingEvents must be a positive integer.");
  }

  const pending: PendingEmission[] = [];
  const capacityWaiters = new Set<() => void>();
  const idleWaiters = new Set<() => void>();
  let closeRequested = false;
  let pendingDeltaCharacters = 0;
  let pendingSourceEvents = 0;
  let failure: unknown;
  let failed = false;
  let pumping = false;
  const lastAppendWriteAt = new Map<string, number>();
  let wakePump: (() => void) | undefined;
  const failureController = new AbortController();

  const wake = (): void => {
    wakePump?.();
  };

  const waitForAppendWindow = async (ms: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve) => {
      wakePump = resolve;
      timer = setTimeout(resolve, ms);
    });
    clearTimeout(timer);
    wakePump = undefined;
  };

  const appendWriteDelay = (): number => {
    const head = pending[0];
    if (
      pending.length !== 1 ||
      head === undefined ||
      head.publication !== undefined ||
      closeRequested ||
      !hasCapacity()
    ) {
      return 0;
    }
    const key = appendKey(head.event);
    const lastWriteAt = key === undefined ? undefined : lastAppendWriteAt.get(key);
    return lastWriteAt === undefined ? 0 : lastWriteAt + APPEND_WRITE_INTERVAL_MS - Date.now();
  };

  const throwIfFailed = (): void => {
    if (failed) throw failure;
  };

  const settleIdleWaiters = (): void => {
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  };

  const hasCapacity = (): boolean =>
    pendingSourceEvents < maxPendingEvents && pendingDeltaCharacters < MAX_PENDING_DELTA_CHARACTERS;

  const settleCapacityWaiters = (): void => {
    if (!hasCapacity()) return;
    for (const resolve of capacityWaiters) resolve();
    capacityWaiters.clear();
  };

  const pump = async (): Promise<void> => {
    if (pumping || failed) return;
    pumping = true;

    while (pending.length > 0) {
      const delay = appendWriteDelay();
      if (delay > 0) {
        await waitForAppendWindow(delay);
        continue;
      }
      const next = pending.shift();
      if (next === undefined) break;
      pendingDeltaCharacters -= next.deltaCharacters;
      pendingSourceEvents -= next.sourceEvents;
      settleCapacityWaiters();
      const nextStreamKey = next.publication === undefined ? appendKey(next.event) : undefined;
      if (nextStreamKey !== undefined) lastAppendWriteAt.set(nextStreamKey, Date.now());

      try {
        await emitFn(next.publication ?? (materializeEvent(next) as Progress), next.messages);
      } catch (error) {
        if (!failed) {
          failure = error;
          failed = true;
          failureController.abort(error);
        }
        pending.length = 0;
        pendingDeltaCharacters = 0;
        pendingSourceEvents = 0;
        settleCapacityWaiters();
        break;
      }
    }

    pumping = false;
    settleIdleWaiters();
  };

  const waitForIdle = async (): Promise<void> => {
    if (!pumping && pending.length === 0) {
      throwIfFailed();
      return;
    }

    await new Promise<void>((resolve) => {
      idleWaiters.add(resolve);
    });
    throwIfFailed();
  };

  const waitForCapacity = async (): Promise<void> => {
    if (hasCapacity()) return;
    await new Promise<void>((resolve) => {
      capacityWaiters.add(resolve);
    });
    throwIfFailed();
  };

  return {
    async closeAndDrain() {
      closeRequested = true;
      wake();
      void pump();
      await waitForIdle();
    },
    async emit(publication, messages) {
      throwIfFailed();
      if (closeRequested) {
        throw new TypeError("Cannot emit after the ordered stream emitter has closed.");
      }
      const events = eventsOf(publication);
      const event = events[0];
      if (event === undefined) return;
      if (events.length > 1) {
        pending.push({
          publication,
          deltaCharacters: 0,
          event,
          messages,
          sourceEvents: events.length,
        });
        pendingSourceEvents += events.length;
        wake();
        void pump();
        if (pendingSourceEvents >= maxPendingEvents) await waitForCapacity();
        throwIfFailed();
        return;
      }

      const lastIndex = pending.length - 1;
      const last = pending[lastIndex];
      const delta = appendDelta(event);
      if (
        last === undefined ||
        last.publication !== undefined ||
        !mergeAdjacentEmissions(last, event, messages)
      ) {
        pending.push({
          deltaCharacters: delta?.length ?? 0,
          event,
          messages,
          ...(!isProgressType(event.type) && { publication }),
          sourceEvents: 1,
        });
      } else {
        last.deltaCharacters += delta?.length ?? 0;
        last.sourceEvents += 1;
      }
      pendingDeltaCharacters += delta?.length ?? 0;
      pendingSourceEvents += 1;

      wake();
      void pump();

      if (
        pendingSourceEvents >= maxPendingEvents ||
        pendingDeltaCharacters >= MAX_PENDING_DELTA_CHARACTERS
      ) {
        await waitForCapacity();
      }
      throwIfFailed();
    },
    failureSignal: failureController.signal,
  };
}

function mergeAdjacentEmissions(
  left: PendingEmission,
  right: SessionEvent,
  messages: readonly import("ai").ModelMessage[] | undefined,
): boolean {
  const leftAppendKey = appendKey(left.event);
  const rightAppendKey = appendKey(right);
  if (leftAppendKey !== undefined || rightAppendKey !== undefined) {
    if (
      leftAppendKey === undefined ||
      leftAppendKey !== rightAppendKey ||
      !isAppendEvent(left.event) ||
      !isAppendEvent(right)
    ) {
      return false;
    }
    left.deltaParts ??= [appendDelta(left.event)];
    left.deltaParts.push(appendDelta(right));
    left.messages = messages;
    return true;
  }

  if (left.event.type === "call.progress" && right.type === "call.progress") {
    if (left.event.data.callId !== right.data.callId) return false;
    left.event = right;
    left.messages = messages;
    return true;
  }

  return false;
}

function appendKey(event: SessionEvent): string | undefined {
  switch (event.type) {
    case "content.delta":
      return `${event.type}:${event.data.partId}`;
    case "call.input":
      return `${event.type}:${event.data.callId}`;
    default:
      return undefined;
  }
}

function isAppendEvent(event: SessionEvent): event is AppendStreamEvent {
  return appendKey(event) !== undefined;
}

function appendDelta(event: AppendStreamEvent): string;
function appendDelta(event: SessionEvent): string | undefined;
function appendDelta(event: SessionEvent): string | undefined {
  switch (event.type) {
    case "content.delta":
    case "call.input":
      return event.data.delta;
    default:
      return undefined;
  }
}

function materializeEvent(emission: PendingEmission): SessionEvent {
  if (emission.deltaParts === undefined) return emission.event;
  const { event } = emission;
  if (event.type === "content.delta" || event.type === "call.input") {
    return {
      ...event,
      data: { ...event.data, delta: emission.deltaParts.join("") },
    } as SessionEvent;
  }
  return event;
}
