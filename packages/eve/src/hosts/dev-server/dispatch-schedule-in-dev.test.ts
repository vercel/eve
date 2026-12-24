import { beforeEach, describe, expect, it, vi } from "vitest";

import { dispatchScheduleInDev } from "#hosts/dev-server/dispatch-schedule-in-dev.js";
import { developmentHostRouteRuntime, type HostRouteRuntime } from "#routes/host-route-runtime.js";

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

vi.mock("#schedules/runtime/register.js", () => ({
  createScheduleRegistrations: mocks.createScheduleRegistrations,
}));

vi.mock("#schedules/runtime/resolve-schedule.js", () => ({
  loadResolvedCompiledSchedules: mocks.loadResolvedCompiledSchedules,
}));

vi.mock("#routes/schedule-task.js", () => ({
  dispatchScheduleTask: mocks.dispatchScheduleTask,
  dispatchScheduleTaskFromArtifacts: mocks.dispatchScheduleTaskFromArtifacts,
}));

const ROUTE_RUNTIME: HostRouteRuntime = developmentHostRouteRuntime(
  { appRoot: "/app", kind: "development" },
  {
    getAgent: () =>
      ({
        source: mocks.activeGeneration,
      }) as never,
    runtime: {} as never,
  },
);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("dispatchScheduleInDev", () => {
  it("dispatches using the resolved in-process artifacts source without moduleMapLoaderPath", async () => {
    await expect(
      dispatchScheduleInDev({
        runtime: ROUTE_RUNTIME,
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
        runtime: { ...ROUTE_RUNTIME, data: { appRoot: "", kind: "development" } },
        scheduleId: "heartbeat",
      }),
    ).rejects.toThrow('Dev schedule dispatch requires "appRoot" in the artifacts config.');
  });
});
