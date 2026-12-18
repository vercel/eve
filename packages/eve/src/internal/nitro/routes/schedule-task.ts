import { ScheduleDispatcher } from "#channel/schedule.js";
import { activeSessionRuntime } from "#execution/hosts.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime.js";
import { createLogger } from "#context/logging.js";
import {
  resolveNitroCompiledArtifactsSource,
  type NitroArtifactsConfig,
} from "#internal/nitro/routes/runtime-artifacts.js";
import { schedulesDisabledReason } from "#schedules/internal/disabled.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { loadResolvedCompiledScheduleByTaskName } from "#schedules/runtime/resolve-schedule.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import {
  claimScheduleTick,
  type ScheduleTickClaim,
} from "#internal/nitro/routes/schedule-tick-claim.js";

const log = createLogger("schedule.dispatch");
let loggedSchedulesDisabled = false;

export async function dispatchScheduleTask(
  taskName: string,
  config: NitroArtifactsConfig,
  tickClaim?: ScheduleTickClaim,
): Promise<
  | { scheduleId: string; sessionIds: readonly string[] }
  | { skipped: "schedules-disabled"; taskName: string }
  | { skipped: "tick-claimed-elsewhere"; taskName: string; tick: string }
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

  if (tickClaim !== undefined) {
    const { claimed, tick } = await claimScheduleTick(tickClaim);
    if (!claimed) {
      log.debug(
        `Another process claimed the ${tick.toISOString()} tick of "${tickClaim.schedule}"`,
      );
      return { skipped: "tick-claimed-elsewhere", taskName, tick: tick.toISOString() };
    }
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
  const runtime = activeSessionRuntime({
    compiledArtifactsSource,
    createRuntime: createWorkflowRuntime,
  });
  const dispatcher = new ScheduleDispatcher({
    runtime,
    channels: bundle.graph.root.channels,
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
