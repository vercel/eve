import { ScheduleDispatcher } from "#channel/schedule.js";
import { createLogger } from "#context/logging.js";
import { activeSessionRuntime, installedInProcessRuntime } from "#execution/hosts.js";
import {
  resolveSessionAgentFromSource,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import { workflowRuns } from "#hosts/runtime/workflow-host.js";
import { resolveHostArtifactsSource, type HostRouteRuntime } from "#routes/host-route-runtime.js";
import { schedulesDisabledReason } from "#schedules/internal/disabled.js";
import { loadResolvedCompiledScheduleByTaskName } from "#schedules/runtime/resolve-schedule.js";

const log = createLogger("schedule.dispatch");
let loggedSchedulesDisabled = false;

export async function dispatchScheduleTask(
  taskName: string,
  runtime: HostRouteRuntime,
): Promise<
  | { scheduleId: string; sessionIds: readonly string[] }
  | { skipped: "schedules-disabled"; taskName: string }
> {
  const disabledReason = schedulesDisabledReason();
  if (disabledReason !== undefined) {
    if (!loggedSchedulesDisabled) {
      loggedSchedulesDisabled = true;
      log.info(
        `Schedules are disabled in this process (${disabledReason}); skipping "${taskName}"`,
      );
    }
    return { skipped: "schedules-disabled", taskName };
  }

  return await dispatchScheduleTaskFromArtifacts(
    taskName,
    resolveHostArtifactsSource(runtime),
    runtime.data.kind === "production" && runtime.data.host === "world" ? "world" : "workflow",
  );
}

export async function dispatchScheduleTaskFromArtifacts(
  taskName: string,
  compiledArtifactsSource: RuntimeCompiledArtifactsSource,
  host: "workflow" | "world" = "workflow",
): Promise<{ scheduleId: string; sessionIds: readonly string[] }> {
  const schedule = await loadResolvedCompiledScheduleByTaskName(taskName, {
    compiledArtifactsSource,
  });

  const agent = await resolveSessionAgentFromSource({ compiledArtifactsSource });
  const runtime =
    host === "world"
      ? (
          await (await import("#routes/world-runtime.js")).resolveProductionWorldRuntime(
            compiledArtifactsSource,
          )
        ).runtime
      : activeSessionRuntime({
          compiledArtifactsSource,
          createRuntime:
            installedInProcessRuntime() === undefined
              ? await workflowRuns.loadCreateRuntime()
              : undefined,
        });
  const dispatcher = new ScheduleDispatcher({
    runtime,
    channels: agent.channels?.() ?? [],
  });

  const dispatchInput: {
    scheduleId: string;
    run?: typeof schedule.run;
    markdown?: string;
  } = { scheduleId: schedule.name };
  if (schedule.hasRun) {
    if (schedule.run === undefined) {
      throw new Error(`Schedule "${schedule.name}" claims hasRun but has no resolved run handler.`);
    }
    dispatchInput.run = schedule.run;
  }
  if (schedule.markdown !== undefined) {
    dispatchInput.markdown = schedule.markdown;
  }

  const result = await dispatcher.trigger(dispatchInput);

  return {
    scheduleId: schedule.name,
    sessionIds: result.sessions.map((session) => session.sessionId),
  };
}
