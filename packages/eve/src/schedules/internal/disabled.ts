import {
  readWorkflowRole,
  WORKFLOW_ROLE_ENV,
  WORKFLOW_WORKER_ROLE,
} from "#shared/postgres-chart.js";

export const EVE_SCHEDULES_DISABLED_ENV = "EVE_SCHEDULES_DISABLED";

type Environment = Readonly<Record<string, string | undefined>>;

export function schedulesDisabledReason(env: Environment = process.env): string | undefined {
  const value = env[EVE_SCHEDULES_DISABLED_ENV]?.toLowerCase();
  if (value === "1" || value === "true") return EVE_SCHEDULES_DISABLED_ENV;
  if (readWorkflowRole(env) === WORKFLOW_WORKER_ROLE) {
    return `${WORKFLOW_ROLE_ENV}=${WORKFLOW_WORKER_ROLE}`;
  }
  return undefined;
}

export function areSchedulesDisabled(env: Environment = process.env): boolean {
  return schedulesDisabledReason(env) !== undefined;
}
