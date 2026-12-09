import { beforeEach, describe, expect, it, vi } from "vitest";

import { dispatchScheduleInDev } from "#internal/nitro/host/dispatch-schedule-in-dev.js";
import type { DevelopmentNitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";

const mocks = vi.hoisted(() => {
  const activeGeneration = {
    appRoot: "/app",
    kind: "disk" as const,
    moduleMapLoaderPath: "/app/node_modules/eve/module-map-loader.js",
    sandboxAppRoot: "/app",
  };
  return {
    activeGeneration,
    createScheduleRegistrations: vi.fn(() => [
      {
        cron: "0 0 * * *",
        description: "heartbeat",
        logicalPath: "schedules/heartbeat.md",
        scheduleId: "heartbeat",
        sourceId: "schedule:heartbeat",
        taskName: "eve.schedule.heartbeat",
      },
    ]),
    dispatchScheduleTask: vi.fn(),
    dispatchScheduleTaskFromArtifacts: vi.fn(async () => ({
      scheduleId: "heartbeat",
      sessionIds: ["session-1"],
    })),
    loadResolvedCompiledSchedules: vi.fn(async () => []),
  };
});

vi.mock("#runtime/schedules/register.js", () => ({
  createScheduleRegistrations: mocks.createScheduleRegistrations,
}));

vi.mock("#runtime/schedules/resolve-schedule.js", () => ({
  loadResolvedCompiledSchedules: mocks.loadResolvedCompiledSchedules,
}));

vi.mock("#internal/nitro/routes/schedule-task.js", () => ({
  dispatchScheduleTask: mocks.dispatchScheduleTask,
  dispatchScheduleTaskFromArtifacts: mocks.dispatchScheduleTaskFromArtifacts,
}));

const ARTIFACTS_CONFIG: DevelopmentNitroArtifactsConfig = {
  appRoot: "/app",
  inProcess: {
    getAgent: () =>
      ({
        compiled: {
          compiledArtifactsSource: mocks.activeGeneration,
        },
      }) as never,
    runtime: {} as never,
  },
  kind: "development",
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("dispatchScheduleInDev", () => {
  it("dispatches using the resolved in-process artifacts source without moduleMapLoaderPath", async () => {
    await expect(
      dispatchScheduleInDev({
        artifactsConfig: ARTIFACTS_CONFIG,
        scheduleId: "heartbeat",
      }),
    ).resolves.toEqual({
      scheduleId: "heartbeat",
      sessionIds: ["session-1"],
    });

    expect(mocks.loadResolvedCompiledSchedules).toHaveBeenCalledWith({
      compiledArtifactsSource: mocks.activeGeneration,
    });
    expect(mocks.dispatchScheduleTaskFromArtifacts).toHaveBeenCalledWith(
      "eve.schedule.heartbeat",
      mocks.activeGeneration,
    );
    expect(mocks.dispatchScheduleTask).not.toHaveBeenCalled();
  });

  it("rejects artifacts configs missing appRoot", async () => {
    await expect(
      dispatchScheduleInDev({
        artifactsConfig: { ...ARTIFACTS_CONFIG, appRoot: "" },
        scheduleId: "heartbeat",
      }),
    ).rejects.toThrow('Dev schedule dispatch requires "appRoot" in the artifacts config.');
  });
});
