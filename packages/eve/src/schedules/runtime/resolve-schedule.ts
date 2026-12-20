import { isScheduleCollectionDefinition } from "#shared/schedule-collection-definition.js";
import type { ScheduleDefinition } from "#definitions/authoring/schedule.js";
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

export function resolveSchedulesFromConfig(
  schedules: Readonly<Record<string, unknown>> | undefined,
  agentName = "agent",
): ResolvedScheduleDefinition[] {
  if (schedules === undefined) return [];
  const resolved: ResolvedScheduleDefinition[] = [];
  for (const [name, entry] of Object.entries(schedules)) {
    if (entry === null || typeof entry !== "object" || isScheduleCollectionDefinition(entry)) {
      continue;
    }
    const def = entry as ScheduleDefinition;
    if (typeof def.cron !== "string") continue;
    resolved.push({
      cron: def.cron,
      exportName: "default",
      hasRun: typeof def.run === "function",
      logicalPath: `schedules/${name}.ts`,
      ...(typeof def.content === "string" && { markdown: def.content }),
      name,
      ...(typeof def.run === "function" && { run: def.run }),
      sourceId: `inline:${agentName}:schedule:${name}`,
      sourceKind: "module",
      ...(def.timezone !== undefined && { timezone: def.timezone }),
    });
  }
  return resolved;
}

export function resolveScheduleByTaskNameFromConfig(
  taskName: string,
  schedules: Readonly<Record<string, unknown>> | undefined,
  agentName = "agent",
): ResolvedScheduleDefinition {
  const resolved = resolveSchedulesFromConfig(schedules, agentName);
  const byName = new Map(resolved.map((schedule) => [schedule.name, schedule]));
  const direct = byName.get(taskName);
  if (direct !== undefined) return direct;
  const bySourceId = new Map(resolved.map((schedule) => [schedule.sourceId, schedule]));
  for (const registration of createScheduleRegistrations(resolved)) {
    if (registration.taskName === taskName) {
      const schedule = bySourceId.get(registration.sourceId);
      if (schedule !== undefined) return schedule;
    }
  }
  throw new ResolveScheduleError(`No authored schedule is registered for "${taskName}".`, {
    taskName,
  });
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
