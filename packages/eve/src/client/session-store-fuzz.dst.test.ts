import { afterEach, describe, expect, it, vi } from "vitest";

import { Client } from "#client/client.js";
import { Conversation } from "#client/conversation.js";
import { attachSessionStore, detachSessionStore, SessionStore } from "#client/session-store.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import {
  EVE_MESSAGE_STREAM_VERSION,
  EVE_STREAM_TAIL_INDEX_HEADER,
  EVE_STREAM_VERSION_HEADER,
} from "#protocol/session-http.js";
import { eventsOfLine, linesOf } from "#protocol/session-lines.js";
import { openInteractions } from "#protocol/session-projection/public-view.js";
import { snapshotOf } from "#protocol/session-projection/session-view.js";
import {
  createTranscriptBlockState,
  reduceTranscriptBlockEvents,
  type TranscriptSessionEvent,
} from "#protocol/session-projection/transcript-blocks.js";

interface Rng {
  next(): number;
  int(min: number, maxInclusive: number): number;
  bool(probability: number): boolean;
  pick<T>(items: readonly T[]): T;
}

function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    bool: (probability) => next() < probability,
    int: (min, maxInclusive) => min + Math.floor(next() * (maxInclusive - min + 1)),
    next,
    pick: (items) => items[Math.floor(next() * items.length)]!,
  };
}

interface LogEntry {
  readonly lineIndex: number;
  readonly raw: string;
  readonly events: readonly SessionStreamEvent[];
  readonly nextPosition: number;
}

class AdversarialSessionServer {
  readonly #rng: Rng;
  readonly #encoder = new TextEncoder();
  readonly #entries: LogEntry[] = [];
  readonly #activeSignals = new Set<AbortSignal>();
  readonly #openStreams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  #sessionCounter = 0;
  #deliveryCounter = 0;
  #turnCounter = 0;
  #runCounter = 0;
  #interactionCounter = 0;
  #activeTurnId: string | undefined;
  #activeRunId: string | undefined;
  #activeDeliveryId: string | undefined;
  #openInteractionId: string | undefined;
  #sessionId = "s_0";
  #nextLineIndex = 0;
  readonly #pendingDeliveries: {
    readonly deliveryId: string;
    readonly text: string;
    readonly kind: "message" | "answer" | "control";
    readonly interactionId?: string;
  }[] = [];

  constructor(rng: Rng) {
    this.#rng = rng;
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  get nextLineIndex(): number {
    return this.#nextLineIndex;
  }

  get authoritativeEvents(): readonly SessionStreamEvent[] {
    return this.#entries.flatMap((entry) => entry.events);
  }

  get openInteractionId(): string | undefined {
    return this.#openInteractionId;
  }

  get openStreamCount(): number {
    return this.#openStreams.size;
  }

  get activeUnabortedSignals(): number {
    let count = 0;
    for (const signal of this.#activeSignals) {
      if (!signal.aborted) count += 1;
    }
    return count;
  }

  resetSession(): void {
    this.dropAllStreams();
    this.#entries.length = 0;
    this.#pendingDeliveries.length = 0;
    this.#activeTurnId = undefined;
    this.#activeRunId = undefined;
    this.#activeDeliveryId = undefined;
    this.#openInteractionId = undefined;
    this.#nextLineIndex = 0;
    this.#sessionCounter += 1;
    this.#sessionId = `s_${this.#sessionCounter}`;
  }

  dropAllStreams(): void {
    const controllers = Array.from(this.#openStreams);
    this.#openStreams.clear();
    for (const controller of controllers) {
      try {
        controller.error(new TypeError("simulated network drop"));
      } catch {}
    }
  }

  closeAllStreams(): void {
    const controllers = Array.from(this.#openStreams);
    this.#openStreams.clear();
    for (const controller of controllers) {
      try {
        controller.close();
      } catch {}
    }
  }

  appendEvents(events: readonly SessionEvent[]): void {
    const storedLines = linesOf(events, "2026-10-10T00:00:00.000Z");
    for (const stored of storedLines) {
      const lineIndex = this.#nextLineIndex;
      this.#nextLineIndex += 1;
      const expanded = [...eventsOfLine(stored, lineIndex, "2026-10-10T00:00:00.000Z")];
      const entry: LogEntry = {
        lineIndex,
        raw: `${JSON.stringify(stored)}\n`,
        events: expanded,
        nextPosition: lineIndex + 1,
      };
      this.#entries.push(entry);
      this.#broadcast(entry.raw);
    }
  }

  appendPositionMarker(skip: number): void {
    const next = this.#nextLineIndex + skip;
    const entry: LogEntry = {
      lineIndex: this.#nextLineIndex,
      raw: `${JSON.stringify({ $eve: "position", next })}\n`,
      events: [],
      nextPosition: next,
    };
    this.#nextLineIndex = next;
    this.#entries.push(entry);
    this.#broadcast(entry.raw);
  }

  advanceServer(): void {
    const nextDelivery = this.#pendingDeliveries.shift();
    if (nextDelivery !== undefined) {
      if (nextDelivery.kind === "message") {
        const turnId = `t_${(this.#turnCounter += 1)}`;
        const runId = `r_${(this.#runCounter += 1)}`;
        if (this.#activeTurnId !== undefined) {
          this.#settleActiveTurn("completed");
        }
        this.#activeTurnId = turnId;
        this.#activeRunId = runId;
        this.#activeDeliveryId = nextDelivery.deliveryId;
        this.appendEvents([
          {
            type: "delivery.admitted",
            data: { deliveryId: nextDelivery.deliveryId },
          },
          {
            type: "delivery.consumed",
            data: {
              deliveryId: nextDelivery.deliveryId,
              parts: [{ kind: "text", text: nextDelivery.text }],
              turnId,
            },
          },
          {
            type: "turn.started",
            data: { cause: { deliveryId: nextDelivery.deliveryId }, follows: null, turnId },
            scope: { turnId },
          },
          {
            type: "model.requested",
            data: { owner: { turnId }, runId },
            scope: { runId, turnId },
          },
          {
            type: "content.delta",
            data: { delta: `reply:${nextDelivery.text}`, kind: "text", partId: `p_${runId}` },
            scope: { runId, turnId },
          },
          {
            type: "content.completed",
            data: {
              kind: "text",
              partId: `p_${runId}`,
              phase: "answer",
              runId,
              value: `reply:${nextDelivery.text}`,
            },
            scope: { runId, turnId },
          },
        ]);
        if (this.#rng.bool(0.35) && this.#openInteractionId === undefined) {
          const interactionId = `int_${(this.#interactionCounter += 1)}`;
          this.#openInteractionId = interactionId;
          this.appendEvents([
            {
              type: "interaction.opened",
              data: {
                interactionId,
                request: {
                  kind: "question",
                  prompt: "Proceed?",
                },
                subject: { turnId },
              },
              scope: { turnId },
            },
          ]);
        }
        return;
      }

      if (nextDelivery.kind === "answer" && nextDelivery.interactionId !== undefined) {
        const interactionId = nextDelivery.interactionId;
        this.appendEvents([
          {
            type: "delivery.admitted",
            data: { deliveryId: nextDelivery.deliveryId },
          },
          {
            type: "interaction.settled",
            data: { interactionId, outcome: "accepted" },
            ...(this.#activeTurnId !== undefined && { scope: { turnId: this.#activeTurnId } }),
          },
          {
            type: "delivery.settled",
            data: { deliveryId: nextDelivery.deliveryId, outcome: "applied" },
          },
        ]);
        if (this.#openInteractionId === interactionId) {
          this.#openInteractionId = undefined;
        }
        return;
      }

      this.appendEvents([
        {
          type: "delivery.admitted",
          data: { deliveryId: nextDelivery.deliveryId },
        },
        {
          type: "delivery.settled",
          data: { deliveryId: nextDelivery.deliveryId, outcome: "applied" },
        },
      ]);
      if (this.#activeTurnId !== undefined) {
        this.#settleActiveTurn("cancelled");
      }
      return;
    }

    if (this.#activeTurnId !== undefined && this.#openInteractionId === undefined) {
      this.#settleActiveTurn("completed");
      return;
    }

    if (this.#rng.bool(0.5)) {
      this.appendPositionMarker(this.#rng.int(1, 3));
    }
  }

  #settleActiveTurn(outcome: "completed" | "cancelled"): void {
    if (this.#activeTurnId === undefined) return;
    const turnId = this.#activeTurnId;
    const runId = this.#activeRunId;
    const deliveryId = this.#activeDeliveryId;
    this.#activeTurnId = undefined;
    this.#activeRunId = undefined;
    this.#activeDeliveryId = undefined;
    const events: SessionEvent[] = [];
    if (runId !== undefined) {
      events.push({
        type: "model.settled",
        data: { outcome, runId },
        scope: { runId, turnId },
      } as SessionEvent);
    }
    events.push({
      type: "turn.settled",
      data: { outcome, turnId },
      scope: { turnId },
    } as SessionEvent);
    if (deliveryId !== undefined) {
      events.push({
        type: "delivery.settled",
        data: { deliveryId, outcome: "handled", turnId },
      });
    }
    this.appendEvents(events);
  }

  flushAllToIdle(): void {
    while (this.#pendingDeliveries.length > 0) {
      this.advanceServer();
    }
    if (this.#openInteractionId !== undefined) {
      const interactionId = this.#openInteractionId;
      this.#openInteractionId = undefined;
      this.appendEvents([
        {
          type: "interaction.settled",
          data: { interactionId, outcome: "abandoned" },
          ...(this.#activeTurnId !== undefined && { scope: { turnId: this.#activeTurnId } }),
        },
      ]);
    }
    this.#settleActiveTurn("completed");
    this.appendPositionMarker(2);
  }

  #broadcast(chunk: string): void {
    const bytes = this.#encoder.encode(chunk);
    for (const controller of Array.from(this.#openStreams)) {
      try {
        controller.enqueue(bytes);
      } catch {
        this.#openStreams.delete(controller);
      }
    }
  }

  createFetch(): typeof fetch {
    return async (request, init) => {
      const urlText =
        typeof request === "string" ? request : request instanceof URL ? request.href : request.url;
      const url = new URL(urlText);
      const method = (init?.method ?? "GET").toUpperCase();
      const signal = init?.signal ?? undefined;
      if (signal !== undefined) this.#activeSignals.add(signal);

      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      if (method === "POST") {
        if (this.#rng.bool(0.1)) {
          return Response.json({ error: "transient server error" }, { status: 500 });
        }
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const body = JSON.parse(rawBody) as {
          readonly message?: string;
          readonly answers?: readonly { readonly interactionId: string }[];
        };
        const deliveryId = `d_${(this.#deliveryCounter += 1)}`;
        if (url.pathname === "/eve/v1/sessions") {
          if (this.#entries.length > 0) this.resetSession();
          if (body.message !== undefined) {
            this.#pendingDeliveries.push({
              deliveryId,
              kind: "message",
              text: String(body.message),
            });
          }
        } else if (
          url.pathname.endsWith("/cancel") ||
          url.pathname.endsWith("/compact") ||
          url.pathname.endsWith("/clear") ||
          url.pathname.endsWith("/end")
        ) {
          this.#pendingDeliveries.push({ deliveryId, kind: "control", text: "" });
        } else if (body.answers !== undefined && body.answers.length > 0) {
          this.#pendingDeliveries.push({
            deliveryId,
            interactionId: body.answers[0]!.interactionId,
            kind: "answer",
            text: "",
          });
        } else if (body.message !== undefined) {
          this.#pendingDeliveries.push({
            deliveryId,
            kind: "message",
            text: String(body.message),
          });
        }

        if (this.#rng.bool(0.35)) {
          this.advanceServer();
        }
        if (signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        return Response.json(
          { deliveryId, sessionId: this.#sessionId, status: "accepted" },
          { status: 202 },
        );
      }

      const startIndex = Number(url.searchParams.get("startIndex") ?? "0");
      const tailIndex = this.#nextLineIndex - 1;
      const openStreams = this.#openStreams;
      const entries = this.#entries;
      const encoder = this.#encoder;
      let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          openStreams.add(controller);
          for (const entry of entries) {
            if (entry.lineIndex >= startIndex) {
              controller.enqueue(encoder.encode(entry.raw));
            }
          }
          if (signal !== undefined) {
            const onAbort = () => {
              openStreams.delete(controller);
              try {
                controller.close();
              } catch {}
            };
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          }
        },
        cancel() {
          if (streamController !== undefined) {
            openStreams.delete(streamController);
          }
        },
      });

      return new Response(stream, {
        headers: {
          [EVE_STREAM_TAIL_INDEX_HEADER]: String(tailIndex),
          [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
        },
      });
    };
  }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

const SEEDS = Number.parseInt(process.env.DST_SEEDS ?? "40", 10);
const BATCH_SIZE = 100;
const SEED_BATCHES: ReadonlyArray<readonly [number, number]> = Array.from(
  { length: Math.ceil(SEEDS / BATCH_SIZE) },
  (_, index) => [index * BATCH_SIZE + 1, Math.min((index + 1) * BATCH_SIZE, SEEDS)] as const,
);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("SessionStore adversarial DST fuzzer", () => {
  it.each(SEED_BATCHES)(
    "preserves oracle equivalence, monotonic cursors, and zero leaks across seeds %i..%i",
    async (startSeed, endSeed) => {
      for (let seed = startSeed; seed <= endSeed; seed += 1) {
        const rng = mulberry32(seed * 7919 + 17);
        const server = new AdversarialSessionServer(rng);
        const client = new Client({ baseUrl: "https://eve.test", fetch: server.createFetch() });
        const session = client.sessions.attach(server.sessionId);
        const store = new SessionStore({
          followWhile: () => true,
          session,
        });

        let releaseObserve: (() => void) | undefined = store.observe();
        let attached = false;
        let maxStreamIndex = 0;
        const inFlightOps: Promise<unknown>[] = [];

        const checkMonotonicCursor = () => {
          const index = store.snapshot.session?.streamIndex ?? 0;
          expect(index, `seed=${seed} cursor must be monotonic`).toBeGreaterThanOrEqual(
            maxStreamIndex,
          );
          maxStreamIndex = index;
        };

        const steps = rng.int(12, 24);
        for (let step = 0; step < steps; step += 1) {
          const roll = rng.next();
          if (roll < 0.25) {
            inFlightOps.push(
              store
                .send({
                  message: `msg_${seed}_${step}`,
                  reconnect: { baseDelayMs: 1, maxAttempts: 8, maxDelayMs: 5 },
                })
                .catch(() => undefined),
            );
          } else if (roll < 0.35 && server.openInteractionId !== undefined) {
            const open = openInteractions(store.snapshot.view).find(
              (item) => item.interactionId === server.openInteractionId,
            );
            if (open !== undefined) {
              inFlightOps.push(
                store
                  .send({
                    answers: [{ interactionId: open.interactionId, text: "yes" }],
                  })
                  .catch(() => undefined),
              );
            }
          } else if (roll < 0.45) {
            const op = rng.pick(["cancel", "compact", "clear"] as const);
            inFlightOps.push(store[op]().catch(() => undefined));
          } else if (roll < 0.58) {
            if (releaseObserve !== undefined) {
              releaseObserve();
              releaseObserve = undefined;
            } else {
              releaseObserve = store.observe();
            }
          } else if (roll < 0.68) {
            if (attached) {
              detachSessionStore(store);
              attached = false;
            } else {
              attachSessionStore(store);
              attached = true;
            }
          } else if (roll < 0.85) {
            server.advanceServer();
          } else {
            server.dropAllStreams();
          }

          await flushMicrotasks(4);
          checkMonotonicCursor();
        }

        if (releaseObserve === undefined) {
          releaseObserve = store.observe();
        }
        server.flushAllToIdle();
        await flushMicrotasks(6);
        await Promise.allSettled(inFlightOps);
        server.flushAllToIdle();
        await flushMicrotasks(6);

        if (store.snapshot.session?.streamIndex !== server.nextLineIndex) {
          if (attached) {
            detachSessionStore(store);
            attached = false;
          }
          releaseObserve();
          releaseObserve = store.observe();
          await store.resume().catch(() => undefined);
        }

        await vi.waitFor(
          () => {
            expect(store.snapshot.session?.streamIndex).toBe(server.nextLineIndex);
            expect(store.snapshot.status).toBe("idle");
          },
          { interval: 5, timeout: 1_000 },
        );
        checkMonotonicCursor();

        const fresh = new Conversation();
        for (const event of server.authoritativeEvents) {
          fresh.observe(event);
        }
        fresh.advancePosition(server.nextLineIndex);

        const oracleView = snapshotOf(fresh.view, fresh.previews);
        expect(store.snapshot.view, `seed=${seed}`).toEqual(oracleView);

        const storeBlocks = reduceTranscriptBlockEvents(
          store.snapshot.events as readonly TranscriptSessionEvent[],
          createTranscriptBlockState(),
        );
        const oracleBlocks = reduceTranscriptBlockEvents(
          server.authoritativeEvents as readonly TranscriptSessionEvent[],
          createTranscriptBlockState(),
        );
        expect(storeBlocks, `seed=${seed}`).toEqual(oracleBlocks);

        for (const message of store.snapshot.messages) {
          const meta = message as { readonly optimistic?: boolean; readonly status?: string };
          expect(
            meta.optimistic === true && meta.status === "submitted",
            `seed=${seed} stuck optimistic message`,
          ).toBe(false);
        }

        if (attached) detachSessionStore(store);
        releaseObserve();
        await flushMicrotasks(6);
        expect(server.openStreamCount, `seed=${seed} leaked open streams`).toBe(0);
        expect(server.activeUnabortedSignals, `seed=${seed} leaked abort signals`).toBe(0);
      }
    },
  );
});
