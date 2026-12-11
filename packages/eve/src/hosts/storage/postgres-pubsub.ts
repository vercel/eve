import type { PostgresQueryable } from "./postgres-storage.js";

export interface PlatformPubSub {
  publish(sessionId: string): Promise<void>;
  subscribe(sessionId: string, onNotify: () => void): () => void;
  close?(): Promise<void>;
}

export interface PostgresListenClient extends PostgresQueryable {
  on?(
    event: "notification",
    listener: (msg: { readonly channel?: string; readonly payload?: string }) => void,
  ): void;
  on?(event: "error", listener: (error: unknown) => void): void;
  off?(
    event: "notification",
    listener: (msg: { readonly channel?: string; readonly payload?: string }) => void,
  ): void;
  off?(event: "error", listener: (error: unknown) => void): void;
  release?(err?: boolean | Error): void;
}

export interface PostgresPubSubQueryable extends PostgresQueryable {
  connect?(): Promise<PostgresListenClient>;
  listen?(channel: string, callback: (payload: string) => void): Promise<() => Promise<void>>;
}

export interface PostgresPubSubOptions {
  readonly channel?: string;
  readonly reconnectBaseMs?: number;
}

const VALID_CHANNEL = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const DEFAULT_RECONNECT_BASE_MS = 250;
const MAX_RECONNECT_DELAY_MS = 10_000;

export function createMemoryPubSub(): PlatformPubSub {
  const listeners = new Map<string, Set<() => void>>();
  return {
    async publish(sessionId) {
      const set = listeners.get(sessionId);
      if (set === undefined) return;
      for (const fn of set) fn();
    },
    subscribe(sessionId, onNotify) {
      let set = listeners.get(sessionId);
      if (set === undefined) {
        set = new Set();
        listeners.set(sessionId, set);
      }
      set.add(onNotify);
      return () => {
        set.delete(onNotify);
        if (set.size === 0 && listeners.get(sessionId) === set) listeners.delete(sessionId);
      };
    },
  };
}

export function createPostgresPubSub(
  db: PostgresPubSubQueryable,
  options: PostgresPubSubOptions = {},
): PlatformPubSub {
  const channel = options.channel ?? "eve_session_events";
  if (!VALID_CHANNEL.test(channel)) {
    throw new Error(
      `Invalid Postgres LISTEN/NOTIFY channel "${channel}": use only letters, digits, and underscores.`,
    );
  }

  const listeners = new Map<string, Set<() => void>>();
  let started: Promise<(() => Promise<void>) | undefined> | undefined;
  let closed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectAttempt = 0;
  const reconnectBaseMs = Math.max(1, options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS);

  const clearReconnectTimer = () => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  };

  const notifyAllListeners = () => {
    for (const set of listeners.values()) {
      for (const fn of set) fn();
    }
  };

  const scheduleReconnect = () => {
    if (closed || listeners.size === 0 || reconnectTimer !== undefined) return;
    const delay = Math.min(MAX_RECONNECT_DELAY_MS, reconnectBaseMs * 2 ** reconnectAttempt);
    reconnectAttempt = Math.min(reconnectAttempt + 1, 10);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (!closed && listeners.size > 0) {
        void ensureListening(true);
      }
    }, delay);
    reconnectTimer.unref?.();
  };

  const dispatch = (payload: string | undefined) => {
    if (payload === undefined || payload.length === 0) return;
    const set = listeners.get(payload);
    if (set === undefined) return;
    for (const fn of set) fn();
  };

  const ensureListening = (
    notifyOnReconnect = false,
  ): Promise<(() => Promise<void>) | undefined> => {
    if (closed) return Promise.resolve(undefined);
    if (started !== undefined) return started;
    clearReconnectTimer();
    const attempt: Promise<(() => Promise<void>) | undefined> = (async () => {
      if (typeof db.listen === "function") {
        const unlisten = await db.listen(channel, (payload) => dispatch(payload));
        reconnectAttempt = 0;
        if (notifyOnReconnect && !closed) notifyAllListeners();
        return unlisten;
      }
      if (typeof db.connect === "function") {
        const client = await db.connect();
        let released = false;
        const releaseClient = (destroy: boolean) => {
          if (released) return;
          released = true;
          client.off?.("notification", notifyHandler);
          client.off?.("error", errorHandler);
          client.release?.(destroy);
        };
        const notifyHandler = (msg: { readonly channel?: string; readonly payload?: string }) => {
          if (msg.channel === channel) dispatch(msg.payload);
        };
        const errorHandler = () => {
          if (started === attempt) started = undefined;
          releaseClient(true);
          scheduleReconnect();
        };
        client.on?.("error", errorHandler);
        client.on?.("notification", notifyHandler);
        try {
          await client.query(`LISTEN "${channel}"`);
        } catch (error) {
          releaseClient(true);
          throw error;
        }
        reconnectAttempt = 0;
        if (notifyOnReconnect && !closed) notifyAllListeners();
        return async () => {
          if (released) return;
          client.off?.("notification", notifyHandler);
          await client.query(`UNLISTEN "${channel}"`).catch(() => undefined);
          releaseClient(false);
        };
      }
      return undefined;
    })().catch(() => {
      if (started === attempt) started = undefined;
      scheduleReconnect();
      return undefined;
    });
    started = attempt;
    return attempt;
  };

  return {
    async close() {
      closed = true;
      clearReconnectTimer();
      const stop = await started?.catch(() => undefined);
      started = undefined;
      listeners.clear();
      await stop?.().catch(() => undefined);
    },
    async publish(sessionId) {
      if (closed) return;
      await db.query("SELECT pg_notify($1, $2)", [channel, sessionId]);
    },
    subscribe(sessionId, onNotify) {
      let set = listeners.get(sessionId);
      if (set === undefined) {
        set = new Set();
        listeners.set(sessionId, set);
      }
      set.add(onNotify);
      void ensureListening();
      return () => {
        set.delete(onNotify);
        if (set.size === 0 && listeners.get(sessionId) === set) listeners.delete(sessionId);
      };
    },
  };
}
