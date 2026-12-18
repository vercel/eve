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
