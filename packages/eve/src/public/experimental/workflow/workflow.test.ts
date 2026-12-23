import { describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  LockConcurrencyTooHighError as SdkLockConcurrencyTooHighError,
  LockFailedError as SdkLockFailedError,
  LockLostError as SdkLockLostError,
  LockWaitlistFullError as SdkLockWaitlistFullError,
  RateLimitMaxWaitError as SdkRateLimitMaxWaitError,
} from "@workflow/errors";
import { activeInProcessWorkflowShim } from "#hosts/in-process-workflow-shim.js";
import { runWithInProcessWorkflowHost } from "#hosts/workflow/tools/in-process-shim.js";
import * as sdk from "#hosts/workflow/runtime/index.js";

import * as lockModule from "../../../hosts/workflow/runtime/lock.ts";
import * as experimentalWorkflow from "../../../hosts/workflow/runtime/rate-limit.ts";

describe("eve/experimental/workflow", () => {
  it("re-exports the SDK rateLimit and RateLimitMaxWaitError values", () => {
    expect(experimentalWorkflow.rateLimit).toBe(sdk.experimental_rateLimit);
    expect(experimentalWorkflow.RateLimitMaxWaitError).toBe(SdkRateLimitMaxWaitError);

    const wouldAcquireAt = new Date("2026-11-24T00:00:00.000Z");
    const error = new experimentalWorkflow.RateLimitMaxWaitError("openai", wouldAcquireAt);
    expect(error).toBeInstanceOf(SdkRateLimitMaxWaitError);
    expect(experimentalWorkflow.RateLimitMaxWaitError.is(error)).toBe(true);
    expect(error.key).toBe("openai");
    expect(error.wouldAcquireAt).toEqual(wouldAcquireAt);
  });

  it("re-exports the SDK lock error values and rejects out-of-context calls before validating options", async () => {
    expect(lockModule.LockWaitlistFullError).toBe(SdkLockWaitlistFullError);
    expect(lockModule.LockLostError).toBe(SdkLockLostError);
    expect(lockModule.LockConcurrencyTooHighError).toBe(SdkLockConcurrencyTooHighError);
    expect(lockModule.LockFailedError).toBe(SdkLockFailedError);

    await expect(
      Reflect.apply(lockModule.lock, undefined, ["$reserved", { allowReservedKey: true }]),
    ).rejects.toThrow("can only be called inside a workflow function");

    const leaseExpiresAt = new Date("2026-12-18T00:00:00.000Z");
    const waitlistError = new lockModule.LockWaitlistFullError("exporter");
    expect(lockModule.LockWaitlistFullError.is(waitlistError)).toBe(true);
    expect(waitlistError.key).toBe("exporter");

    const lostError = new lockModule.LockLostError("exporter", 42, leaseExpiresAt);
    expect(lockModule.LockLostError.is(lostError)).toBe(true);
    expect(lostError.key).toBe("exporter");
    expect(lostError.fencingToken).toBe(42);
    expect(lostError.leaseExpiresAt).toEqual(leaseExpiresAt);
    expect(lostError.reason).toBe("lease_expired");

    const concurrencyError = new lockModule.LockConcurrencyTooHighError("exporter", 500, 100);
    expect(lockModule.LockConcurrencyTooHighError.is(concurrencyError)).toBe(true);
    expect(concurrencyError.concurrency).toBe(500);
    expect(concurrencyError.maxConcurrency).toBe(100);

    const failedError = new lockModule.LockFailedError("exporter", "expired");
    expect(lockModule.LockFailedError.is(failedError)).toBe(true);
    expect(failedError.reason).toBe("expired");
  });

  it("declares signatures the SDK values satisfy without exposing internal options", () => {
    expectTypeOf<ReturnType<typeof sdk.experimental_rateLimit>>().toExtend<
      ReturnType<typeof experimentalWorkflow.rateLimit>
    >();
    expectTypeOf(SdkRateLimitMaxWaitError).toExtend<
      typeof experimentalWorkflow.RateLimitMaxWaitError
    >();
    expectTypeOf<ReturnType<typeof sdk.experimental_lock>>().toExtend<
      ReturnType<typeof lockModule.lock>
    >();
    expectTypeOf(SdkLockWaitlistFullError).toExtend<typeof lockModule.LockWaitlistFullError>();
    expectTypeOf(SdkLockLostError).toExtend<typeof lockModule.LockLostError>();
    expectTypeOf(SdkLockConcurrencyTooHighError).toExtend<
      typeof lockModule.LockConcurrencyTooHighError
    >();
    expectTypeOf(SdkLockFailedError).toExtend<typeof lockModule.LockFailedError>();

    expectTypeOf(experimentalWorkflow.rateLimit).toBeCallableWith({
      key: "openai",
      limit: 60,
      period: "1m",
      maxWait: "30s",
      burst: 10,
    });
    expectTypeOf(experimentalWorkflow.rateLimit).toBeCallableWith({
      key: "openai",
      limit: 10,
      period: 1_000,
      maxWait: 5_000,
    });
    expectTypeOf(lockModule.lock).toBeCallableWith("stripe:acct_1");
    expectTypeOf(lockModule.lock).toBeCallableWith("stripe:acct_1", {
      concurrency: 2,
      lease: "10m",
    });
    expectTypeOf(lockModule.lock).toBeCallableWith("stripe:acct_1", {
      lease: 60_000,
    });

    const checkReservedRejected = () => {
      void experimentalWorkflow.rateLimit({
        key: "openai",
        limit: 1,
        period: "1s",
        // @ts-expect-error Reserved key opt-in is internal to Workflow SDK libraries.
        allowReservedKey: true,
      });
      void lockModule.lock("stripe:acct_1", {
        concurrency: 1,
        // @ts-expect-error Reserved key opt-in is internal to Workflow SDK libraries.
        allowReservedKey: true,
      });
    };
    expect(checkReservedRejected).toBeTypeOf("function");
  });

  it("supports mutual exclusion, concurrency, durations, disposal, reclamation, and validation in the in-process shim", async () => {
    const fakeHost = { runId: () => "wrun_local_test" } as never;
    const key = `in-process-lock-${crypto.randomUUID()}`;
    await runWithInProcessWorkflowHost(fakeHost, async () => {
      await expect(
        Reflect.apply(lockModule.lock, undefined, ["$reserved", { allowReservedKey: true }]),
      ).rejects.toThrow("lock(): unknown option. The options are concurrency and lease.");
      await expect(
        Reflect.apply(sdk.experimental_lock, undefined, ["$reserved", { allowReservedKey: true }]),
      ).rejects.toThrow("lock(): unknown option. The options are concurrency and lease.");
      await expect(lockModule.lock("$internal")).rejects.toThrow("reserved prefix");
      await expect(lockModule.lock("\uD800")).rejects.toThrow("lone surrogate");
      await expect(lockModule.lock(key, { lease: " 5m " })).rejects.toThrow("invalid lease");

      let leaseReads = 0;
      const getterOptions = {
        get lease() {
          leaseReads += 1;
          return "0.1w" as const;
        },
      };
      const weekSlot = await sdk.experimental_lock(`${key}:week`, getterOptions);
      expect(leaseReads).toBe(1);
      await weekSlot.release();

      const first = await lockModule.lock(key, { concurrency: 1, lease: "5 minutes" });
      expect(first.key).toBe(key);
      expect(first.concurrency).toBe(1);
      expect(first.leaseExpiresAt).toBeInstanceOf(Date);

      let secondAcquired = false;
      const secondPromise = lockModule.lock(key, { concurrency: 1, lease: ".5h" }).then((slot) => {
        secondAcquired = true;
        return slot;
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(secondAcquired).toBe(false);

      const firstRelease = await first.release();
      expect(firstRelease).toEqual({ released: true, leaseExpired: false });
      expect(await first.release()).toEqual({ released: true, leaseExpired: false });

      const second = await secondPromise;
      expect(secondAcquired).toBe(true);
      expect(second.fencingToken).toBeGreaterThan(first.fencingToken);
      await second[Symbol.asyncDispose]();

      const [a, b] = await Promise.all([
        lockModule.lock(`${key}:pair`, { concurrency: 2, lease: "1 day" }),
        lockModule.lock(`${key}:pair`, { concurrency: 2, lease: "120 seconds" }),
      ]);
      expect(b.fencingToken).toBeGreaterThan(a.fencingToken);
      await a.release();
      await b.release();
    });

    const leakKey = `in-process-reclaim-${crypto.randomUUID()}`;
    let deadWaiterResolved = false;
    await expect(
      runWithInProcessWorkflowHost({ runId: () => "wrun_failing" } as never, async () => {
        await lockModule.lock(leakKey, { concurrency: 1, lease: "1h" });
        void lockModule.lock(leakKey, { concurrency: 1, lease: "1h" }).then(() => {
          deadWaiterResolved = true;
        });
        throw new Error("workflow aborted before release");
      }),
    ).rejects.toThrow("workflow aborted before release");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deadWaiterResolved).toBe(false);

    await runWithInProcessWorkflowHost({ runId: () => "wrun_next" } as never, async () => {
      const reclaimed = await lockModule.lock(leakKey, { concurrency: 1, lease: "1h" });
      expect(reclaimed.key).toBe(leakKey);
      await reclaimed.release();
    });

    const syncThrowKey = `in-process-sync-throw-${crypto.randomUUID()}`;
    await expect(
      runWithInProcessWorkflowHost({ runId: () => "wrun_sync_throw" } as never, () => {
        void lockModule.lock(syncThrowKey, { concurrency: 1, lease: "1h" });
        throw new Error("sync failure after acquiring lock");
      }),
    ).rejects.toThrow("sync failure after acquiring lock");

    await runWithInProcessWorkflowHost({ runId: () => "wrun_after_sync" } as never, async () => {
      const reclaimed = await lockModule.lock(syncThrowKey, { concurrency: 1, lease: "1h" });
      expect(reclaimed.key).toBe(syncThrowKey);
      await reclaimed.release();
    });
  });

  it("throws LockLostError on subsequent in-process workflow operations after a lock lease expires until released", async () => {
    vi.useFakeTimers();
    const key = `in-process-lease-lost-${crypto.randomUUID()}`;
    const fakeHost = (id: string, onDispose?: () => void) =>
      ({
        createHook: () => ({
          dispose: () => onDispose?.(),
          token: `hook_${id}`,
          [Symbol.asyncIterator]: () => ({ next: async () => ({ done: false, value: "payload" }) }),
        }),
        runId: () => id,
        sleep: async () => {},
      }) as never;
    try {
      let hookDisposedCount = 0;
      await runWithInProcessWorkflowHost(
        fakeHost("wrun_holder", () => {
          hookDisposedCount += 1;
        }),
        async () => {
          const shim = activeInProcessWorkflowShim()!;
          const held = await lockModule.lock(key, { concurrency: 1, lease: "1m" });
          const openHook = shim.createHook();
          const waiterRun = runWithInProcessWorkflowHost(fakeHost("wrun_waiter"), async () => {
            const next = await lockModule.lock(key, { concurrency: 1, lease: "1m" });
            await next.release();
            return next.fencingToken;
          });

          await vi.advanceTimersByTimeAsync(60_000);
          expect(await waiterRun).toBeGreaterThan(held.fencingToken);

          await expect(shim.sleep(10)).rejects.toBeInstanceOf(lockModule.LockLostError);
          await expect(shim.start(async () => "child")).rejects.toBeInstanceOf(
            lockModule.LockLostError,
          );
          await expect(openHook).rejects.toBeInstanceOf(lockModule.LockLostError);
          expect(hookDisposedCount).toBe(0);
          await expect(lockModule.lock(`${key}:other`)).rejects.toMatchObject({
            fencingToken: held.fencingToken,
            key,
            leaseExpiresAt: held.leaseExpiresAt,
            reason: "lease_expired",
          });
          expect(() => shim.createHook()).toThrow(lockModule.LockLostError);

          expect(await held.release()).toEqual({ released: false, leaseExpired: true });
          await expect(openHook).resolves.toBe("payload");
          expect(hookDisposedCount).toBe(1);
          await expect(shim.sleep("1w")).resolves.toBeUndefined();
        },
      );

      const key1 = `in-process-stale-waiter-1-${crypto.randomUUID()}`;
      const key2 = `in-process-stale-waiter-2-${crypto.randomUUID()}`;
      const blockerHold = await new Promise<{
        readonly release: () => Promise<unknown>;
        readonly done: Promise<void>;
      }>((resolveReady) => {
        let releaseBlocker!: () => void;
        const waitForRelease = new Promise<void>((r) => (releaseBlocker = r));
        const done = runWithInProcessWorkflowHost(fakeHost("wrun_blocker"), async () => {
          const slot = await lockModule.lock(key2, { concurrency: 1, lease: "5m" });
          resolveReady({
            release: async () => {
              await slot.release();
              releaseBlocker();
            },
            done,
          });
          await waitForRelease;
        });
      });

      const staleWaiter = runWithInProcessWorkflowHost(fakeHost("wrun_stale_waiter"), async () => {
        await lockModule.lock(key1, { concurrency: 1, lease: "1m" });
        return await lockModule.lock(key2, { concurrency: 1, lease: "1m" });
      });
      await Promise.resolve();
      const healthyWaiter = runWithInProcessWorkflowHost(
        fakeHost("wrun_healthy_waiter"),
        async () => {
          const slot = await lockModule.lock(key2, { concurrency: 1, lease: "1m" });
          await slot.release();
          return slot.fencingToken;
        },
      );

      await vi.advanceTimersByTimeAsync(60_000);
      await blockerHold.release();
      await expect(staleWaiter).rejects.toBeInstanceOf(lockModule.LockLostError);
      expect(await healthyWaiter).toEqual(expect.any(Number));
      await blockerHold.done;

      const lazyKey = `in-process-lazy-expire-${crypto.randomUUID()}`;
      await runWithInProcessWorkflowHost(fakeHost("wrun_lazy_holder"), async () => {
        const slot = await lockModule.lock(lazyKey, { concurrency: 1, lease: "1m" });
        vi.setSystemTime(Date.now() + 60_000);
        await runWithInProcessWorkflowHost(fakeHost("wrun_lazy_next"), async () => {
          const next = await lockModule.lock(lazyKey, { concurrency: 1, lease: "1m" });
          expect(next.fencingToken).toBeGreaterThan(slot.fencingToken);
          await next.release();
        });
        expect(await slot.release()).toEqual({ released: false, leaseExpired: true });
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
