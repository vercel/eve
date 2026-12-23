const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const nextMacrotask = (): Promise<void> => new Promise((r) => setImmediate(r));

export interface DeliveryScheduler {
  arrive(land: () => Promise<void> | undefined): void;
  heard(): Promise<void>;
}

export interface ActorOptions {
  readonly cross?: <T>(value: T) => Promise<T>;
  readonly deliveries?: DeliveryScheduler;
  readonly disposeGraceMs?: number;
  readonly now?: () => number;
}

function wakeAll(waiters: Set<() => void>): void {
  for (const resolve of waiters) resolve();
  waiters.clear();
}

export function createActorTimers(now: () => number = Date.now) {
  const pending = new Set<ReturnType<typeof setTimeout>>();
  let disposed = false;
  const schedule = (deadline: number, onFire: () => void): (() => void) => {
    let active: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    const arm = (): void => {
      if (disposed || cancelled) return;
      const timer = setTimeout(
        () => {
          pending.delete(timer);
          if (active === timer) active = undefined;
          if (!disposed && !cancelled) {
            if (deadline - now() > 0) arm();
            else onFire();
          }
        },
        Math.min(Math.max(0, deadline - now()), MAX_TIMEOUT_MS),
      );
      timer.unref?.();
      pending.add((active = timer));
    };
    arm();
    return () => {
      cancelled = true;
      if (!active) return;
      clearTimeout(active);
      pending.delete(active);
      active = undefined;
    };
  };
  return {
    now,
    schedule,
    until: (deadline: number, signal?: AbortSignal): Promise<void> => {
      if (disposed || signal?.aborted) return new Promise<void>(() => {});
      if (deadline <= now()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const cancel = schedule(deadline, () => {
          signal?.removeEventListener("abort", cancel);
          resolve();
        });
        signal?.addEventListener("abort", cancel, { once: true });
      });
    },
    timeout(timeoutMs: number | false, deadline: Date | undefined, onExpire: () => void) {
      if (timeoutMs === false) return undefined;
      let lastActivity = deadline ? deadline.getTime() - timeoutMs : now();
      let cancel: (() => void) | undefined;
      let stopped = false;
      const arm = () => {
        cancel?.();
        if (!stopped)
          cancel = schedule(
            lastActivity + timeoutMs,
            () => ((cancel = undefined), !stopped && onExpire()),
          );
      };
      return {
        getDeadline: () => new Date(lastActivity + timeoutMs),
        recordActivity: () => void (lastActivity = now()),
        start: async () => arm(),
        handleTimerElapsed: async (): Promise<"expired" | "extended"> =>
          now() < lastActivity + timeoutMs ? (arm(), "extended") : "expired",
        dispose: async () => ((stopped = true), cancel?.(), (cancel = undefined)),
      };
    },
    dispose() {
      disposed = true;
      for (const timer of pending) clearTimeout(timer);
      pending.clear();
    },
  };
}

export type ActorTimers = ReturnType<typeof createActorTimers>;

export function createActorMailbox(options: Omit<ActorOptions, "disposeGraceMs"> = {}) {
  const cross = options.cross ?? (async <T>(value: T) => value);
  const scheduler = options.deliveries;
  type Addr<T> = AsyncIterable<T> & {
    owner: string;
    queue: T[];
    pending: T[];
    waiters: Set<() => void>;
    pulled?: () => void;
    disposed: boolean;
    accept(payload: unknown): void;
  };
  const held = new Map<string, Addr<unknown>>();
  const opened = new Set<Addr<unknown>>();
  const everHeld = new Set<string>();
  const reservations = new Set<{
    owner: string;
    matches: (t: string) => boolean;
    early: Map<string, unknown[]>;
  }>();
  const lanes = new Map<string, Promise<unknown>>();
  const hookAddr = new WeakMap<object, Addr<unknown>>();
  let closed = false;

  const land = (addr: Addr<unknown>): Promise<void> | undefined => {
    const payload = addr.pending.shift();
    if (payload === undefined) return undefined;
    addr.queue.push(payload);
    if (addr.waiters.size === 0) return undefined;
    const pulled = new Promise<void>((r) => (addr.pulled = r));
    wakeAll(addr.waiters);
    return pulled;
  };
  const endAddr = (addr: Addr<unknown>): void => {
    addr.queue.push(...addr.pending.splice(0));
    addr.disposed = true;
    wakeAll(addr.waiters);
  };
  const close = (token: string, addr: Addr<unknown>): void => {
    endAddr(addr);
    opened.delete(addr);
    if (held.get(token) === addr) held.delete(token);
  };
  const hold = (token: string, addr: Addr<unknown>): void => {
    held.set(token, addr);
    everHeld.add(token);
  };
  const createAddr = <T>(owner: string): Addr<T> => {
    const addr: Addr<T> = {
      disposed: closed,
      owner,
      queue: [],
      pending: [],
      waiters: new Set(),
      accept(payload) {
        if (scheduler === undefined) {
          addr.queue.push(payload as T);
          return wakeAll(addr.waiters);
        }
        addr.pending.push(payload as T);
        scheduler.arrive(() => land(addr as Addr<unknown>));
      },
      async *[Symbol.asyncIterator]() {
        while (true) {
          const next = addr.queue.shift();
          if (next !== undefined) {
            yield next;
            addr.pulled?.();
            addr.pulled = undefined;
            continue;
          }
          if (addr.disposed) return;
          await new Promise<void>((r) => addr.waiters.add(r));
        }
      },
    };
    opened.add(addr);
    return addr;
  };
  const findReservation = (token: string) => [...reservations].find((r) => r.matches(token));

  return {
    holder: (token: string) => held.get(token)?.owner,
    heard: async () => await scheduler?.heard(),
    async deliver(token: string, payload: unknown) {
      const next = (lanes.get(token) ?? Promise.resolve()).then(async () => {
        const holder = held.get(token);
        if (holder !== undefined) {
          holder.accept(await cross(payload));
          return { kind: "delivered" as const, owner: holder.owner };
        }
        const res = findReservation(token);
        if (res !== undefined) {
          const carried = await cross(payload);
          res.early.set(token, [...(res.early.get(token) ?? []), carried]);
          return { kind: "delivered" as const, owner: res.owner };
        }
        return everHeld.has(token) ? { kind: "gone" as const } : undefined;
      });
      const tail = next.catch(() => {});
      lanes.set(token, tail);
      try {
        return await next;
      } finally {
        if (lanes.get(token) === tail) lanes.delete(token);
      }
    },
    reserve(owner: string, tokens: { readonly prefix: string } | { readonly token: string }) {
      const res = {
        early: new Map<string, unknown[]>(),
        matches:
          "prefix" in tokens
            ? (t: string) => t.startsWith(tokens.prefix)
            : (t: string) => t === tokens.token,
        owner,
      };
      reservations.add(res);
      return () => void reservations.delete(res);
    },
    openHook<T>(owner: string, token: string) {
      const claimed = !held.has(token);
      const hook = createAddr<T>(owner);
      if (claimed) hold(token, hook);
      const res = findReservation(token);
      const early = res?.early.get(token) ?? [];
      res?.early.delete(token);
      const reading = early.reduce<Promise<void>>(
        (p, c) => p.then(() => hook.accept(c)),
        Promise.resolve(),
      );
      return {
        token,
        claim: async () => (await reading, claimed),
        dispose: async () => close(token, hook),
        [Symbol.asyncIterator]: () => hook[Symbol.asyncIterator](),
      };
    },
    closeAll() {
      closed = true;
      for (const open of opened) endAddr(open);
      opened.clear();
      held.clear();
    },
    transportFor<T>(sessionId: string) {
      return {
        open: (token: string) => {
          const addr = createAddr<T>(sessionId);
          const hook = { token, [Symbol.asyncIterator]: () => addr[Symbol.asyncIterator]() };
          hookAddr.set(hook, addr);
          return hook;
        },
        async confirm(hook: { readonly token: string }) {
          const addr = hookAddr.get(hook);
          if (addr === undefined) return;
          const current = held.get(hook.token);
          if (current !== undefined && current.owner !== sessionId)
            throw Object.assign(
              new Error(`Hook token "${hook.token}" is already in use (run "${current.owner}")`),
              { conflictingRunId: current.owner, name: "HookConflictError", token: hook.token },
            );
          hold(hook.token, addr);
        },
        dispose: async (hook: { readonly token: string }) => {
          const addr = hookAddr.get(hook);
          if (addr !== undefined) close(hook.token, addr);
        },
        isTakenOver: () => false,
        ownerRunId: () => sessionId,
      };
    },
  };
}

export type ActorMailbox = ReturnType<typeof createActorMailbox>;

export function createLocalActor(options: ActorOptions = {}) {
  const timers = createActorTimers(options.now);
  const rawMailbox = createActorMailbox(options);
  const running = new Map<string, Promise<void>>();
  const steps = new Map<string, number>();
  const releases: (() => void)[] = [];
  const idleWaiters = new Set<() => void>();
  let inFlight = 0;

  const working = async <T>(work: () => Promise<T>): Promise<T> => {
    inFlight += 1;
    try {
      return await work();
    } finally {
      if ((inFlight -= 1) === 0) wakeAll(idleWaiters);
    }
  };
  const idle = async (): Promise<void> => {
    for (let quiet = 0; quiet < 3;) {
      if (inFlight > 0) {
        quiet = 0;
        await new Promise<void>((r) => idleWaiters.add(r));
      }
      await nextMacrotask();
      quiet = inFlight === 0 ? quiet + 1 : 0;
    }
  };

  return {
    timers,
    mailbox: {
      ...rawMailbox,
      deliver: (t: string, p: unknown) => working(() => rawMailbox.deliver(t, p)),
    },
    deliverRaw: rawMailbox.deliver,
    startSession(sessionId: string, run: () => Promise<void>, onFinally: () => void) {
      const done = run()
        .catch(() => {})
        .finally(() => {
          onFinally();
          if (running.get(sessionId) === done) running.delete(sessionId);
        });
      running.set(sessionId, done);
    },
    isRunning: (id: string) => running.has(id),
    settled: async (id: string) => void (await running.get(id)),
    async trackStep<T>(id: string, fn: () => Promise<T>): Promise<T> {
      steps.set(id, (steps.get(id) ?? 0) + 1);
      try {
        return await fn();
      } finally {
        const left = (steps.get(id) ?? 1) - 1;
        if (left === 0) steps.delete(id);
        else steps.set(id, left);
      }
    },
    stepsRunning: (id: string) => steps.get(id) ?? 0,
    working,
    idle,
    onDispose: (release: () => void) => void releases.push(release),
    async dispose(
      hooks: {
        onBeforeClose?: () => Promise<void>;
        onDrainTimeout?: (ids: readonly string[]) => Promise<void>;
        onAfterClose?: () => Promise<void>;
      } = {},
    ) {
      await hooks.onBeforeClose?.();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const rested = await Promise.race([
        idle().then(() => true),
        new Promise<boolean>(
          (r) => (timer = setTimeout(() => r(false), options.disposeGraceMs ?? 5_000)),
        ),
      ]).finally(() => clearTimeout(timer));
      if (!rested) await hooks.onDrainTimeout?.([...running.keys()]);
      rawMailbox.closeAll();
      await Promise.all(running.values());
      try {
        await hooks.onAfterClose?.();
      } finally {
        timers.dispose();
        for (const release of releases.splice(0)) release();
      }
    },
  };
}
