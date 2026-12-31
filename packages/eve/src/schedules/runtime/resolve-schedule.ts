import {
  ResolveScheduleError,
  resolveScheduleByTaskNameFromConfig,
  resolveSchedules,
  resolveSchedulesFromConfig,
} from "#agent-config/schedules-config.js";
import type { ResolvedScheduleDefinition } from "#agent-config/types.js";
import {
  resolveSessionAgentFromSource,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import { createScheduleRegistrations } from "#schedules/runtime/register.js";

export { resolveScheduleByTaskNameFromConfig, resolveSchedules, resolveSchedulesFromConfig };

interface LoadResolvedCompiledSchedulesInput {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
}

export async function loadResolvedCompiledSchedules(
  input: LoadResolvedCompiledSchedulesInput,
): Promise<ResolvedScheduleDefinition[]> {
  const agent = await resolveSessionAgentFromSource({
    compiledArtifactsSource: input.compiledArtifactsSource,
  });
  return resolveSchedulesFromConfig(agent.config?.schedules, agent.name ?? agent.id);
}

export async function loadResolvedCompiledScheduleByTaskName(
  taskName: string,
  input: LoadResolvedCompiledSchedulesInput,
): Promise<ResolvedScheduleDefinition> {
  const schedules = await loadResolvedCompiledSchedules(input);
  const scheduleBySourceId = new Map(schedules.map((schedule) => [schedule.sourceId, schedule]));

  for (const registration of createScheduleRegistrations(schedules)) {
    if (registration.taskName === taskName) {
      const schedule = scheduleBySourceId.get(registration.sourceId);
      if (schedule !== undefined) return schedule;
    }
  }

  throw new ResolveScheduleError(
    `No compiled authored schedule is registered for Nitro task "${taskName}".`,
    { taskName },
  );
}
