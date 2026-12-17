import { afterEach, expect, it, vi } from "vitest";

import { WORKFLOW_ROLE_ENV, WORKFLOW_WORKER_ROLE } from "#shared/postgres-chart.js";
import { captureLogRecords } from "#testing/log-records.js";

const mocks = vi.hoisted(() => ({
  loadResolvedCompiledScheduleByTaskName: vi.fn(),
  resolveNitroCompiledArtifactsSource: vi.fn(),
}));

vi.mock("#schedules/runtime/resolve-schedule.js", () => ({
  loadResolvedCompiledScheduleByTaskName: mocks.loadResolvedCompiledScheduleByTaskName,
}));
vi.mock("#internal/nitro/routes/runtime-artifacts.js", () => ({
  resolveNitroCompiledArtifactsSource: mocks.resolveNitroCompiledArtifactsSource,
}));

import { dispatchScheduleTask } from "./schedule-task.js";

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it("skips disabled schedules before resolving artifacts and logs only the first skipped tick", async () => {
  vi.stubEnv("EVE_SCHEDULES_DISABLED", "1");
  const { records } = captureLogRecords();
  const config = { kind: "production", sandboxScope: "test" } as const;

  await expect(dispatchScheduleTask("heartbeat", config)).resolves.toEqual({
    skipped: "schedules-disabled",
    taskName: "heartbeat",
  });
  await expect(dispatchScheduleTask("digest", config)).resolves.toEqual({
    skipped: "schedules-disabled",
    taskName: "digest",
  });

  expect(mocks.resolveNitroCompiledArtifactsSource).not.toHaveBeenCalled();
  expect(mocks.loadResolvedCompiledScheduleByTaskName).not.toHaveBeenCalled();
  expect(records).toEqual([
    {
      level: "info",
      message:
        'Schedules are disabled in this process (EVE_SCHEDULES_DISABLED); skipping "heartbeat"',
      namespace: "schedule.dispatch",
    },
  ]);
});

it("skips schedules on a worker pod of the Postgres world chart and names the role", async () => {
  vi.resetModules();
  vi.stubEnv(WORKFLOW_ROLE_ENV, WORKFLOW_WORKER_ROLE);
  const { captureLogRecords: captureFreshLogRecords } = await import("#testing/log-records.js");
  const { records } = captureFreshLogRecords();
  const { dispatchScheduleTask: dispatch } = await import("./schedule-task.js");

  await expect(
    dispatch("heartbeat", { kind: "production", sandboxScope: "test" }),
  ).resolves.toEqual({ skipped: "schedules-disabled", taskName: "heartbeat" });

  expect(mocks.loadResolvedCompiledScheduleByTaskName).not.toHaveBeenCalled();
  expect(records.map((record) => record.message)).toEqual([
    `Schedules are disabled in this process (${WORKFLOW_ROLE_ENV}=${WORKFLOW_WORKER_ROLE}); skipping "heartbeat"`,
  ]);
});

function claimPool(won: boolean) {
  const queries: string[] = [];
  const Pool = class {
    on() {}
    async end() {}
    async query(text: string) {
      queries.push(text.startsWith("DO $$") ? "ensure" : "claim");
      return { rows: [{ claimed: won ? 1 : 0 }] };
    }
  };
  return { Pool, queries };
}

it("skips a tick another process claimed before resolving the schedule", async () => {
  vi.useFakeTimers({ now: new Date("2026-12-17T10:05:00.010Z") });
  const { Pool, queries } = claimPool(false);

  await expect(
    dispatchScheduleTask(
      "eve.schedule.digest",
      { kind: "production", sandboxScope: "test" },
      { agent: "ops", cron: "* * * * *", Pool, schedule: "digest" },
    ),
  ).resolves.toEqual({
    skipped: "tick-claimed-elsewhere",
    taskName: "eve.schedule.digest",
    tick: "2026-12-17T10:05:00.000Z",
  });

  expect(queries).toEqual(["ensure", "claim"]);
  expect(mocks.resolveNitroCompiledArtifactsSource).not.toHaveBeenCalled();
  expect(mocks.loadResolvedCompiledScheduleByTaskName).not.toHaveBeenCalled();
  vi.useRealTimers();
});

it("dispatches a tick this process claimed", async () => {
  const { Pool } = claimPool(true);
  mocks.loadResolvedCompiledScheduleByTaskName.mockRejectedValue(new Error("resolved schedule"));

  await expect(
    dispatchScheduleTask(
      "eve.schedule.digest",
      { kind: "production", sandboxScope: "test" },
      { agent: "ops", cron: "* * * * *", Pool, schedule: "digest" },
    ),
  ).rejects.toThrow("resolved schedule");

  expect(mocks.loadResolvedCompiledScheduleByTaskName).toHaveBeenCalledOnce();
});

it("doesn't claim ticks while schedules are disabled", async () => {
  vi.stubEnv("EVE_SCHEDULES_DISABLED", "true");
  const { Pool, queries } = claimPool(true);

  await expect(
    dispatchScheduleTask(
      "eve.schedule.digest",
      { kind: "production", sandboxScope: "test" },
      { agent: "ops", cron: "* * * * *", Pool, schedule: "digest" },
    ),
  ).resolves.toMatchObject({ skipped: "schedules-disabled" });

  expect(queries).toEqual([]);
});
