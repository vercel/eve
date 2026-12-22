import type { RuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import type { ResolvedAgentGraphBundle } from "#compiler/resolve/graph.js";
import { createScheduleRegistrations } from "#schedules/runtime/register.js";
import { getCompiledRuntimeAgentBundle } from "#execution/session/compiled-agent-cache.js";
import type { ResolvedScheduleDefinition } from "#compiler/types.js";

interface LoadResolvedCompiledSchedulesInput {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
}

class ResolveScheduleError extends Error {
  readonly taskName?: string;

  constructor(message: string, input: { taskName?: string } = {}) {
    super(message);
    this.name = "ResolveScheduleError";
    if (input.taskName !== undefined) this.taskName = input.taskName;
  }
}

export function resolveSchedules(input: {
  readonly graph: ResolvedAgentGraphBundle;
}): ResolvedScheduleDefinition[] {
  return [...(input.graph.root.agent.schedules ?? [])];
}

export async function loadResolvedCompiledSchedules(
  input: LoadResolvedCompiledSchedulesInput,
): Promise<ResolvedScheduleDefinition[]> {
  const bundle = await getCompiledRuntimeAgentBundle({
    compiledArtifactsSource: input.compiledArtifactsSource,
  });
  return [...(bundle.resolvedAgent.schedules ?? [])];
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
