import { describe, expect, it, vi } from "vitest";
import { inMemoryScheduleProvider } from "#schedules/providers/in-memory.js";
import { ScheduleAlreadyExistsError } from "#schedules/subscription.js";
import type { ScheduleProviderContext } from "#schedules/provider-types.js";

const context = (
  operationId: string,
  target: ScheduleProviderContext["target"] = { key: "app" },
): ScheduleProviderContext => ({
  abortSignal: new AbortController().signal,
  collection: "tasks",
  namespace: "namespace",
  operationId,
  target,
});

describe("inMemoryScheduleProvider", () => {
  it("executes manual invocations with unique schedule and occurrence identities", async () => {
    const deliveries: unknown[] = [];
    let now = Date.parse("2026-09-28T12:00:00.000Z");
    const provider = inMemoryScheduleProvider({ now: () => new Date(now++) });
    const deliver = vi.fn(async (delivery: unknown) => {
      deliveries.push(delivery);
    });
    const created = await provider.create(context("create", { key: "app", deliver }), {
      name: "daily",
      expression: { type: "cron", cron: "0 9 * * *" },
      payload: { request: "do work" },
    });
    expect(created.state).toBe("active");
    await provider.invoke(context("invoke-1"), "daily");
    await provider.invoke(context("invoke-2"), "daily");
    expect(deliveries).toHaveLength(2);
    const [first, second] = deliveries as Array<{
      occurrence: { scheduleId: string; executionId: string };
      payload: unknown;
    }>;
    expect(first!.occurrence.scheduleId).not.toContain("daily");
    expect(first!.occurrence.scheduleId).toBe(second!.occurrence.scheduleId);
    expect(first!.occurrence.executionId).not.toBe(second!.occurrence.executionId);
    expect(first!.payload).toEqual({ request: "do work" });
  });

  it("redelivers the same occurrence when its operation is retried", async () => {
    const deliveries: unknown[] = [];
    const provider = inMemoryScheduleProvider();
    const deliver = async (delivery: unknown) => {
      deliveries.push(delivery);
    };
    await provider.create(context("create", { key: "app", deliver }), {
      name: "weekly",
      expression: { type: "cron", cron: "0 9 * * 1" },
      payload: { request: "do work" },
    });
    await provider.invoke(context("invoke-1"), "weekly");
    await provider.invoke(context("invoke-2", { key: "app", deliver }), "weekly");
    await provider.invoke(context("invoke-2", { key: "app", deliver }), "weekly");
    expect(deliveries).toHaveLength(3);
    expect(deliveries[1]).toEqual(deliveries[2]);
  });

  it("does not reuse a schedule ID after deleting and recreating the same name", async () => {
    const provider = inMemoryScheduleProvider();
    const createContext = context("create-1");
    const input = {
      name: "daily",
      expression: { type: "cron" as const, cron: "0 9 * * *" },
      payload: {},
    };
    const first = await provider.create(createContext, input);
    await provider.delete(context("delete"), "daily");
    const recreated = await provider.create(context("create-2"), input);
    expect(recreated.scheduleId).not.toBe(first.scheduleId);
  });

  const oneTimeNow = () => new Date("2026-09-28T12:00:00.000Z");

  it.each([
    { at: "2026-09-28T12:01", timezone: undefined, state: "active" },
    { at: "2026-09-28T12:01", timezone: "UTC", state: "active" },
    { at: "2026-09-28T11:59", timezone: "UTC", state: "completed" },
    { at: "2026-09-28T14:01:00", timezone: "Europe/Berlin", state: "active" },
    { at: "2026-09-28T13:59", timezone: "Europe/Berlin", state: "completed" },
    { at: "2026-09-28T17:31", timezone: "Asia/Kolkata", state: "active" },
    { at: "2026-09-28T17:29", timezone: "Asia/Kolkata", state: "completed" },
  ])(
    "reads one-time $at in $timezone as $state regardless of the process timezone",
    async ({ at, timezone, state }) => {
      const provider = inMemoryScheduleProvider({ now: oneTimeNow });
      const expression =
        timezone === undefined
          ? { type: "single" as const, at }
          : { type: "single" as const, at, timezone };
      const created = await provider.create(context("create"), {
        name: "once",
        expression,
        payload: {},
      });
      expect(created.state).toBe(state);
    },
  );

  it("invokes a one-time schedule due one minute from now", async () => {
    const deliver = vi.fn(async () => {});
    const provider = inMemoryScheduleProvider({ now: oneTimeNow });
    await provider.create(context("create", { key: "app", deliver }), {
      name: "once",
      expression: { type: "single", at: "2026-09-28T12:01", timezone: "UTC" },
      payload: { request: "do work" },
    });
    await provider.invoke(context("invoke"), "once");
    expect(deliver).toHaveBeenCalledOnce();
  });

  it("throws ScheduleAlreadyExistsError when creating a duplicate schedule name", async () => {
    const provider = inMemoryScheduleProvider();
    const input = {
      name: "daily--key-0123456789abcdef0123456789abcdef",
      expression: { type: "cron" as const, cron: "0 9 * * *" },
      payload: {},
    };
    await provider.create(context("create-1"), input);
    await expect(provider.create(context("create-2"), input)).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ScheduleAlreadyExistsError &&
        error.code === "schedule_already_exists" &&
        error.scheduleName === input.name,
    );
  });
});
