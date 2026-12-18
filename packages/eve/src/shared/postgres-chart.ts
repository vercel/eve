export const WORLD_POSTGRES_PACKAGE = "@workflow/world-postgres";

export const WORKFLOW_BACKLOG_PATH = "/internal/workflow";

export const WORKFLOW_ROLE_ENV = "WORKFLOW_ROLE";

export const WORKFLOW_SERVICE_ROLE = "service";

export const WORKFLOW_WORKER_ROLE = "worker";

const WORKFLOW_PRUNE_ROLE = "prune";

export const WORKFLOW_PRUNE_COMMAND = [
  "node",
  `node_modules/${WORLD_POSTGRES_PACKAGE}/bin/prune.js`,
  "--in-cluster",
] as const;

export const WORKFLOW_SHUTDOWN_GRACE_ENV = "WORKFLOW_POSTGRES_SHUTDOWN_GRACE_MS";

const MAX_TIMER_MS = 2 ** 31 - 1;

export type WorkflowRole = typeof WORKFLOW_SERVICE_ROLE | typeof WORKFLOW_WORKER_ROLE;

type Environment = Readonly<Record<string, string | undefined>>;

export function readWorkflowRole(env: Environment = process.env): string | undefined {
  return env[WORKFLOW_ROLE_ENV]?.trim() || undefined;
}

export function resolveWorkflowRole(env: Environment = process.env): WorkflowRole | undefined {
  const role = readWorkflowRole(env);
  if (role === undefined || role === WORKFLOW_SERVICE_ROLE || role === WORKFLOW_WORKER_ROLE) {
    return role;
  }
  if (role === WORKFLOW_PRUNE_ROLE) {
    throw new Error(
      `${WORKFLOW_ROLE_ENV}=${WORKFLOW_PRUNE_ROLE}: eve doesn't run the ${WORLD_POSTGRES_PACKAGE} prune job. ` +
        `Set the chart's versionPinning.prune.command to [${WORKFLOW_PRUNE_COMMAND.join(", ")}].`,
    );
  }
  throw new Error(
    `${WORKFLOW_ROLE_ENV} must be "${WORKFLOW_SERVICE_ROLE}" or "${WORKFLOW_WORKER_ROLE}" for eve, got ${JSON.stringify(role)}.`,
  );
}

export function resolveWorkflowShutdownGraceMs(env: Environment = process.env): number {
  const grace = Number(env[WORKFLOW_SHUTDOWN_GRACE_ENV]?.trim() || 0);
  return Number.isSafeInteger(grace) && grace > 0 ? grace : 0;
}

export function extendByWorkflowShutdownGrace(
  baseMs: number,
  env: Environment = process.env,
): number {
  return Math.min(baseMs + resolveWorkflowShutdownGraceMs(env), MAX_TIMER_MS);
}
