// @linux-only: coordination admission on Workflow
import { describe, expect, it, vi } from "vitest";
import { workflowEntry } from "#hosts/workflow/session/entry.js";
import {
  sessionTimeoutWorkflowReference,
  workflowToolRunWorkflowReference,
} from "#hosts/workflow/runtime/workflow-references.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { buildSerializedContext, captureEvents } from "#testing/entry-test-helpers.js";
import { deployServiceWorkflow } from "#testing/workflow-tool-fixtures.js";
import { startSessionOwner } from "#testing/workflow-test-helpers.js";
import { getWorld } from "#hosts/workflow/runtime/runtime.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

describe("workflow tool dispatch", () => {
  it("propagates zero retention to workflow tool and session timeout runs and purges their payloads on end", async () => {
    const runtime = await createTestRuntime({
      agent: { name: "zero-retention-child-runs" },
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
      const beforeTimeout = await listRunIds(sessionTimeoutWorkflowReference.workflowId);

      await runUntilSessionEnds('Run deploy_service with service "api"', { retention: 0 });

      const world = await getWorld();
      const toolRuns = [...(await listRunIds(workflowToolRunWorkflowReference.workflowId))].filter(
        (id) => !beforeTool.has(id),
      );
      const timeoutRuns = [
        ...(await listRunIds(sessionTimeoutWorkflowReference.workflowId)),
      ].filter((id) => !beforeTimeout.has(id));
      expect(toolRuns).toHaveLength(1);
      expect(timeoutRuns).toHaveLength(1);

      for (const runId of [...toolRuns, ...timeoutRuns]) {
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
      agent: { name: "task-dispatch-sandbox-cleanup" },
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

async function runUntilSessionEnds(
  message: string,
  options?: { readonly retention?: 0 | "default" },
): Promise<string> {
  const run = await startSessionOwner(workflowEntry, [
    {
      kind: "initial",
      ownerDeploymentId: "dpl_inline",
      input: { message },
      ...(options?.retention !== undefined && { retention: options.retention }),
      serializedContext: buildSerializedContext({ channelKind: "http" }),
      sessionTimeoutMs: 25,
    },
  ]);
  const stream = captureEvents(run);
  try {
    await stream.nextUntil("session completion", (event) => event.type === "session.ended");
    await run.returnValue;
    return run.runId;
  } finally {
    stream.dispose();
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
