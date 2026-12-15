import { createLogger, logError } from "#context/logging.js";
import { resolveWorkflowRole, WORKFLOW_SERVICE_ROLE } from "#shared/postgres-chart.js";

const log = createLogger("workflow.backlog");

const BACKLOG_POOL_SIZE = 2;
const BACKLOG_CONNECT_TIMEOUT_MS = 10_000;

interface BacklogClient {
  on(event: "error", listener: (error: Error) => void): unknown;
}

interface BacklogPool {
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "connect", listener: (client: BacklogClient) => void): unknown;
}

interface BacklogEndpoints {
  fetch(request: Request): Promise<Response | undefined>;
}

export interface WorkflowBacklogModules {
  readonly createBacklogEndpoints: (options: {
    pool: BacklogPool;
    config: { jobPrefix?: string };
  }) => BacklogEndpoints;
  readonly Pool: new (config: {
    allowExitOnIdle: boolean;
    connectionString?: string;
    connectionTimeoutMillis: number;
    max: number;
  }) => BacklogPool;
}

const endpointsByModules = new WeakMap<WorkflowBacklogModules, BacklogEndpoints>();

function createEndpoints(modules: WorkflowBacklogModules): BacklogEndpoints {
  const pool = new modules.Pool({
    allowExitOnIdle: true,
    connectionString: process.env.WORKFLOW_POSTGRES_URL || process.env.DATABASE_URL || undefined,
    connectionTimeoutMillis: BACKLOG_CONNECT_TIMEOUT_MS,
    max: BACKLOG_POOL_SIZE,
  });
  // pg-pool listens only on idle clients, and an `error` with no listener ends the process,
  // so a connection the server ends mid-query needs a listener on the client too.
  pool.on("connect", (client) =>
    client.on("error", (error) => logError(log, "workflow backlog connection failed", error)),
  );
  pool.on("error", (error) => logError(log, "workflow backlog connection failed", error));
  return modules.createBacklogEndpoints({
    pool,
    config: { jobPrefix: process.env.WORKFLOW_POSTGRES_JOB_PREFIX || undefined },
  });
}

export async function handleWorkflowBacklogRequest(
  modules: WorkflowBacklogModules,
  request: Request,
): Promise<Response> {
  if (resolveWorkflowRole() !== WORKFLOW_SERVICE_ROLE) return new Response(null, { status: 404 });
  let endpoints = endpointsByModules.get(modules);
  if (endpoints === undefined) {
    endpoints = createEndpoints(modules);
    endpointsByModules.set(modules, endpoints);
  }
  try {
    return (await endpoints.fetch(request)) ?? new Response(null, { status: 404 });
  } catch (error) {
    logError(log, "workflow backlog request failed", error);
    return Response.json({ error: "backlog_unavailable" }, { status: 503 });
  }
}
