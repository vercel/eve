const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export function createLocalTimers(now: () => number = Date.now) {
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
    until: (deadline: number): Promise<void> =>
      disposed
        ? new Promise<void>(() => {})
        : deadline <= now()
          ? Promise.resolve()
          : new Promise<void>((r) => schedule(deadline, r)),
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

export type LocalTimers = ReturnType<typeof createLocalTimers>;
