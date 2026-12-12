export interface DeliveryScheduler {
  arrive(land: () => Promise<void> | undefined): void;
  heard(): Promise<void>;
}

const nextMacrotask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export function batchedDeliveries(): DeliveryScheduler {
  const arrivals: (() => Promise<void> | undefined)[] = [];
  let flushing: Promise<void> | undefined;
  const flush = async (): Promise<void> => {
    await nextMacrotask();
    while (arrivals.length > 0) {
      const pulled = arrivals.shift()!();
      if (pulled !== undefined) await Promise.race([pulled, nextMacrotask()]);
    }
    flushing = undefined;
  };
  return {
    arrive(land) {
      arrivals.push(land);
      flushing ??= flush();
    },
    async heard() {
      await nextMacrotask();
      while (flushing !== undefined) await flushing;
    },
  };
}
