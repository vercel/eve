import {
  decrypt,
  deriveRunPayloadKeys,
  encrypt,
  type RunPayloadKeys,
} from "#compiled/@workflow/core/serialization.js";
import { InBandSupersededError } from "#compiled/@workflow/errors/index.js";
import type { World, WorkflowRun } from "#compiled/@workflow/world/index.js";
import type {
  ActorHead,
  ActorStore,
  ActorWatch,
  VersionedHead,
} from "#execution/actors/actor-store.js";
import type { ActorEnvelope } from "#execution/actors/types.js";
import type { HistoryChunkStore } from "#execution/session/record.js";
import { decodeWireBytes, encodeWireBytes } from "#execution/session/wire-codec.js";
import { delay } from "#runtime-env/delay.js";
import { createUlid } from "#shared/ulid.js";

const ACTOR_WORKFLOW_NAME = "eve-actor";
const HEAD_STEP_NAME = "eve_actor_head";
const SPEC_VERSION = 9;

export interface WorldActorStoreOptions {
  readonly deploymentId: string;
  readonly pollIntervalMs?: number;
}

interface RunRef {
  readonly runId: string;
  readonly hookId: string;
}

interface RunLog {
  cursor: string | undefined;
  readonly seen: Set<string>;
  slot: number;
  seqInBand: number;
  head: ActorHead | undefined;
  readonly inbox: ActorEnvelope[];
  readonly inboxSeqs: Map<string, number>;
}

interface LineCache {
  cursor: string | undefined;
  readonly lines: Uint8Array[];
}

const actorToken = (actorId: string) => `eve-actor:${actorId}`;
const streamName = (runId: string) => `actor_${runId}`;
const slotOf = (eventId: string | undefined) =>
  eventId?.startsWith("evnt_") === true ? Number.parseInt(eventId.slice(5), 10) : Number.NaN;

function bytesOf(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return undefined;
}

function hasStatus(error: unknown, ...statuses: number[]): boolean {
  const status = (error as { readonly status?: unknown } | null)?.status;
  return typeof status === "number" && statuses.includes(status);
}

function isNamed(error: unknown, ...names: string[]): boolean {
  const name = (error as { readonly name?: unknown } | null)?.name;
  return typeof name === "string" && names.includes(name);
}

const isNotFound = (error: unknown) =>
  hasStatus(error, 404) || isNamed(error, "HookNotFoundError", "WorkflowRunNotFoundError");
const isSuperseded = (error: unknown) =>
  error instanceof InBandSupersededError ||
  isNamed(error, "InBandSupersededError") ||
  hasStatus(error, 412);

export interface WorldActorStore extends ActorStore {
  readonly chunks: HistoryChunkStore;
}

export function worldActorStore(
  resolveWorld: () => Promise<World>,
  options: WorldActorStoreOptions,
): WorldActorStore {
  const pollIntervalMs = options.pollIntervalMs ?? 15;
  let worldPromise: Promise<World> | undefined;
  const world = () => (worldPromise ??= resolveWorld().then(assertFencedWorld));
  const runs = new Map<string, Promise<RunRef | undefined>>();
  const logs = new Map<string, RunLog>();
  const lineCaches = new Map<string, LineCache>();
  const lineLoads = new Map<string, Promise<Uint8Array[]>>();
  const keys = new Map<string, Promise<RunPayloadKeys | undefined>>();
  const listeners = new Map<string, Set<() => void>>();
  const chunkRefs = new Map<string, string>();

  function notify(actorId: string): void {
    for (const listener of [...(listeners.get(actorId) ?? [])]) listener();
  }

  async function lookupRun(actorId: string): Promise<RunRef | undefined> {
    let found = runs.get(actorId);
    if (found === undefined) {
      found = (async () => {
        try {
          const hook = await (await world()).hooks.getByToken(actorToken(actorId));
          return { runId: hook.runId, hookId: hook.hookId };
        } catch (error) {
          if (isNotFound(error)) return undefined;
          throw error;
        }
      })();
      runs.set(actorId, found);
      void found.then(
        (ref) => {
          if (ref === undefined && runs.get(actorId) === found) runs.delete(actorId);
        },
        () => {
          if (runs.get(actorId) === found) runs.delete(actorId);
        },
      );
    }
    return await found;
  }

  async function ensureRun(actorId: string): Promise<RunRef> {
    const existing = await lookupRun(actorId);
    if (existing !== undefined) return existing;
    const created = (async (): Promise<RunRef> => {
      const w = await world();
      const token = actorToken(actorId);
      try {
        const result = (await w.events.create(`wrun_${createUlid()}`, {
          eventType: "run_created",
          specVersion: SPEC_VERSION,
          eventData: {
            deploymentId: options.deploymentId,
            workflowName: ACTOR_WORKFLOW_NAME,
            input: new Uint8Array(0),
            startHook: { token },
          },
        } as never)) as {
          readonly run?: { readonly runId: string };
          readonly hook?: { readonly hookId: string };
        };
        const runId = result.run!.runId;
        await w.events.create(
          runId,
          { eventType: "run_started", specVersion: SPEC_VERSION } as never,
          {
            inBand: true,
            expectedSeqInBand: 1,
            eventCount: 1,
          } as never,
        );
        return { runId, hookId: result.hook?.hookId ?? (await w.hooks.getByToken(token)).hookId };
      } catch (error) {
        if (!(hasStatus(error, 409) || isNamed(error, "HookConflictError"))) throw error;
        const hook = await w.hooks.getByToken(token);
        return { runId: hook.runId, hookId: hook.hookId };
      }
    })();
    runs.set(actorId, created);
    try {
      return await created;
    } catch (error) {
      runs.delete(actorId);
      throw error;
    }
  }

  function runKeys(runId: string): Promise<RunPayloadKeys | undefined> {
    let found = keys.get(runId);
    if (found === undefined) {
      const pending = (async () => {
        const w = await world();
        if (w.getEncryptionKeyForRun === undefined) return undefined;
        const run = await w.runs.get(runId, { resolveData: "none" });
        const raw = await w.getEncryptionKeyForRun(run as WorkflowRun);
        return raw === undefined ? undefined : await deriveRunPayloadKeys(raw);
      })();
      pending.catch(() => {
        if (keys.get(runId) === pending) keys.delete(runId);
      });
      found = pending;
      keys.set(runId, found);
    }
    return found;
  }

  async function seal(runId: string, plain: Uint8Array): Promise<Uint8Array> {
    const runKey = await runKeys(runId);
    return runKey === undefined ? plain : ((await encrypt(plain, runKey)) as Uint8Array);
  }

  async function open(runId: string, stored: Uint8Array): Promise<Uint8Array> {
    const runKey = await runKeys(runId);
    return runKey === undefined ? stored : ((await decrypt(stored, runKey)) as Uint8Array);
  }

  function logOf(runId: string): RunLog {
    let log = logs.get(runId);
    if (log === undefined) {
      log = {
        cursor: undefined,
        seen: new Set(),
        slot: 0,
        seqInBand: 1,
        head: undefined,
        inbox: [],
        inboxSeqs: new Map(),
      };
      logs.set(runId, log);
    }
    return log;
  }

  const syncing = new Map<string, Promise<RunLog>>();

  function sync(ref: RunRef): Promise<RunLog> {
    const inFlight = syncing.get(ref.runId);
    if (inFlight !== undefined) return inFlight;
    const next = syncOnce(ref);
    syncing.set(ref.runId, next);
    const settle = () => {
      if (syncing.get(ref.runId) === next) syncing.delete(ref.runId);
    };
    next.then(settle, settle);
    return next;
  }

  async function syncOnce(ref: RunRef): Promise<RunLog> {
    const w = await world();
    const log = logOf(ref.runId);
    for (;;) {
      const page = await w.events.list({
        runId: ref.runId,
        pagination: {
          sortOrder: "asc",
          limit: 1_000,
          ...(log.cursor !== undefined && { cursor: log.cursor }),
        },
        resolveData: "all",
      });
      const snapshot = (page as { readonly snapshot?: { readonly seqInBand?: number } }).snapshot;
      if (typeof snapshot?.seqInBand === "number") log.seqInBand = snapshot.seqInBand;
      for (const event of page.data) {
        if (log.seen.has(event.eventId)) continue;
        const data = (event as { readonly eventData?: Record<string, unknown> }).eventData;
        let decodedInbox: Omit<ActorEnvelope, "seq"> | undefined;
        let decodedHead: StoredHead | undefined;
        if (event.eventType === "hook_received") {
          const raw = bytesOf(data?.payload);
          if (raw !== undefined) {
            decodedInbox = decodeWireBytes<Omit<ActorEnvelope, "seq">>(await open(ref.runId, raw));
          }
        } else if (event.eventType === "step_started" && data?.stepName === HEAD_STEP_NAME) {
          const raw = bytesOf(data.input);
          if (raw !== undefined) {
            decodedHead = decodeWireBytes<StoredHead>(await open(ref.runId, raw));
          }
        }
        log.seen.add(event.eventId);
        log.slot = Math.max(log.slot, slotOf(event.eventId) || 0);
        if (event.eventType === "run_started" || event.eventType === "step_started") {
          if (snapshot?.seqInBand === undefined) log.seqInBand += 1;
        }
        if (decodedInbox !== undefined) {
          log.inbox.push({ ...decodedInbox, seq: log.inbox.length + 1 });
          log.inboxSeqs.set(event.eventId, log.inbox.length);
        } else if (decodedHead !== undefined) {
          applyHead(log, decodedHead);
        }
      }
      if (page.cursor !== null && page.cursor !== undefined) log.cursor = page.cursor;
      if (!page.hasMore || page.cursor === null) return log;
    }
  }

  interface StoredHead {
    readonly head: ActorHead;
    readonly chunks?: Readonly<Record<string, Uint8Array>>;
  }

  const chunkBodies = new Map<string, Uint8Array>();
  const pendingChunks = new Map<string, Map<string, Uint8Array>>();

  function applyHead(log: RunLog, stored: StoredHead): void {
    log.head = stored.head;
    for (const [key, bytes] of Object.entries(stored.chunks ?? {})) chunkBodies.set(key, bytes);
  }

  async function lines(ref: RunRef): Promise<Uint8Array[]> {
    const prev = lineLoads.get(ref.runId) ?? Promise.resolve([] as Uint8Array[]);
    const next = prev.catch(() => [] as Uint8Array[]).then(() => loadLines(ref));
    lineLoads.set(ref.runId, next);
    try {
      return await next;
    } finally {
      if (lineLoads.get(ref.runId) === next) lineLoads.delete(ref.runId);
    }
  }

  async function loadLines(ref: RunRef): Promise<Uint8Array[]> {
    const w = await world();
    let cache = lineCaches.get(ref.runId);
    if (cache === undefined) {
      cache = { cursor: undefined, lines: [] };
      lineCaches.set(ref.runId, cache);
    }
    for (;;) {
      let page;
      try {
        page = await w.streams.getChunks(ref.runId, streamName(ref.runId), {
          limit: 100,
          ...(cache.cursor !== undefined && { cursor: cache.cursor }),
        });
      } catch (error) {
        if (isNotFound(error) || hasStatus(error, 400)) return cache.lines;
        throw error;
      }
      for (const chunk of page.data) {
        if (chunk.index < cache.lines.length) continue;
        cache.lines.push(await open(ref.runId, chunk.data));
      }
      if (page.cursor !== null && page.cursor !== undefined) cache.cursor = page.cursor;
      if (!page.hasMore || page.cursor === null) return cache.lines;
    }
  }

  const chunks: HistoryChunkStore = {
    async get(key) {
      const known = chunkBodies.get(key);
      if (known !== undefined) return known;
      const actorId = chunkRefs.get(key) ?? actorForChunk(key);
      const ref = actorId === undefined ? undefined : await lookupRun(actorId);
      if (ref === undefined) return undefined;
      await sync(ref);
      return chunkBodies.get(key);
    },
    async put(key, bytes) {
      const actorId = actorForChunk(key);
      if (actorId === undefined) throw new Error(`History chunk key "${key}" names no session.`);
      chunkRefs.set(key, actorId);
      chunkBodies.set(key, bytes);
      let pending = pendingChunks.get(actorId);
      if (pending === undefined) pendingChunks.set(actorId, (pending = new Map()));
      pending.set(key, bytes);
    },
    async delete(key) {
      chunkBodies.delete(key);
    },
  };

  return {
    chunks,

    async readHead<TState>(actorId: string) {
      const ref = await lookupRun(actorId);
      if (ref === undefined) return undefined;
      const log = await sync(ref);
      if (log.head === undefined) return undefined;
      return { head: log.head as ActorHead<TState>, version: log.seqInBand };
    },

    async writeHead<TState>(
      actorId: string,
      expected: VersionedHead<TState> | undefined,
      next: ActorHead<TState>,
    ) {
      const ref = await ensureRun(actorId);
      const log = expected === undefined ? await sync(ref) : logOf(ref.runId);
      if (expected === undefined && log.head !== undefined) return undefined;
      const expectedSeqInBand = (expected?.version as number | undefined) ?? log.seqInBand;
      const pending = pendingChunks.get(actorId);
      const stored: StoredHead = {
        head: next,
        ...(pending !== undefined && pending.size > 0 && { chunks: Object.fromEntries(pending) }),
      };
      let created: { readonly event?: { readonly eventId?: string } };
      try {
        created = (await (
          await world()
        ).events.create(
          ref.runId,
          {
            eventType: "step_started",
            specVersion: SPEC_VERSION,
            correlationId: `step_${createUlid()}`,
            eventData: {
              stepName: HEAD_STEP_NAME,
              attempt: 1,
              inline: true,
              input: await seal(ref.runId, encodeWireBytes(stored)),
            },
          } as never,
          { inBand: true, expectedSeqInBand, eventCount: log.slot } as never,
        )) as typeof created;
      } catch (error) {
        if (isSuperseded(error)) return undefined;
        throw error;
      }
      pendingChunks.delete(actorId);
      const eventId = created.event?.eventId;
      if (eventId !== undefined && slotOf(eventId) === log.slot + 1) {
        log.seen.add(eventId);
        log.slot += 1;
        log.seqInBand = expectedSeqInBand + 1;
        log.head = next;
      }
      notify(actorId);
      return { head: next, version: expectedSeqInBand + 1 };
    },

    async appendInbox(actorId, item) {
      const ref = await ensureRun(actorId);
      const w = await world();
      const created = (await w.events.create(
        ref.runId,
        {
          eventType: "hook_received",
          correlationId: ref.hookId,
          eventData: { payload: await seal(ref.runId, encodeWireBytes(item)) },
        } as never,
        { inBand: false } as never,
      )) as { readonly event?: { readonly eventId?: string } };
      const eventId = created.event?.eventId;
      let log = await sync(ref);
      for (
        let attempt = 0;
        eventId !== undefined && !log.inboxSeqs.has(eventId) && attempt < 3;
        attempt += 1
      ) {
        log = await sync(ref);
      }
      notify(actorId);
      const seq = eventId === undefined ? undefined : log.inboxSeqs.get(eventId);
      if (seq === undefined)
        throw new Error(`The world returned no delivery event for "${actorId}".`);
      return seq;
    },

    async readInbox(actorId, afterSeq) {
      const ref = await lookupRun(actorId);
      if (ref === undefined) return [];
      return (await sync(ref)).inbox.filter((item) => item.seq > afterSeq);
    },

    async appendStream(actorId, _afterIndex, newLines) {
      const ref = await ensureRun(actorId);
      const w = await world();
      const sealed = await Promise.all(newLines.map((line) => seal(ref.runId, line)));
      if (w.streams.writeMulti !== undefined) {
        await w.streams.writeMulti(ref.runId, streamName(ref.runId), sealed);
      } else {
        for (const chunk of sealed) await w.streams.write(ref.runId, streamName(ref.runId), chunk);
      }
      notify(actorId);
      return true;
    },

    async readStream(actorId, afterIndex) {
      const ref = await lookupRun(actorId);
      if (ref === undefined) return [];
      return (await lines(ref)).slice(afterIndex);
    },

    watch(actorId, _target, signal): ActorWatch {
      if (signal?.aborted) return { wait: () => Promise.resolve(), cancel: () => {} };
      let resolveWait: (() => void) | undefined;
      let fired = false;
      const set = listeners.get(actorId) ?? new Set<() => void>();
      listeners.set(actorId, set);
      const cleanup = () => {
        set.delete(onEvent);
        if (set.size === 0) listeners.delete(actorId);
        signal?.removeEventListener("abort", onEvent);
      };
      const onEvent = () => {
        fired = true;
        cleanup();
        resolveWait?.();
      };
      set.add(onEvent);
      signal?.addEventListener("abort", onEvent, { once: true });
      return {
        wait: () =>
          fired
            ? Promise.resolve()
            : Promise.race([
                new Promise<void>((resolve) => (resolveWait = resolve)),
                delay(pollIntervalMs, signal).catch(() => undefined),
              ]).finally(cleanup),
        cancel: cleanup,
      };
    },
  };
}

function actorForChunk(key: string): string | undefined {
  const match = /^sessions\/([^/]+)\/chunks\//u.exec(key);
  if (match?.[1] === undefined) return undefined;
  return match[1].startsWith("session:") ? match[1] : `session:${match[1]}`;
}

function assertFencedWorld(world: World): World {
  if (world.capabilities?.inBandFence !== true) {
    throw new Error(
      "World-backed sessions need a @workflow/world that declares capabilities.inBandFence (spec 9). Upgrade the world package, or use store() with a key-value store.",
    );
  }
  return world;
}
