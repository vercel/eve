import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { HeldQueueMessage, QueueHandler, World } from "#compiled/@workflow/world/index.js";
import { buildApplication } from "#internal/nitro/host/build-application.js";
import { useTemporaryAppRoots } from "#internal/testing/use-temporary-app-roots.js";
import { getRun, getWorld, setWorld } from "#internal/workflow/runtime.js";

interface HostedServer {
  fetch(
    request: Request,
    context: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<Response>;
}

const createAppRoot = useTemporaryAppRoots();
const requestContextKey = Symbol.for("@vercel/request-context");

afterEach(() => vi.unstubAllEnvs());

describe("inline Workflow delivery", () => {
  it("runs one delivery in the caller bundle, queues siblings and children, and supports runtime opt-out", async () => {
    const { appRoot } = await createAppRoot("eve-inline-workflow-", {
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          'export default defineAgent({ model: "openai/gpt-5.4-mini", experimental: { workflow: { world: "local" } } });',
        ].join("\n"),
        "agent/instructions.md": "Reply briefly.\n",
        "agent/tools/probe.ts": [
          'import { defineWorkflowTool } from "eve/tools";',
          'import { run } from "../../lib/run";',
          'export default defineWorkflowTool({ description: "Run the probe", inputSchema: {}, execute: run });',
        ].join("\n"),
        "agent/channels/probe.ts": [
          'import { defineChannel, GET } from "eve/channels";',
          'import { start } from "eve/workflow/api";',
          'import { run } from "../../lib/run";',
          'export default defineChannel({ routes: [GET("/inline-probe", async () => {',
          "  const runs = await Promise.all([start(run), start(run)]);",
          "  return Response.json(runs.map(({ runId }) => runId));",
          "})] });",
        ].join("\n"),
        "lib/run.ts": [
          'import { mark } from "./step";',
          'export async function run() { "use workflow"; return mark(); }',
          'export async function child() { "use workflow"; return "child"; }',
        ].join("\n"),
        "lib/step.ts": [
          'import { start } from "eve/workflow/api";',
          'import { child } from "./run";',
          'export async function mark() { "use step"; return { marker: "eve-inline", childRunId: (await start(child)).runId }; }',
        ].join("\n"),
      },
    });

    vi.stubEnv("WORKFLOW_INLINE_DELIVERY", "1");
    vi.stubEnv("WORKFLOW_LOCAL_DATA_DIR", join(appRoot, ".workflow-data"));
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "");
    const outputDir = await buildApplication(appRoot, { skipSandboxPrewarm: true });
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_eve_inline_workflow");
    const server = (
      (await import(
        pathToFileURL(join(outputDir, "functions", "__server.func", "index.mjs")).href
      )) as { default: HostedServer }
    ).default;
    await server.fetch(new Request("https://example.com/eve/v1/health"), { waitUntil() {} });
    const baseWorld = await getWorld();
    const calls: { runId: string; held: boolean }[] = [];
    const consumed: Promise<void>[] = [];
    const waiting: Promise<unknown>[] = [];
    let requestContext: { waitUntil(promise: Promise<unknown>): void } | undefined;
    const globals = globalThis as Record<symbol, unknown>;
    const previousContext = globals[requestContextKey];
    const holdWorld: World = {
      ...baseWorld,
      capabilities: { ...baseWorld.capabilities, experimental_queueHold: true },
      async queue(name, message, options) {
        const runId = (message as { runId: string }).runId;
        const held = options?.experimental_hold !== undefined;
        calls.push({ runId, held });
        const messageId = `msg_inline_${calls.length}` as HeldQueueMessage["messageId"];
        return {
          messageId,
          ...(held && {
            experimental_hold: {
              status: "held" as const,
              messageId,
              leaseExpiresAt: new Date(Date.now() + 30_000),
              consume(handler: QueueHandler) {
                const pending = Promise.resolve().then(async () => {
                  await handler(message, {
                    queueName: name,
                    messageId,
                    attempt: 1,
                    deliveryCount: 1,
                    requestId: "eve-inline-request",
                    invocationStartedAt: Date.now(),
                  });
                });
                consumed.push(pending);
                return pending;
              },
              async release() {},
            },
          }),
        };
      },
    };
    setWorld(holdWorld);
    globals[requestContextKey] = { get: () => requestContext };
    const send = () => {
      requestContext = { waitUntil: (promise) => waiting.push(promise) };
      return server.fetch(new Request("https://example.com/inline-probe"), requestContext);
    };

    try {
      const response = await send();
      expect(response.status).toBe(200);
      const runIds = (await response.json()) as string[];
      expect(runIds).toHaveLength(2);
      const held = calls.filter((call) => call.held);
      expect(held).toHaveLength(1);
      expect(runIds).toContain(held[0]!.runId);
      await Promise.all(consumed);
      await Promise.all(waiting);
      const result = await getRun<{ marker: string; childRunId: string }>(held[0]!.runId)
        .returnValue;
      expect(result.marker).toBe("eve-inline");
      expect(calls.find((call) => call.runId === result.childRunId)?.held).toBe(false);
      expect(calls).toHaveLength(3);

      vi.stubEnv("WORKFLOW_INLINE_DELIVERY", "0");
      const optedOut = await send();
      expect(optedOut.status).toBe(200);
      expect(await optedOut.json()).toHaveLength(2);
      expect(calls.slice(3).map((call) => call.held)).toEqual([false, false]);
    } finally {
      globals[requestContextKey] = previousContext;
      setWorld(baseWorld);
      await baseWorld.close?.();
    }
  }, 120_000);
});
