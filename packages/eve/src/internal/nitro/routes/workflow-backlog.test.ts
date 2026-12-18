import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";

import {
  WORKFLOW_ROLE_ENV,
  WORKFLOW_SERVICE_ROLE,
  WORKFLOW_WORKER_ROLE,
} from "#shared/postgres-chart.js";
import { closeInstalledWorkflowWorld } from "#hosts/workflow/world-lifecycle.js";
import { captureLogRecords } from "#testing/log-records.js";
import { handleWorkflowBacklogRequest, type WorkflowBacklogModules } from "./workflow-backlog.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

function backlogModules(fetch: (request: Request) => Promise<Response | undefined>) {
  const pools: {
    config: unknown;
    end: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
  }[] = [];
  const createBacklogEndpoints = vi.fn<WorkflowBacklogModules["createBacklogEndpoints"]>(() => ({
    fetch,
  }));
  const modules: WorkflowBacklogModules = {
    createBacklogEndpoints,
    Pool: class {
      readonly end = vi.fn(async () => {});
      readonly on = vi.fn();
      readonly config: unknown;
      constructor(config: unknown) {
        this.config = config;
        pools.push(this);
      }
    },
  };
  return { createBacklogEndpoints, modules, pools };
}

const request = () => new Request("http://svc.ns.svc.cluster.local/internal/workflow/backlog/abc");

it.each([undefined, WORKFLOW_WORKER_ROLE])(
  "answers 404 without opening a pool when WORKFLOW_ROLE is %s",
  async (role) => {
    if (role !== undefined) vi.stubEnv(WORKFLOW_ROLE_ENV, role);
    const { modules, pools } = backlogModules(async () => Response.json({ wanted: 1 }));

    const response = await handleWorkflowBacklogRequest(modules, request());

    expect(response.status).toBe(404);
    expect(pools).toEqual([]);
  },
);

it("serves the backlog from one pool on the Postgres world's database and job prefix", async () => {
  vi.stubEnv(WORKFLOW_ROLE_ENV, WORKFLOW_SERVICE_ROLE);
  vi.stubEnv("WORKFLOW_POSTGRES_URL", "postgres://u:p@db:5432/world");
  vi.stubEnv("WORKFLOW_POSTGRES_JOB_PREFIX", "support_");
  const { createBacklogEndpoints, modules, pools } = backlogModules(async (incoming) =>
    Response.json({ path: new URL(incoming.url).pathname }),
  );

  const first = await handleWorkflowBacklogRequest(modules, request());
  await handleWorkflowBacklogRequest(modules, request());

  expect(await first.json()).toEqual({ path: "/internal/workflow/backlog/abc" });
  expect(pools).toHaveLength(1);
  expect(pools[0]!.config).toMatchObject({ connectionString: "postgres://u:p@db:5432/world" });
  expect(pools[0]!.on).toHaveBeenCalledWith("error", expect.any(Function));
  expect(createBacklogEndpoints).toHaveBeenCalledTimes(1);
  expect(createBacklogEndpoints.mock.calls[0]![0]).toMatchObject({
    config: { jobPrefix: "support_" },
    pool: pools[0],
  });
});

it("answers paths the endpoints don't serve with 404 and failed reads with a generic 503", async () => {
  vi.stubEnv(WORKFLOW_ROLE_ENV, WORKFLOW_SERVICE_ROLE);
  const logs = captureLogRecords();
  const unmatched = backlogModules(async () => undefined);
  const failing = backlogModules(async () => {
    throw new Error("connect ECONNREFUSED 10.0.0.5:5432");
  });

  expect((await handleWorkflowBacklogRequest(unmatched.modules, request())).status).toBe(404);
  const failed = await handleWorkflowBacklogRequest(failing.modules, request());

  expect(failed.status).toBe(503);
  expect(await failed.text()).not.toContain("10.0.0.5");
  expect(logs.records.map((record) => record.message)).toContain("workflow backlog request failed");
});

it("listens for errors on every client the pool connects, so a dropped connection doesn't end the process", async () => {
  vi.stubEnv(WORKFLOW_ROLE_ENV, WORKFLOW_SERVICE_ROLE);
  const { modules, pools } = backlogModules(async () => Response.json({ wanted: 0 }));
  await handleWorkflowBacklogRequest(modules, request());

  const onConnect = pools[0]?.on.mock.calls.find(([event]) => event === "connect")?.[1];
  const client = new EventEmitter();
  onConnect(client);

  expect(() => client.emit("error", new Error("terminating connection"))).not.toThrow();
});

it("ends its pool when the server closes the World", async () => {
  vi.stubEnv(WORKFLOW_ROLE_ENV, WORKFLOW_SERVICE_ROLE);
  const { modules, pools } = backlogModules(async () => Response.json({ wanted: 0 }));
  await handleWorkflowBacklogRequest(modules, request());

  await closeInstalledWorkflowWorld();

  expect(pools[0]?.end).toHaveBeenCalledOnce();
});

it("answers 404 instead of failing when WORKFLOW_ROLE holds an unknown value", async () => {
  vi.stubEnv(WORKFLOW_ROLE_ENV, "prune");
  const { modules, pools } = backlogModules(async () => Response.json({ wanted: 1 }));

  const response = await handleWorkflowBacklogRequest(modules, request());

  expect(response.status).toBe(404);
  expect(pools).toEqual([]);
});
