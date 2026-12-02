import { afterEach, describe, expect, it, vi } from "vitest";

import { ROOT_COMPILED_AGENT_NODE_ID } from "#compiler/manifest.js";
import type { ScheduleRunHandler } from "#public/definitions/schedule.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { captureLogRecords } from "#internal/testing/log-records.js";

const mocks = vi.hoisted(() => ({
  createWorkflowRuntime: vi.fn(),
  getCompiledRuntimeAgentBundle: vi.fn(),
  loadResolvedCompiledScheduleByTaskName: vi.fn(),
  resolveNitroCompiledArtifactsSource: vi.fn(),
}));

vi.mock("#execution/workflow-runtime.js", () => ({
  createWorkflowRuntime: mocks.createWorkflowRuntime,
}));
vi.mock("#runtime/sessions/compiled-agent-cache.js", () => ({
  getCompiledRuntimeAgentBundle: mocks.getCompiledRuntimeAgentBundle,
}));
vi.mock("#runtime/schedules/resolve-schedule.js", () => ({
  loadResolvedCompiledScheduleByTaskName: mocks.loadResolvedCompiledScheduleByTaskName,
}));
vi.mock("#internal/nitro/routes/runtime-artifacts.js", () => ({
  resolveNitroCompiledArtifactsSource: mocks.resolveNitroCompiledArtifactsSource,
}));

import { dispatchScheduleTask, dispatchScheduleTaskFromArtifacts } from "./schedule-task.js";

const ARTIFACTS_SOURCE = {
  appRoot: "/tmp/eve-schedule-task-test",
  kind: "disk",
  moduleMapLoaderPath: "/tmp/eve-schedule-task-test/module-map-loader.js",
  sandboxAppRoot: "/tmp/eve-schedule-task-test",
} satisfies RuntimeCompiledArtifactsSource;

function mockHandlerSchedule(scheduleId: string, run: ScheduleRunHandler): void {
  const sourceId = `schedule:${scheduleId}`;
  mocks.loadResolvedCompiledScheduleByTaskName.mockResolvedValueOnce({
    cron: "0 0 * * *",
    hasRun: true,
    logicalPath: `agent/schedules/${scheduleId}.ts`,
    name: scheduleId,
    sourceId,
    sourceKind: "module",
  });
  mocks.getCompiledRuntimeAgentBundle.mockResolvedValueOnce({
    graph: { root: { channels: [] } },
    moduleMap: {
      nodes: {
        [ROOT_COMPILED_AGENT_NODE_ID]: {
          modules: {
            [sourceId]: {
              default: { cron: "0 0 * * *", run },
            },
          },
        },
      },
    },
  });
  mocks.createWorkflowRuntime.mockReturnValueOnce({});
}

afterEach(() => {
  vi.clearAllMocks();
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

describe("dispatchScheduleTaskFromArtifacts", () => {
  it("logs and rejects when a handler waitUntil promise rejects", async () => {
    const { records } = captureLogRecords();
    const rejection = new Error("SCHEDULE_WAITUNTIL_REJECTED");
    mockHandlerSchedule("reject", async ({ waitUntil }) => {
      waitUntil(Promise.reject(rejection));
    });

    await expect(dispatchScheduleTaskFromArtifacts("reject", ARTIFACTS_SOURCE)).rejects.toBe(
      rejection,
    );

    expect(records).toEqual([
      expect.objectContaining({
        fields: expect.objectContaining({
          error: expect.objectContaining({
            message: expect.stringContaining("SCHEDULE_WAITUNTIL_REJECTED"),
          }),
          scheduleId: "reject",
          taskName: "reject",
        }),
        level: "error",
        message: "schedule background task failed",
        namespace: "schedule.dispatch",
      }),
    ]);
  });

  it("settles sibling and nested waitUntil tasks before aggregating multiple failures", async () => {
    const { records } = captureLogRecords();
    const firstError = new Error("first waitUntil failed");
    const nestedError = new Error("nested waitUntil failed");
    let siblingCompleted = false;

    mockHandlerSchedule("multi-reject", async ({ waitUntil }) => {
      waitUntil(Promise.reject(firstError));
      waitUntil(
        new Promise<void>((resolve) => setTimeout(resolve, 10)).then(() => {
          siblingCompleted = true;
          waitUntil(Promise.reject(nestedError));
        }),
      );
    });

    let caught: unknown;
    try {
      await dispatchScheduleTaskFromArtifacts("multi-reject", ARTIFACTS_SOURCE);
    } catch (error) {
      caught = error;
    }

    expect(siblingCompleted).toBe(true);
    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as AggregateError).errors).toEqual([firstError, nestedError]);
    expect(records).toHaveLength(2);
    expect(records.map((record) => record.fields?.error)).toEqual([
      expect.objectContaining({ message: expect.stringContaining("first waitUntil failed") }),
      expect.objectContaining({ message: expect.stringContaining("nested waitUntil failed") }),
    ]);
  });

  it("returns scheduleId and sessionIds without error logs when waitUntil promises resolve", async () => {
    const { records } = captureLogRecords();
    let completed = false;
    mockHandlerSchedule("ok", async ({ waitUntil }) => {
      waitUntil(
        Promise.resolve().then(() => {
          completed = true;
        }),
      );
    });

    await expect(dispatchScheduleTaskFromArtifacts("ok", ARTIFACTS_SOURCE)).resolves.toEqual({
      scheduleId: "ok",
      sessionIds: [],
    });
    expect(completed).toBe(true);
    expect(records).toEqual([]);
  });
});
