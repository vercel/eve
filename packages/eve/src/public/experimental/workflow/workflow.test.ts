import { describe, expect, expectTypeOf, it } from "vitest";

import {
  LockConcurrencyTooHighError as SdkLockConcurrencyTooHighError,
  LockFailedError as SdkLockFailedError,
  LockLostError as SdkLockLostError,
  LockWaitlistFullError as SdkLockWaitlistFullError,
  RateLimitMaxWaitError as SdkRateLimitMaxWaitError,
} from "#compiled/@workflow/errors/index.js";
import { runWithInProcessWorkflowHost } from "#hosts/local/workflow-shim.js";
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

  it("re-exports the SDK lock error values and rejects internal options at runtime", async () => {
    expect(lockModule.LockWaitlistFullError).toBe(SdkLockWaitlistFullError);
    expect(lockModule.LockLostError).toBe(SdkLockLostError);
    expect(lockModule.LockConcurrencyTooHighError).toBe(SdkLockConcurrencyTooHighError);
    expect(lockModule.LockFailedError).toBe(SdkLockFailedError);

    await expect(
      Reflect.apply(lockModule.lock, undefined, ["$reserved", { allowReservedKey: true }]),
    ).rejects.toThrow("lock(): unknown option. The options are concurrency and lease.");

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
    expectTypeOf(sdk.experimental_rateLimit).toExtend<typeof experimentalWorkflow.rateLimit>();
    expectTypeOf(SdkRateLimitMaxWaitError).toExtend<
      typeof experimentalWorkflow.RateLimitMaxWaitError
    >();
    expectTypeOf(sdk.experimental_lock).toExtend<typeof lockModule.lock>();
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

  it("supports mutual exclusion, concurrency, disposal, and reserved-key rejection in the in-process shim", async () => {
    const fakeHost = { runId: () => "wrun_local_test" } as never;
    const key = `in-process-lock-${crypto.randomUUID()}`;
    await runWithInProcessWorkflowHost(fakeHost, async () => {
      await expect(lockModule.lock("$internal")).rejects.toThrow("reserved prefix");

      const first = await lockModule.lock(key, { concurrency: 1, lease: "5m" });
      expect(first.key).toBe(key);
      expect(first.concurrency).toBe(1);
      expect(first.leaseExpiresAt).toBeInstanceOf(Date);

      let secondAcquired = false;
      const secondPromise = lockModule.lock(key, { concurrency: 1, lease: "5m" }).then((slot) => {
        secondAcquired = true;
        return slot;
      });
      await Promise.resolve();
      expect(secondAcquired).toBe(false);

      const firstRelease = await first.release();
      expect(firstRelease).toEqual({ released: true, leaseExpired: false });
      expect(await first.release()).toEqual({ released: false, leaseExpired: false });

      const second = await secondPromise;
      expect(secondAcquired).toBe(true);
      expect(second.fencingToken).toBeGreaterThan(first.fencingToken);
      await second[Symbol.asyncDispose]();

      const [a, b] = await Promise.all([
        lockModule.lock(`${key}:pair`, { concurrency: 2, lease: "5m" }),
        lockModule.lock(`${key}:pair`, { concurrency: 2, lease: "5m" }),
      ]);
      expect(b.fencingToken).toBeGreaterThan(a.fencingToken);
      await a.release();
      await b.release();
    });
  });
});
