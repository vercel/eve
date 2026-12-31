// @linux-only: offered cross-deployment handoff on Workflow; compiled from memory
import { afterEach, describe, expect, it, vi } from "vitest";
import { startHookId, type World } from "@workflow/world";

import { defineHook } from "#definitions/authoring/hook.js";
import {
  EVE_HANDOFF_OFFER_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { getRun, getWorld, resumeHook, start } from "#hosts/workflow/runtime/runtime.js";
import { workflowEntryReference } from "#hosts/workflow/runtime/workflow-references.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime/workflow-runtime.js";
import { workflowEntry } from "#hosts/workflow/session/entry.js";
import { handoffOfferStreamName } from "#hosts/workflow/session/handoff-offer.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { buildSerializedContext, handoffFollowUp } from "#testing/entry-test-helpers.js";
import { captureTurnEvents } from "#testing/events.js";
import { waitForParkedTurnStep } from "#testing/session-test-helpers.js";
import { waitForHookOwner } from "#testing/workflow-test-helpers.js";

vi.setConfig({ testTimeout: 60_000 });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const OLD_DEPLOYMENT_ID = "dpl_old";

async function installOfferedTakeoverWorld(
  oldRunIds: ReadonlySet<string>,
): Promise<{ readonly newDeploymentId: string; readonly world: World }> {
  const world = await getWorld();
  const newDeploymentId = (await world.getDeploymentId()).trim();
  vi.stubEnv("VERCEL_DEPLOYMENT_ID", newDeploymentId);
  const baseCapabilities = world.capabilities;
  Object.defineProperty(world, "capabilities", {
    configurable: true,
    value: {
      ...baseCapabilities,
      deploymentAffinity: true,
      resolvedHookResume: true,
    },
  });
  const origGetByToken = world.hooks.getByToken.bind(world.hooks);
  vi.spyOn(world.hooks, "getByToken").mockImplementation(async (token, params) => {
    const hook = await origGetByToken(token, params);
    const deploymentId = oldRunIds.has(hook.runId) ? OLD_DEPLOYMENT_ID : newDeploymentId;
    return {
      ...hook,
      resumeContext: {
        ...hook.resumeContext,
        deploymentId,
        workflowName: hook.resumeContext?.workflowName ?? workflowEntryReference.workflowId,
      },
    };
  });
  return { newDeploymentId, world };
}

async function startInitialOwner(input: {
  readonly continuationToken?: string;
  readonly message: string;
  readonly offerAttribute?: boolean;
  readonly offersSupported?: boolean;
}) {
  const attributes: Record<string, string> = {
    [EVE_VERSION_ATTRIBUTE]: resolveInstalledPackageInfo().version,
  };
  if (input.offerAttribute !== false) {
    attributes[EVE_HANDOFF_OFFER_ATTRIBUTE] = "1";
  }
  return await start(
    workflowEntry,
    [
      {
        input: { message: input.message },
        kind: "initial",
        ...(input.offersSupported !== false && { offersSupported: true }),
        ownerDeploymentId: OLD_DEPLOYMENT_ID,
        serializedContext: buildSerializedContext({
          acceptedDeploymentId: OLD_DEPLOYMENT_ID,
          channelKind: "http",
          ...(input.continuationToken !== undefined && {
            continuationToken: input.continuationToken,
          }),
        }),
        sessionTimeoutMs: false,
      },
    ],
    { allowReservedAttributes: true, attributes },
  );
}

async function waitForOfferPublished(world: World, runId: string, minCount = 1): Promise<void> {
  const streamName = handoffOfferStreamName(runId);
  await vi.waitFor(
    async () => {
      const steps = await world.steps.list({ runId });
      const completed = steps.data.filter(
        (step) =>
          step.stepName.endsWith("//publishHandoffOfferStep") && step.status === "completed",
      );
      expect(completed.length).toBeGreaterThanOrEqual(minCount);
      const info = await world.streams.getInfo?.(runId, streamName);
      if (info !== undefined) expect(info.tailIndex).toBeGreaterThanOrEqual(minCount - 1);
    },
    { timeout: 15_000 },
  );
}

function isStartHookRunCreated(event: {
  readonly eventData?: unknown;
  readonly eventType: string;
}): boolean {
  return (
    event.eventType === "run_created" &&
    typeof event.eventData === "object" &&
    event.eventData !== null &&
    "startHook" in event.eventData
  );
}

function contentText(
  events: readonly { readonly type: string; readonly data?: unknown }[],
): string {
  const completed = events.find((event) => event.type === "content.completed");
  const data = completed?.data as { readonly value?: string } | undefined;
  return data?.value ?? "";
}

describe("offered cross-deployment handoff", () => {
  it.each([
    { continuationToken: undefined, label: "single-hook session ID" },
    { continuationToken: "http:offered-alias-1", label: "two-hook continuation alias" },
  ])(
    "takes over on D_new without prepareSuccessorStep or claimHandoffLease ($label)",
    async ({ continuationToken }) => {
      const runtime = await createTestRuntime({ agent: { name: "offered-golden-path" } });
      await runtime.run(async () => {
        const anchor = await startInitialOwner({
          continuationToken,
          message: "Alice starts Turn 1 on D_old.",
        });
        const oldRuns = new Set([anchor.runId]);
        const { newDeploymentId, world } = await installOfferedTakeoverWorld(oldRuns);
        const stream = captureTurnEvents(anchor);
        const workflowRuntime = createWorkflowRuntime({
          compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
        });
        try {
          await stream.nextTurn();
          await waitForParkedTurnStep(anchor.runId);
          await waitForOfferPublished(world, anchor.runId);

          const command = handoffFollowUp(
            newDeploymentId,
            "Bob sends Turn 2 to D_new.",
            "offered-turn-2",
          );
          const result =
            continuationToken === undefined
              ? await workflowRuntime.dispatchSession({ command, sessionId: anchor.runId })
              : await workflowRuntime.dispatchContinuation({ command, continuationToken });
          expect(result).toMatchObject({ sessionId: anchor.runId, status: "accepted" });

          const turn2 = await stream.nextTurn();
          expect(contentText(turn2)).toContain("Bob sends Turn 2 to D_new.");

          const stableToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
          const owner = await waitForHookOwner(stableToken);
          expect(owner.runId).not.toBe(anchor.runId);
          if (continuationToken !== undefined) {
            const aliasOwner = await waitForHookOwner(sessionInboxHookToken(continuationToken));
            expect(aliasOwner.runId).toBe(owner.runId);
          }

          const successorSteps = await world.steps.list({ runId: owner.runId });
          expect(
            successorSteps.data.some((step) => step.stepName.endsWith("//prepareSuccessorStep")),
          ).toBe(false);
          const successorHooks = await world.hooks.list({ runId: owner.runId });
          const leaseHook = successorHooks.data.find((hook) =>
            hook.token.startsWith("eve:handoff:lease:"),
          );
          expect(leaseHook?.hookId).toBe(startHookId(owner.runId));
          const successorEvents = await world.events.list({
            resolveData: "none",
            runId: owner.runId,
          });
          expect(
            successorEvents.data.some(
              (event) =>
                event.eventType === "hook_created" && event.correlationId === leaseHook!.hookId,
            ),
          ).toBe(false);
          const successorRun = await world.runs.get(owner.runId, { resolveData: "none" });
          expect(successorRun.attributes[EVE_HANDOFF_OFFER_ATTRIBUTE]).toBe("1");

          await workflowRuntime.dispatchSession({
            command: handoffFollowUp(
              newDeploymentId,
              "Alice sends Turn 3 on D_new.",
              "offered-turn-3",
            ),
            sessionId: anchor.runId,
          });
          const turn3 = await stream.nextTurn();
          expect(contentText(turn3)).toContain("Alice sends Turn 3 on D_new.");
          expect((await waitForHookOwner(stableToken)).runId).toBe(owner.runId);
        } finally {
          stream.dispose();
          await anchor.cancel().catch(() => {});
        }
      });
    },
  );

  it("recovers on D_old and runs M1 locally without retrying the broken deployment when candidate dies", async () => {
    const runtime = await createTestRuntime({ agent: { name: "offered-candidate-crash" } });
    await runtime.run(async () => {
      const anchor = await startInitialOwner({ message: "Turn 1 before crash." });
      const oldRuns = new Set([anchor.runId]);
      const { newDeploymentId, world } = await installOfferedTakeoverWorld(oldRuns);
      const stream = captureTurnEvents(anchor);
      const workflowRuntime = createWorkflowRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        await stream.nextTurn();
        await waitForParkedTurnStep(anchor.runId);
        await waitForOfferPublished(world, anchor.runId);

        const origCreate = world.events.create.bind(world.events);
        let crashedCandidateId: string | undefined;
        const cancelSpy = vi.spyOn(world.events, "create").mockImplementation(async (...args) => {
          const [runId, event] = args;
          if (
            crashedCandidateId === undefined &&
            runId !== null &&
            runId !== anchor.runId &&
            isStartHookRunCreated(event)
          ) {
            crashedCandidateId = runId;
            const created = await origCreate(...args);
            await origCreate(runId, { eventType: "run_cancelled" } as never);
            return created;
          }
          if (runId === crashedCandidateId && event.eventType !== "run_cancelled") {
            throw new Error("Simulated candidate crash before claiming hooks.");
          }
          return await origCreate(...args);
        });

        try {
          await workflowRuntime.dispatchSession({
            command: handoffFollowUp(
              newDeploymentId,
              "M1 must survive candidate death.",
              "crash-m1",
            ),
            sessionId: anchor.runId,
          });

          const recovered = await stream.nextTurn();
          expect(contentText(recovered)).toContain("M1 must survive candidate death.");
        } finally {
          cancelSpy.mockRestore();
        }
        expect(crashedCandidateId).toBeDefined();
        expect((await world.runs.get(crashedCandidateId!, { resolveData: "none" })).status).toBe(
          "cancelled",
        );
        const crashedSteps = await world.steps.list({ runId: crashedCandidateId! });
        expect(crashedSteps.data.filter((step) => step.stepName.endsWith("//turnStep"))).toEqual(
          [],
        );
        const stableToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
        expect((await waitForHookOwner(stableToken)).runId).toBe(anchor.runId);
        const oldSteps = await world.steps.list({ runId: anchor.runId });
        expect(oldSteps.data.filter((step) => step.stepName.endsWith("//turnStep"))).toHaveLength(
          2,
        );
      } finally {
        stream.dispose();
        await anchor.cancel().catch(() => {});
      }
    });
  });

  it("withdraws fresh offers before idle sandbox stop, emit-data, and reset, republishing between parked events", async () => {
    const idleStopped: string[] = [];
    const sandboxHook = defineHook({
      events: {
        async "turn.started"(_event, ctx) {
          await ctx.getSandbox();
        },
      },
    });
    const runtime = await createTestRuntime({
      agent: { name: "offered-choke-points" },
      hooks: { sandbox: sandboxHook },
      sandboxIdle: {
        idleTimeoutMs: 50,
        async onSessionIdle(sessionId) {
          idleStopped.push(sessionId);
        },
      },
    });
    await runtime.run(async () => {
      const anchor = await startInitialOwner({ message: "Turn 1 with sandbox." });
      const oldRuns = new Set([anchor.runId]);
      const { newDeploymentId, world } = await installOfferedTakeoverWorld(oldRuns);
      const stream = captureTurnEvents(anchor);
      const workflowRuntime = createWorkflowRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        await stream.nextTurn();
        await waitForParkedTurnStep(anchor.runId);
        await waitForOfferPublished(world, anchor.runId, 1);

        await vi.waitFor(() => expect(idleStopped).toEqual([anchor.runId]), { timeout: 15_000 });
        await waitForOfferPublished(world, anchor.runId, 2);
        const leasesAfterIdle = (await world.hooks.list({ runId: anchor.runId })).data.filter(
          (hook) => hook.token.startsWith("eve:handoff:lease:"),
        );
        expect(leasesAfterIdle.map((hook) => hook.token)).toContain(
          `eve:handoff:lease:${anchor.runId}:0`,
        );

        const stableToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
        await resumeHook(stableToken, {
          data: { kind: "note", value: { ok: true } },
          kind: "emit-data",
        });
        await stream.nextUntil((event) => event.type === "data.emitted");
        await waitForOfferPublished(world, anchor.runId, 3);
        const leasesAfterEmit = (await world.hooks.list({ runId: anchor.runId })).data.filter(
          (hook) => hook.token.startsWith("eve:handoff:lease:"),
        );
        expect(leasesAfterEmit.map((hook) => hook.token)).toContain(
          `eve:handoff:lease:${anchor.runId}:1`,
        );

        const resetResult = await workflowRuntime.dispatchSession({
          command: { deliveryId: "reset-after-offer", kind: "reset" },
          sessionId: anchor.runId,
        });
        expect(resetResult).toEqual({ previousSessionId: anchor.runId, status: "reset" });
        const leasesAfterReset = (await world.hooks.list({ runId: anchor.runId })).data.filter(
          (hook) => hook.token.startsWith("eve:handoff:lease:"),
        );
        expect(leasesAfterReset.map((hook) => hook.token)).toContain(
          `eve:handoff:lease:${anchor.runId}:2`,
        );

        const afterReset = await workflowRuntime.dispatchSession({
          command: handoffFollowUp(newDeploymentId, "Too late after reset.", "after-reset"),
          sessionId: anchor.runId,
        });
        expect(afterReset).toEqual({ status: "session_not_active" });
      } finally {
        stream.dispose();
        await anchor.cancel().catch(() => {});
      }
    });
  });

  it("preserves strict FIFO order without duplication when M1 takes offer on D_new while M2 hits D_old", async () => {
    const runtime = await createTestRuntime({ agent: { name: "offered-racing-messages" } });
    await runtime.run(async () => {
      const anchor = await startInitialOwner({ message: "Turn 1 before race." });
      const oldRuns = new Set([anchor.runId]);
      const { newDeploymentId, world } = await installOfferedTakeoverWorld(oldRuns);
      const stream = captureTurnEvents(anchor);
      const workflowRuntime = createWorkflowRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        await stream.nextTurn();
        await waitForParkedTurnStep(anchor.runId);
        await waitForOfferPublished(world, anchor.runId);

        const stableToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
        const origResume = world.events.create.bind(world.events);
        let injectedM2 = false;
        const spy = vi.spyOn(world.events, "create").mockImplementation(async (...args) => {
          const [runId, event] = args;
          const result = await origResume(...args);
          if (
            !injectedM2 &&
            runId !== null &&
            runId !== anchor.runId &&
            isStartHookRunCreated(event)
          ) {
            injectedM2 = true;
            await resumeHook(
              stableToken,
              handoffFollowUp("latest", "M2 arrived on D_old.", "race-m2"),
            );
          }
          return result;
        });

        try {
          await workflowRuntime.dispatchSession({
            command: handoffFollowUp(newDeploymentId, "M1 took offer on D_new.", "race-m1"),
            sessionId: anchor.runId,
          });
          const first = await stream.nextTurn();
          const second = await stream.nextTurn();
          expect(contentText(first)).toContain("M1 took offer on D_new.");
          expect(contentText(second)).toContain("M2 arrived on D_old.");
        } finally {
          spy.mockRestore();
        }
        expect(injectedM2).toBe(true);
        const owner = await waitForHookOwner(stableToken);
        expect(owner.runId).not.toBe(anchor.runId);
        const oldSteps = await world.steps.list({ runId: anchor.runId });
        expect(oldSteps.data.filter((step) => step.stepName.endsWith("//turnStep"))).toHaveLength(
          1,
        );
        const newSteps = await world.steps.list({ runId: owner.runId });
        expect(newSteps.data.filter((step) => step.stepName.endsWith("//turnStep"))).toHaveLength(
          2,
        );
      } finally {
        stream.dispose();
        await anchor.cancel().catch(() => {});
      }
    });
  });

  it("falls back to push without overtaking an earlier durable clear on D_old", async () => {
    const runtime = await createTestRuntime({ agent: { name: "offered-clear-fifo" } });
    await runtime.run(async () => {
      const anchor = await startInitialOwner({ message: "Turn 1 before clear." });
      const oldRuns = new Set([anchor.runId]);
      const { newDeploymentId, world } = await installOfferedTakeoverWorld(oldRuns);
      const stream = captureTurnEvents(anchor);
      const workflowRuntime = createWorkflowRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        await stream.nextTurn();
        await waitForParkedTurnStep(anchor.runId);
        await waitForOfferPublished(world, anchor.runId);

        const stableToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
        await resumeHook(stableToken, { deliveryId: "durable-clear-1", kind: "clear" });
        await workflowRuntime.dispatchSession({
          command: handoffFollowUp(newDeploymentId, "Turn 2 after clear.", "after-clear-m1"),
          sessionId: anchor.runId,
        });

        const settled = await stream.nextUntil((event) => event.type === "context.settled");
        expect(settled.some((event) => event.type === "content.completed")).toBe(false);
        const turn2 = await stream.nextTurn();
        expect(contentText(turn2)).toContain("Turn 2 after clear.");

        const owner = await waitForHookOwner(stableToken);
        if (owner.runId !== anchor.runId) {
          const successorSteps = await world.steps.list({ runId: owner.runId });
          expect(
            successorSteps.data.some((step) => step.stepName.endsWith("//prepareSuccessorStep")),
          ).toBe(true);
        }
      } finally {
        stream.dispose();
        await anchor.cancel().catch(() => {});
      }
    });
  });

  it("falls back to push when a hook_received event appears between turnStep completion and publishHandoffOfferStep start", async () => {
    const runtime = await createTestRuntime({ agent: { name: "offered-r1-clear-window" } });
    await runtime.run(async () => {
      const anchor = await startInitialOwner({ message: "Turn 1 before R1 window." });
      const oldRuns = new Set([anchor.runId]);
      const { newDeploymentId, world } = await installOfferedTakeoverWorld(oldRuns);
      const stream = captureTurnEvents(anchor);
      const workflowRuntime = createWorkflowRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        await stream.nextTurn();
        await waitForParkedTurnStep(anchor.runId);
        await waitForOfferPublished(world, anchor.runId);

        const stableToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
        const origList = world.events.list.bind(world.events);
        let injectedWindow = false;
        const listSpy = vi.spyOn(world.events, "list").mockImplementation(async (params) => {
          const result = await origList(params);
          if (
            !injectedWindow &&
            params.runId === anchor.runId &&
            params.pagination?.sortOrder === "desc"
          ) {
            const offerStart = result.data.findIndex(
              (event) =>
                event.eventType === "step_started" &&
                typeof event.eventData === "object" &&
                event.eventData !== null &&
                "stepName" in event.eventData &&
                typeof event.eventData.stepName === "string" &&
                event.eventData.stepName.endsWith("//publishHandoffOfferStep"),
            );
            if (offerStart >= 0) {
              injectedWindow = true;
              const copy = [...result.data];
              copy.splice(offerStart + 1, 0, {
                correlationId: "hook_window",
                createdAt: new Date(),
                eventId: "ev_r1_clear",
                eventType: "hook_received",
                runId: anchor.runId,
              } as (typeof result.data)[number]);
              return { ...result, data: copy };
            }
          }
          return result;
        });

        try {
          await workflowRuntime.dispatchSession({
            command: handoffFollowUp(newDeploymentId, "Turn 2 via R1 push.", "r1-turn-2"),
            sessionId: anchor.runId,
          });
          const turn2 = await stream.nextTurn();
          expect(contentText(turn2)).toContain("Turn 2 via R1 push.");
        } finally {
          listSpy.mockRestore();
        }
        expect(injectedWindow).toBe(true);
        const owner = await waitForHookOwner(stableToken);
        expect(owner.runId).not.toBe(anchor.runId);
        const successorSteps = await world.steps.list({ runId: owner.runId });
        expect(
          successorSteps.data.some((step) => step.stepName.endsWith("//prepareSuccessorStep")),
        ).toBe(true);
      } finally {
        stream.dispose();
        await anchor.cancel().catch(() => {});
      }
    });
  });

  it("skips offer publishing when world capabilities lack hookRetention and runs follow-ups cleanly", async () => {
    const runtime = await createTestRuntime({ agent: { name: "offered-unsupported-world" } });
    await runtime.run(async () => {
      const world = await getWorld();
      const originalCapabilities = world.capabilities;
      Object.defineProperty(world, "capabilities", {
        configurable: true,
        value: {
          ...originalCapabilities,
          deploymentAffinity: true,
          hookRetention: { active: false },
          resolvedHookResume: true,
        },
      });
      const workflowRuntime = createWorkflowRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      const created = await workflowRuntime.createSession({
        adapter: { kind: "http", state: {} } as never,
        auth: null,
        input: { message: "Turn 1 without hookRetention." },
      });
      const anchor = getRun(created.sessionId);
      const stream = captureTurnEvents(anchor);
      try {
        await stream.nextTurn();
        await waitForParkedTurnStep(anchor.runId);

        const steps = await world.steps.list({ runId: anchor.runId });
        expect(steps.data.some((step) => step.stepName.endsWith("//publishHandoffOfferStep"))).toBe(
          false,
        );

        await workflowRuntime.dispatchSession({
          command: handoffFollowUp("latest", "Turn 2 without hookRetention.", "local-turn-2"),
          sessionId: anchor.runId,
        });
        const turn2 = await stream.nextTurn();
        expect(contentText(turn2)).toContain("Turn 2 without hookRetention.");
      } finally {
        stream.dispose();
        Object.defineProperty(world, "capabilities", {
          configurable: true,
          value: originalCapabilities,
        });
        await anchor.cancel().catch(() => {});
      }
    });
  });

  it("falls back seamlessly to v3 push when old D_old lacks $eve.handoff_offer, then publishes offers on D_new", async () => {
    const runtime = await createTestRuntime({ agent: { name: "offered-rolling-upgrade" } });
    await runtime.run(async () => {
      const anchor = await startInitialOwner({
        message: "Turn 1 on older D_old.",
        offerAttribute: false,
        offersSupported: false,
      });
      const oldRuns = new Set([anchor.runId]);
      const { newDeploymentId, world } = await installOfferedTakeoverWorld(oldRuns);
      const stream = captureTurnEvents(anchor);
      const workflowRuntime = createWorkflowRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        await stream.nextTurn();
        await waitForParkedTurnStep(anchor.runId);

        await workflowRuntime.dispatchSession({
          command: handoffFollowUp(newDeploymentId, "Turn 2 via push fallback.", "rolling-turn-2"),
          sessionId: anchor.runId,
        });
        const turn2 = await stream.nextTurn();
        expect(contentText(turn2)).toContain("Turn 2 via push fallback.");

        const stableToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
        const owner = await waitForHookOwner(stableToken);
        expect(owner.runId).not.toBe(anchor.runId);
        const successorSteps = await world.steps.list({ runId: owner.runId });
        expect(
          successorSteps.data.some((step) => step.stepName.endsWith("//prepareSuccessorStep")),
        ).toBe(true);
        await waitForOfferPublished(world, owner.runId);
      } finally {
        stream.dispose();
        await anchor.cancel().catch(() => {});
      }
    });
  });

  it.each(["admitted", "not-admitted"] as const)(
    "executes M1 exactly once on WorkflowStartError uncertain admission (%s)",
    async (mode) => {
      const runtime = await createTestRuntime({ agent: { name: `offered-uncertain-${mode}` } });
      await runtime.run(async () => {
        const anchor = await startInitialOwner({ message: "Turn 1 before uncertain start." });
        const oldRuns = new Set([anchor.runId]);
        const { newDeploymentId, world } = await installOfferedTakeoverWorld(oldRuns);
        const stream = captureTurnEvents(anchor);
        const workflowRuntime = createWorkflowRuntime({
          compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
        });
        try {
          await stream.nextTurn();
          await waitForParkedTurnStep(anchor.runId);
          await waitForOfferPublished(world, anchor.runId);

          const origCreate = world.events.create.bind(world.events);
          let failedCandidateId: string | undefined;
          let admittedOnce = false;
          const spy = vi.spyOn(world.events, "create").mockImplementation(async (...args) => {
            const [runId, event] = args;
            if (
              failedCandidateId === undefined &&
              runId !== null &&
              runId !== anchor.runId &&
              isStartHookRunCreated(event)
            ) {
              failedCandidateId = runId;
            }
            if (failedCandidateId !== undefined && runId === failedCandidateId) {
              if (isStartHookRunCreated(event)) {
                if (mode === "admitted" && !admittedOnce) {
                  admittedOnce = true;
                  await origCreate(...args);
                }
                throw new Error("Simulated lost admission response");
              }
              if (mode === "not-admitted" && event.eventType === "run_started") {
                throw new Error("Simulated candidate never admitted");
              }
            }
            return await origCreate(...args);
          });

          try {
            const result = await workflowRuntime.dispatchSession({
              command: handoffFollowUp(
                newDeploymentId,
                `M1 uncertain ${mode}.`,
                `uncertain-${mode}`,
              ),
              sessionId: anchor.runId,
            });
            expect(result).toMatchObject({ sessionId: anchor.runId, status: "accepted" });

            const turn2 = await stream.nextTurn();
            expect(contentText(turn2)).toContain(`M1 uncertain ${mode}.`);
            const stableToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
            const currentOwner = await waitForHookOwner(stableToken);
            await waitForParkedTurnStep(currentOwner.runId);
            if (mode === "admitted") {
              expect(currentOwner.runId).toBe(failedCandidateId);
            } else {
              expect(currentOwner.runId).not.toBe(failedCandidateId);
            }
            const steps = await world.steps.list({ runId: currentOwner.runId });
            const turnSteps = steps.data.filter((step) => step.stepName.endsWith("//turnStep"));
            expect(turnSteps.length).toBe(1);
          } finally {
            spy.mockRestore();
          }
          expect(failedCandidateId).toBeDefined();
        } finally {
          stream.dispose();
          await anchor.cancel().catch(() => {});
        }
      });
    },
  );
});
