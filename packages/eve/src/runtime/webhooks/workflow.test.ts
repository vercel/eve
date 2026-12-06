import { beforeEach, describe, expect, it, vi } from "vitest";
import { HookConflictError } from "#compiled/@workflow/errors/index.js";

const mocks = vi.hoisted(() => ({
  claimed: new Set<string>(),
  disposed: [] as string[],
  dispatched: [] as string[],
  sleepCalls: [] as number[],
  failIds: new Set<string>(),
}));

vi.mock("#compiled/@workflow/core/index.js", () => ({
  createHook: ({ token }: { token: string }) => ({ token }),
  sleep: async (ms: number) => {
    mocks.sleepCalls.push(ms);
  },
}));

vi.mock("#execution/hook-ownership.js", () => ({
  claimHookOwnership: async (hook: { token: string }) => {
    if (mocks.claimed.has(hook.token)) {
      throw new HookConflictError(hook.token);
    }
    mocks.claimed.add(hook.token);
  },
  disposeHook: async (hook: { token: string }) => {
    mocks.disposed.push(hook.token);
    mocks.claimed.delete(hook.token);
  },
  isHookConflictError: (error: unknown) => HookConflictError.is(error),
}));

vi.mock("#runtime/webhooks/steps.js", () => ({
  dispatchWebhookOccurrenceStep: async (input: { occurrence: { id: string } }) => {
    if (mocks.failIds.has(input.occurrence.id)) {
      throw new Error(`boom:${input.occurrence.id}`);
    }
    mocks.dispatched.push(input.occurrence.id);
  },
}));

import { webhookDeliveryHookToken, webhookDeliveryWorkflow } from "./workflow.js";

describe("webhookDeliveryWorkflow", () => {
  beforeEach(() => {
    mocks.claimed.clear();
    mocks.disposed = [];
    mocks.dispatched = [];
    mocks.sleepCalls = [];
    mocks.failIds.clear();
  });

  const input = {
    source: { kind: "channel" as const, name: "stripe", routePath: "/eve/v1/stripe" },
    occurrences: [
      { id: "evt_1", name: "invoice.paid", data: {} },
      { id: "evt_2", name: "invoice.failed", data: {} },
    ],
    origin: {
      compiledArtifactsSource: { kind: "disk" as const, appRoot: "/virtual/app" },
      deploymentId: "dpl_1",
    },
  };

  it("deduplicates already-claimed occurrences and holds claimed hooks through the dedupe window", async () => {
    const duplicateToken = webhookDeliveryHookToken("channel:stripe:/eve/v1/stripe", "evt_1");
    mocks.claimed.add(duplicateToken);

    await webhookDeliveryWorkflow(input);

    expect(mocks.dispatched).toEqual(["evt_2"]);
    expect(mocks.sleepCalls).toHaveLength(1);
    expect(mocks.disposed).toEqual([
      webhookDeliveryHookToken("channel:stripe:/eve/v1/stripe", "evt_2"),
    ]);
  });

  it("dispatches sibling occurrences even when one item fails and then rethrows", async () => {
    mocks.failIds.add("evt_1");

    await expect(webhookDeliveryWorkflow(input)).rejects.toThrow("boom:evt_1");
    expect(mocks.dispatched).toEqual(["evt_2"]);
    expect(mocks.sleepCalls).toEqual([]);
    expect(mocks.disposed).toHaveLength(2);
  });
});
