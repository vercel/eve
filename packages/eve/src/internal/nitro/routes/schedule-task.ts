import { expectScheduleRun, ScheduleDispatcher } from "#channel/schedule.js";
import { createWorkflowRuntime } from "#execution/workflow-runtime.js";
import { loadResolvedModuleExport } from "#runtime/resolve-helpers.js";
import { loadResolvedCompiledScheduleByTaskName } from "#runtime/schedules/resolve-schedule.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import type { NitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";
import { resolveNitroCompiledArtifactsSource } from "#internal/nitro/routes/runtime-artifacts.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { createLogger, logError } from "#internal/logging.js";
import { areSchedulesDisabled, EVE_SCHEDULES_DISABLED_ENV } from "#internal/schedules/disabled.js";

const log = createLogger("schedule.dispatch");
let loggedSchedulesDisabled = false;

export async function dispatchScheduleTask(
  taskName: string,
  config: NitroArtifactsConfig,
): Promise<
  | { scheduleId: string; sessionIds: readonly string[] }
  | { skipped: "schedules-disabled"; taskName: string }
> {
  if (areSchedulesDisabled()) {
    if (!loggedSchedulesDisabled) {
      loggedSchedulesDisabled = true;
      log.info(
        `Schedules are disabled in this process (${EVE_SCHEDULES_DISABLED_ENV}); skipping "${taskName}"`,
      );
    }
    return { skipped: "schedules-disabled", taskName };
  }

  return await dispatchScheduleTaskFromArtifacts(
    taskName,
    resolveNitroCompiledArtifactsSource(config),
  );
}

export async function dispatchScheduleTaskFromArtifacts(
  taskName: string,
  compiledArtifactsSource: RuntimeCompiledArtifactsSource,
): Promise<{ scheduleId: string; sessionIds: readonly string[] }> {
  const schedule = await loadResolvedCompiledScheduleByTaskName(taskName, {
    compiledArtifactsSource,
  });

  const bundle = await getCompiledRuntimeAgentBundle({ compiledArtifactsSource });
  const runtime = createWorkflowRuntime({ compiledArtifactsSource });
  const dispatcher = new ScheduleDispatcher({
    runtime,
    channels: bundle.graph.root.channels,
  });

  const dispatchInput: {
    scheduleId: string;
    run?: Awaited<ReturnType<typeof loadScheduleRun>>;
    markdown?: string;
  } = { scheduleId: schedule.name };
  if (schedule.hasRun) {
    dispatchInput.run = await loadScheduleRun(schedule, bundle.moduleMap);
  }
  if (schedule.markdown !== undefined) {
    dispatchInput.markdown = schedule.markdown;
  }

  const result = await dispatcher.trigger(dispatchInput);

  let settledCount = 0;
  const rejections: unknown[] = [];
  while (settledCount < result.waitUntilTasks.length) {
    const batch = result.waitUntilTasks.slice(settledCount);
    settledCount = result.waitUntilTasks.length;
    const outcomes = await Promise.allSettled(batch);
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") {
        rejections.push(outcome.reason);
        logError(log, "schedule background task failed", outcome.reason, {
          scheduleId: schedule.name,
          taskName,
        });
      }
    }
  }

  if (rejections.length === 1) {
    throw rejections[0];
  }
  if (rejections.length > 1) {
    throw new AggregateError(
      rejections,
      `Schedule "${schedule.name}" had ${rejections.length} failed waitUntil tasks.`,
    );
  }

  return {
    scheduleId: schedule.name,
    sessionIds: result.sessions.map((session) => session.sessionId),
  };
}

async function loadScheduleRun(
  schedule: Awaited<ReturnType<typeof loadResolvedCompiledScheduleByTaskName>>,
  moduleMap: Awaited<ReturnType<typeof getCompiledRuntimeAgentBundle>>["moduleMap"],
) {
  if (schedule.sourceKind !== "module") {
    throw new Error(
      `Schedule "${schedule.name}" claims hasRun but is not a module-backed schedule.`,
    );
  }
  const moduleSchedule = schedule as Extract<typeof schedule, { sourceKind: "module" }>;
  const exportValue = await loadResolvedModuleExport({
    definition: {
      exportName: moduleSchedule.exportName,
      logicalPath: moduleSchedule.logicalPath,
      sourceId: moduleSchedule.sourceId,
    },
    kindLabel: "schedule",
    moduleMap,
    nodeId: undefined,
  });
  return expectScheduleRun(exportValue, moduleSchedule.logicalPath, moduleSchedule.exportName);
}
