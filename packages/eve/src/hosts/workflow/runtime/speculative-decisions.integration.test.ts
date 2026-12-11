import { afterEach, describe, expect, it, vi } from "vitest";

import { getWorld, start } from "#hosts/workflow/runtime/runtime.js";
import { speculativeDecisionsWorkflow } from "#testing/workflow-fixtures/speculative-decisions-workflow.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

async function listAllEvents(runId: string) {
  const world = await getWorld();
  const events = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await world.events.list({
      runId,
      pagination: { cursor, limit: 100, sortOrder: "asc" },
      resolveData: "none",
    });
    events.push(...page.data);
    if (!page.hasMore || page.cursor === null) break;
    cursor = page.cursor;
  }
  return events;
}

describe("speculative decisions default", () => {
  it("stamps allowSpeculativeDecisions and workflowVm=node and writes consumedThrough marks across an open hook by default", async () => {
    vi.stubEnv("WORKFLOW_ALLOW_SPECULATIVE_DECISIONS", "");
    const run = await start(speculativeDecisionsWorkflow, [`spec-default-${crypto.randomUUID()}`]);
    await expect(run.returnValue).resolves.toEqual(["one", "two"]);

    const world = await getWorld();
    const record = await world.runs.get(run.runId, { resolveData: "none" });
    expect(record.executionContext).toMatchObject({
      allowSpeculativeDecisions: true,
      workflowVm: "node",
    });

    const events = await listAllEvents(run.runId);
    const hookCreatedIndex = events.findIndex((event) => event.eventType === "hook_created");
    const firstMarkedIndex = events.findIndex((event) => typeof event.consumedThrough === "number");
    expect(hookCreatedIndex).toBeGreaterThanOrEqual(0);
    expect(firstMarkedIndex).toBeGreaterThan(hookCreatedIndex);
  });

  it("stamps allowSpeculativeDecisions=false and writes no consumedThrough marks when WORKFLOW_ALLOW_SPECULATIVE_DECISIONS=0", async () => {
    vi.stubEnv("WORKFLOW_ALLOW_SPECULATIVE_DECISIONS", "0");
    const run = await start(speculativeDecisionsWorkflow, [`spec-off-${crypto.randomUUID()}`]);
    await expect(run.returnValue).resolves.toEqual(["one", "two"]);

    const world = await getWorld();
    const record = await world.runs.get(run.runId, { resolveData: "none" });
    expect(record.executionContext).toMatchObject({
      allowSpeculativeDecisions: false,
    });

    const events = await listAllEvents(run.runId);
    expect(events.some((event) => event.consumedThrough !== undefined)).toBe(false);
  });
});
