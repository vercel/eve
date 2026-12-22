import type { ResolvedScheduleDefinition } from "#compiler/types.js";
import type { ScheduleDefinition } from "#definitions/authoring/schedule.js";
import {
  resolveSessionAgentFromSource,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { flattenAgentConfigExtensions } from "#hosts/runtime/lower-agent-config.js";
import { createScheduleRegistrations } from "#schedules/runtime/register.js";
import { isScheduleCollectionDefinition } from "#shared/schedule-collection-definition.js";
import { readWorkflowFunctionId } from "#shared/workflow-function-id.js";
import { workflowCallbackErrorMessage } from "#shared/workflow-tool-context.js";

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
    if (readWorkflowFunctionId(def.run) !== undefined) {
      throw new Error(`schedules/${name}.ts: ${workflowCallbackErrorMessage("schedule")}`);
    }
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
  readonly agentConfig: RuntimeAgentDefinition;
  readonly agentName?: string;
}): ResolvedScheduleDefinition[] {
  const flat = flattenAgentConfigExtensions(input.agentConfig);
  return resolveSchedulesFromConfig(flat.schedules, input.agentName ?? flat.name ?? "agent");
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
