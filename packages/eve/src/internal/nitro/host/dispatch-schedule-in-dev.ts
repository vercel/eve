import { ScheduleDispatcher } from "#channel/schedule.js";
import type { DevelopmentNitroArtifactsConfig } from "#internal/nitro/routes/runtime-artifacts.js";
import { resolveNitroCompiledArtifactsSource } from "#internal/nitro/routes/runtime-artifacts.js";
import { createScheduleRegistrations } from "#schedules/runtime/register.js";
import {
  loadResolvedCompiledSchedules,
  resolveSchedulesFromConfig,
} from "#schedules/runtime/resolve-schedule.js";

export interface DispatchScheduleInDevResult {
  readonly scheduleId: string;
  readonly sessionIds: readonly string[];
}

export class UnknownDevScheduleError extends Error {
  readonly availableScheduleIds: readonly string[];
  readonly scheduleId: string;

  constructor(scheduleId: string, availableScheduleIds: readonly string[]) {
    const suffix =
      availableScheduleIds.length === 0
        ? "No schedules are defined in this app."
        : `Available schedules: ${availableScheduleIds.map((id) => `"${id}"`).join(", ")}.`;
    super(`Unknown schedule "${scheduleId}". ${suffix}`);
    this.name = "UnknownDevScheduleError";
    this.scheduleId = scheduleId;
    this.availableScheduleIds = availableScheduleIds;
  }
}

export async function dispatchScheduleInDev(input: {
  readonly artifactsConfig: DevelopmentNitroArtifactsConfig;
  readonly scheduleId: string;
}): Promise<DispatchScheduleInDevResult> {
  if (!input.artifactsConfig.appRoot) {
    throw new Error('Dev schedule dispatch requires "appRoot" in the artifacts config.');
  }

  const inProcess = input.artifactsConfig.inProcess;
  if (inProcess !== undefined && inProcess.getAgent().compiled === undefined) {
    const agent = inProcess.getAgent();
    const schedules = resolveSchedulesFromConfig(agent.config?.schedules, agent.name ?? agent.id);
    const registrations = createScheduleRegistrations(schedules);
    const registration = registrations.find(
      (candidate) => candidate.scheduleId === input.scheduleId,
    );
    if (registration === undefined) {
      throw new UnknownDevScheduleError(
        input.scheduleId,
        registrations.map((candidate) => candidate.scheduleId),
      );
    }
    const schedule = schedules.find((candidate) => candidate.name === registration.scheduleId)!;
    const dispatcher = new ScheduleDispatcher({
      channels: agent.channels?.() ?? [],
      runtime: inProcess.runtime,
    });
    const result = await dispatcher.trigger({
      ...(schedule.markdown !== undefined && { markdown: schedule.markdown }),
      ...(schedule.run !== undefined && { run: schedule.run }),
      scheduleId: schedule.name,
    });
    return {
      scheduleId: schedule.name,
      sessionIds: result.sessions.map((session) => session.sessionId),
    };
  }

  const compiledArtifactsSource = resolveNitroCompiledArtifactsSource(input.artifactsConfig);
  const schedules = await loadResolvedCompiledSchedules({ compiledArtifactsSource });
  const registrations = createScheduleRegistrations(schedules);
  const registration = registrations.find((candidate) => candidate.scheduleId === input.scheduleId);

  if (registration === undefined) {
    throw new UnknownDevScheduleError(
      input.scheduleId,
      registrations.map((candidate) => candidate.scheduleId),
    );
  }

  const { dispatchScheduleTaskFromArtifacts } =
    await import("#internal/nitro/routes/schedule-task.js");
  const result = await dispatchScheduleTaskFromArtifacts(
    registration.taskName,
    compiledArtifactsSource,
  );

  return {
    scheduleId: result.scheduleId,
    sessionIds: [...result.sessionIds],
  };
}
