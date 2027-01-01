import { expect, it } from "vitest";

import {
  lockRejectionWorkflow,
  lockUsingWorkflow,
  lockWorkflow,
} from "#testing/workflow-fixtures/lock-workflow.js";
import { start } from "#hosts/workflow/runtime/runtime.js";

it.each(["node", "quickjs"] as const)(
  "lock from eve/experimental/workflow acquires, fences, and releases a slot on %s",
  async (runtime) => {
    const key = `eve-test-lock-${runtime}-${crypto.randomUUID()}`;
    const first = await start(lockWorkflow, [key], { runtime });
    const result = await first.returnValue;

    expect(result).toEqual({
      key,
      concurrency: 1,
      fencingToken: expect.any(Number),
      leaseExpiresAt: expect.any(Date),
      released: true,
      leaseExpired: false,
    });

    const [a, b] = await Promise.all([
      start(lockUsingWorkflow, [key], { runtime }),
      start(lockUsingWorkflow, [key], { runtime }),
    ]);
    const tokens = await Promise.all([a.returnValue, b.returnValue]);
    expect(tokens[0]).not.toBe(tokens[1]);
    expect(Math.min(...tokens)).toBeGreaterThan(result.fencingToken);

    const reservedKeyRun = await start(lockRejectionWorkflow, ["$eve-internal"], { runtime });
    await expect(reservedKeyRun.returnValue).resolves.toMatchObject({
      name: "RangeError",
      message: expect.stringContaining("reserved prefix"),
    });

    const reservedOptionRun = await start(
      lockRejectionWorkflow,
      ["$eve-internal", { allowReservedKey: true }],
      { runtime },
    );
    await expect(reservedOptionRun.returnValue).resolves.toMatchObject({
      name: "RangeError",
      message: expect.stringContaining("unknown option"),
    });
  },
  60_000,
);
