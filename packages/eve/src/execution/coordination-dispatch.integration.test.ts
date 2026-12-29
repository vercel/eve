// @linux-only: coordination admission on WorldActor
import { describe, expect, it, vi } from "vitest";
import { defineAgent } from "#definitions/authoring/agent.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { getWorld } from "#hosts/workflow/runtime/runtime.js";
import { workflowToolRunWorkflowReference } from "#hosts/workflow/runtime/workflow-references.js";
import { createDualHostedRuntime } from "#hosts/world/hosted-runtime.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { captureSessionEvents } from "#testing/events.js";
import { deployServiceWorkflow } from "#testing/workflow-tool-fixtures.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

describe("workflow tool dispatch", () => {
  it("propagates zero retention to workflow tool runs and purges their payloads on end", async () => {
    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          experimental: { workflow: { retention: 0 } },
          model: "openai/gpt-5.4",
        }),
        limits: { sessionTimeoutMs: 25 },
        name: "zero-retention-child-runs",
      },
      tools: {
        deploy_service: defineWorkflowTool({
          description: "Deploy a service.",
          inputSchema: {
            type: "object",
            properties: { service: { type: "string" } },
            required: ["service"],
          },
          execute: deployServiceWorkflow,
        }),
      },
    });

    await runtime.run(async () => {
      const beforeTool = await listRunIds(workflowToolRunWorkflowReference.workflowId);

      await runUntilSessionEnds('Run deploy_service with service "api"');

      const world = await getWorld();
      const toolRuns = [...(await listRunIds(workflowToolRunWorkflowReference.workflowId))].filter(
        (id) => !beforeTool.has(id),
      );
      expect(toolRuns).toHaveLength(1);

      for (const runId of toolRuns) {
        await vi.waitFor(async () => {
          const run = await world.runs.get(runId, { resolveData: "all" });
          expect(run.status).toBe("completed");
          expect(run.attributes?.["$retention"]).toBe("0");
          expect(run.input).toBeUndefined();
        });
      }
    });
  }, 60_000);

  it("cleans up the sandbox key of a session that started a run, though it never opened a sandbox", async () => {
    const runtime = await createTestRuntime({
      agent: { limits: { sessionTimeoutMs: 25 }, name: "task-dispatch-sandbox-cleanup" },
      tools: {
        deploy_service: defineWorkflowTool({
          description: "Deploy a service.",
          inputSchema: {
            type: "object",
            properties: { service: { type: "string" } },
            required: ["service"],
          },
          task: deployServiceWorkflow,
        }),
      },
    });

    await runtime.run(async () => {
      const dispatching = await runUntilSessionEnds('Run deploy_service with service "api"');
      const plain = await runUntilSessionEnds("hello there");

      expect(runtime.sandboxCleanups).toEqual([dispatching, plain]);
    });
  }, 60_000);
});

async function runUntilSessionEnds(message: string): Promise<string> {
  const hosted = createDualHostedRuntime({
    compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
  });
  try {
    const handle = await hosted.createSession({
      adapter: { kind: "http" },
      auth: null,
      input: { message },
    });
    const stream = captureSessionEvents(handle.events);
    try {
      await stream.nextTurn();
      await hosted.dispatchSession({
        command: { deliveryId: "reset-1", kind: "reset" },
        sessionId: handle.sessionId,
      });
      await stream.nextUntil((event) => event.type === "session.ended");
      return handle.sessionId;
    } finally {
      stream.dispose();
    }
  } finally {
    await hosted.close();
  }
}

async function listRunIds(workflowName: string): Promise<Set<string>> {
  const world = await getWorld();
  const ids = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await world.runs.list({
      pagination: { cursor, limit: 100 },
      resolveData: "none",
      workflowName,
    });
    for (const run of page.data) ids.add(run.runId);
    cursor = page.hasMore ? (page.cursor ?? undefined) : undefined;
  } while (cursor !== undefined);
  return ids;
}
