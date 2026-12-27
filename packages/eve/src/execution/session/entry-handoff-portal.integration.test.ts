// @linux-only: portal handoff end-to-end on Workflow; compiled from memory
import { afterEach, expect, it, vi } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { hydrateWorkflowArguments } from "@workflow/core/serialization";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineDynamic } from "#definitions/authoring/model.js";
import { defineTool } from "#tools/definition.js";
import { workflowEntry } from "#hosts/workflow/session/entry.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime/workflow-runtime.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { buildSerializedContext, handoffFollowUp } from "#testing/entry-test-helpers.js";
import { captureTurnEvents } from "#testing/events.js";
import { captureConsoleOutput, workflowSdkNotice } from "#testing/log-records.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallsStreamResult } from "#testing/scripted-model.js";
import { waitForParkedTurnStep } from "#testing/session-test-helpers.js";
import { startSessionOwner, waitForHookOwner } from "#testing/workflow-test-helpers.js";
import { currentTestWorld } from "#testing/workflow-test-world.js";
import { getRun, getWorld, start } from "#hosts/workflow/runtime/runtime.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import {
  EVE_DIRECT_REPLY_ATTRIBUTE,
  EVE_HANDOFF_PORTAL_ATTRIBUTE,
  EVE_SESSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { STATE_LAYOUT_KEY, STATE_LAYOUT_VERSION } from "#context/serialize.js";
import { SESSION_CHECKPOINT_VERSION } from "#execution/session/checkpoint.js";
import { createTestSessionState } from "#testing/session-state.js";

vi.setConfig({ testTimeout: 60_000 });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function enablePortalWorldCapabilities(
  oldDeploymentId: string,
  oldRunId: () => string | undefined,
  options?: { readonly oldRunAttributes?: Record<string, string> },
) {
  const world = await getWorld();
  const currentDeploymentId = await world.getDeploymentId();
  const originalCapabilities = world.capabilities;
  Object.defineProperty(world, "capabilities", {
    configurable: true,
    value: {
      ...originalCapabilities,
      atomicStartHook: { active: true },
      deploymentAffinity: true,
      hookForceClaim: true,
      hookRetention: { active: true },
      resolvedHookResume: true,
    },
  });
  const origGetByToken = world.hooks.getByToken.bind(world.hooks);
  const getByTokenSpy = vi
    .spyOn(world.hooks, "getByToken")
    .mockImplementation(async (token, params) => {
      const hook = await origGetByToken(token, params);
      const deploymentId = hook.runId === oldRunId() ? oldDeploymentId : currentDeploymentId;
      if (hook.resumeContext !== undefined) {
        return {
          ...hook,
          resumeContext: { ...hook.resumeContext, deploymentId },
        };
      }
      const run = await world.runs.get(hook.runId, { resolveData: "none" });
      return {
        ...hook,
        resumeContext: {
          deploymentId,
          workflowName: run.workflowName,
        },
      };
    });
  let runsGetSpy: ReturnType<typeof vi.spyOn> | undefined;
  if (options?.oldRunAttributes !== undefined) {
    const origRunsGet = world.runs.get.bind(world.runs);
    runsGetSpy = vi.spyOn(world.runs, "get").mockImplementation(async (runId, params) => {
      const run = await origRunsGet(runId, params as never);
      if (runId !== oldRunId()) return run;
      return { ...run, attributes: { ...run.attributes, ...options.oldRunAttributes } };
    });
  }
  return {
    currentDeploymentId,
    restore() {
      runsGetSpy?.mockRestore();
      getByTokenSpy.mockRestore();
      Object.defineProperty(world, "capabilities", {
        configurable: true,
        value: originalCapabilities,
      });
    },
    world,
  };
}

function trackPortalRunStarts(world: Awaited<ReturnType<typeof getWorld>>) {
  const portalRunIds: string[] = [];
  const origCreateEvent = world.events.create.bind(world.events);
  const spy = vi.spyOn(world.events, "create").mockImplementation(async (...args) => {
    const result = await origCreateEvent(...args);
    const request = args[1] as {
      readonly eventData?: { readonly startHook?: { readonly token?: string } };
      readonly eventType?: string;
    };
    if (
      request.eventType === "run_created" &&
      request.eventData?.startHook?.token?.startsWith("eve:handoff:portal:") === true &&
      result.run !== undefined
    ) {
      portalRunIds.push(result.run.runId);
    }
    return result;
  });
  return {
    portalRunIds,
    restore: () => spy.mockRestore(),
  };
}

it("hands off across deployments through an ingress-booted portal and reuses it for follow-up turns", async () => {
  const output = captureConsoleOutput();
  const runtime = await createTestRuntime({
    agent: { name: "workflow-entry-portal-handoff" },
  });
  await runtime.run(async () => {
    let anchorRunId: string | undefined;
    const patch = await enablePortalWorldCapabilities("dpl_old_happy", () => anchorRunId, {
      oldRunAttributes: { [EVE_HANDOFF_PORTAL_ATTRIBUTE]: "1" },
    });
    const { currentDeploymentId, world } = patch;
    const tracker = trackPortalRunStarts(world);
    const serializedContext = {
      ...buildSerializedContext({ acceptedDeploymentId: "dpl_old_happy", channelKind: "http" }),
      [STATE_LAYOUT_KEY]: STATE_LAYOUT_VERSION,
    };
    const anchor = await startSessionOwner(workflowEntry, [
      {
        input: { message: "Alice opens the release checklist." },
        kind: "initial",
        ownerDeploymentId: "dpl_old_happy",
        retention: 0,
        serializedContext,
        sessionTimeoutMs: false,
      },
    ]);
    anchorRunId = anchor.runId;
    const stream = captureTurnEvents(anchor);
    const workflowRuntime = createWorkflowRuntime({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    const inboxToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
    try {
      await stream.nextTurn();
      await waitForParkedTurnStep(anchor.runId);

      vi.stubEnv("VERCEL_DEPLOYMENT_ID", currentDeploymentId);
      await workflowRuntime.dispatchSession({
        command: handoffFollowUp(
          currentDeploymentId,
          "Bob verifies the rollout.",
          "delivery-portal-1",
        ),
        sessionId: anchor.runId,
      });
      const turn2 = await stream.nextTurn();
      expect(turn2).toContainEqual(
        expect.objectContaining({
          type: "content.completed",
          data: expect.objectContaining({
            value: expect.stringContaining("Bob verifies the rollout."),
          }),
        }),
      );

      const ownerAfterTurn2 = await waitForHookOwner(inboxToken);
      expect(ownerAfterTurn2.runId).toBe(tracker.portalRunIds[0]);

      const portalRun = await world.runs.get(ownerAfterTurn2.runId, { resolveData: "all" });
      expect(portalRun.attributes[EVE_SESSION_ATTRIBUTE]).toBe(anchor.runId);
      expect(portalRun.attributes[EVE_DIRECT_REPLY_ATTRIBUTE]).toBe("1");
      expect(portalRun.attributes[EVE_HANDOFF_PORTAL_ATTRIBUTE]).toBe("1");

      const portalEvents = await world.events.list({
        pagination: { limit: 100 },
        resolveData: "all",
        runId: portalRun.runId,
      });
      expect(portalEvents.data.some((event) => event.eventType === "wait_created")).toBe(true);
      expect(
        portalEvents.data.filter(
          (event) =>
            event.eventType === "hook_created" &&
            typeof event.eventData?.token === "string" &&
            event.eventData.token.startsWith("eve:handoff:lease:"),
        ),
      ).toEqual([]);

      await waitForParkedTurnStep(portalRun.runId);
      await workflowRuntime.dispatchSession({
        command: handoffFollowUp(
          currentDeploymentId,
          "Bob confirms the third turn.",
          "delivery-portal-2",
        ),
        sessionId: anchor.runId,
      });
      const turn3 = await stream.nextTurn();
      expect(turn3).toContainEqual(
        expect.objectContaining({
          type: "content.completed",
          data: expect.objectContaining({
            value: expect.stringContaining("Bob confirms the third turn."),
          }),
        }),
      );
      expect((await waitForHookOwner(inboxToken)).runId).toBe(portalRun.runId);
      expect(tracker.portalRunIds).toHaveLength(1);
    } finally {
      tracker.restore();
      patch.restore();
      stream.dispose();
      await workflowRuntime
        .dispatchSession({
          command: { deliveryId: "reset-portal-happy", kind: "reset" },
          sessionId: anchor.runId,
        })
        .catch(() => {});
      await currentTestWorld().idle();
      await anchor.cancel().catch(() => {});
      await currentTestWorld().idle();
    }
  });
  expect(output.unexpected(workflowSdkNotice.unpinnedDelivery)).toEqual([]);
});

it("aborts a mismatched portal and falls back to a successor when retention differs", async () => {
  const output = captureConsoleOutput();
  const runtime = await createTestRuntime({
    agent: { name: "workflow-entry-portal-mismatch" },
  });
  await runtime.run(async () => {
    let anchorRunId: string | undefined;
    const patch = await enablePortalWorldCapabilities("dpl_old_mismatch", () => anchorRunId);
    const { currentDeploymentId, world } = patch;
    const tracker = trackPortalRunStarts(world);
    const serializedContext = {
      ...buildSerializedContext({ acceptedDeploymentId: "dpl_old_mismatch", channelKind: "http" }),
      [STATE_LAYOUT_KEY]: STATE_LAYOUT_VERSION,
    };
    const anchor = await startSessionOwner(workflowEntry, [
      {
        input: { message: "Alice starts a retained session." },
        kind: "initial",
        ownerDeploymentId: "dpl_old_mismatch",
        retention: "default",
        serializedContext,
        sessionTimeoutMs: false,
      },
    ]);
    anchorRunId = anchor.runId;
    const stream = captureTurnEvents(anchor);
    const workflowRuntime = createWorkflowRuntime({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    const inboxToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
    try {
      await stream.nextTurn();
      await waitForParkedTurnStep(anchor.runId);

      vi.stubEnv("VERCEL_DEPLOYMENT_ID", currentDeploymentId);
      await workflowRuntime.dispatchSession({
        command: handoffFollowUp(
          currentDeploymentId,
          "Bob sends a follow-up.",
          "delivery-mismatch-1",
        ),
        sessionId: anchor.runId,
      });
      const turn2 = await stream.nextTurn();
      expect(turn2).toContainEqual(
        expect.objectContaining({
          type: "content.completed",
          data: expect.objectContaining({
            value: expect.stringContaining("Bob sends a follow-up."),
          }),
        }),
      );

      const ownerAfterTurn2 = await waitForHookOwner(inboxToken);
      expect(ownerAfterTurn2.runId).not.toBe(anchor.runId);
      expect(tracker.portalRunIds).toHaveLength(1);
      const abortedPortalRunId = tracker.portalRunIds[0]!;
      expect(ownerAfterTurn2.runId).not.toBe(abortedPortalRunId);

      const successorRun = await world.runs.get(ownerAfterTurn2.runId, { resolveData: "all" });
      const [successorInput] = (await hydrateWorkflowArguments(
        successorRun.input,
        successorRun.runId,
        undefined,
      )) as [{ readonly kind: string }];
      expect(successorInput.kind).toBe("handoff");

      await vi.waitFor(
        async () => expect((await world.runs.get(abortedPortalRunId)).status).toBe("completed"),
        { timeout: 10_000 },
      );
    } finally {
      tracker.restore();
      patch.restore();
      stream.dispose();
      await workflowRuntime
        .dispatchSession({
          command: { deliveryId: "reset-portal-mismatch", kind: "reset" },
          sessionId: anchor.runId,
        })
        .catch(() => {});
      await currentTestWorld().idle();
      await anchor.cancel().catch(() => {});
      await currentTestWorld().idle();
    }
  });
  expect(output.unexpected(workflowSdkNotice.unpinnedDelivery)).toEqual([]);
});

it("preserves FIFO ordering for a message arriving at D_old mid-portal-handoff", async () => {
  const output = captureConsoleOutput();
  const runtime = await createTestRuntime({
    agent: { name: "workflow-entry-portal-fifo" },
  });
  await runtime.run(async () => {
    let anchorRunId: string | undefined;
    const patch = await enablePortalWorldCapabilities("dpl_old_fifo", () => anchorRunId, {
      oldRunAttributes: { [EVE_HANDOFF_PORTAL_ATTRIBUTE]: "1" },
    });
    const { currentDeploymentId, world } = patch;
    const serializedContext = {
      ...buildSerializedContext({ acceptedDeploymentId: "dpl_old_fifo", channelKind: "http" }),
      [STATE_LAYOUT_KEY]: STATE_LAYOUT_VERSION,
    };
    const anchor = await startSessionOwner(workflowEntry, [
      {
        input: { message: "Alice starts the queue check." },
        kind: "initial",
        ownerDeploymentId: "dpl_old_fifo",
        retention: 0,
        serializedContext,
        sessionTimeoutMs: false,
      },
    ]);
    anchorRunId = anchor.runId;
    const stream = captureTurnEvents(anchor);
    const workflowRuntime = createWorkflowRuntime({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    const inboxToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
    let injectedSecond: Promise<unknown> | undefined;
    const portalRunIds: string[] = [];
    const origCreateEvent = world.events.create.bind(world.events);
    const raceSpy = vi.spyOn(world.events, "create").mockImplementation(async (...args) => {
      const [runId, event] = args as [
        string,
        {
          readonly eventType?: string;
          readonly eventData?: {
            readonly startHook?: { readonly token?: string };
            readonly token?: string;
          };
        },
      ];
      if (
        injectedSecond === undefined &&
        runId !== anchor.runId &&
        event.eventType === "hook_created" &&
        event.eventData?.token === inboxToken
      ) {
        injectedSecond = workflowRuntime.dispatchSession({
          command: handoffFollowUp(
            currentDeploymentId,
            "SECOND_CONCURRENT_MESSAGE",
            "delivery-fifo-2",
          ),
          sessionId: anchor.runId,
        });
        await injectedSecond;
      }
      const result = await origCreateEvent(...args);
      if (
        event.eventType === "run_created" &&
        event.eventData?.startHook?.token?.startsWith("eve:handoff:portal:") === true &&
        result.run !== undefined
      ) {
        portalRunIds.push(result.run.runId);
      }
      return result;
    });
    try {
      await stream.nextTurn();
      await waitForParkedTurnStep(anchor.runId);

      vi.stubEnv("VERCEL_DEPLOYMENT_ID", currentDeploymentId);
      await workflowRuntime.dispatchSession({
        command: handoffFollowUp(currentDeploymentId, "FIRST_TRIGGER_MESSAGE", "delivery-fifo-1"),
        sessionId: anchor.runId,
      });
      const turn2 = await stream.nextTurn();
      const turn3 = await stream.nextTurn();
      expect(injectedSecond).toBeDefined();
      expect(turn2).toContainEqual(
        expect.objectContaining({
          type: "content.completed",
          data: expect.objectContaining({
            value: expect.stringContaining("FIRST_TRIGGER_MESSAGE"),
          }),
        }),
      );
      expect(turn3).toContainEqual(
        expect.objectContaining({
          type: "content.completed",
          data: expect.objectContaining({
            value: expect.stringContaining("SECOND_CONCURRENT_MESSAGE"),
          }),
        }),
      );
      const ownerRunId = (await waitForHookOwner(inboxToken)).runId;
      const unusedPortals = portalRunIds.filter((id) => id !== ownerRunId);
      expect(unusedPortals).toHaveLength(1);
      await vi.waitFor(
        async () => expect((await world.runs.get(unusedPortals[0]!)).status).toBe("completed"),
        { timeout: 10_000 },
      );
    } finally {
      raceSpy.mockRestore();
      patch.restore();
      stream.dispose();
      await workflowRuntime
        .dispatchSession({
          command: { deliveryId: "reset-portal-fifo", kind: "reset" },
          sessionId: anchor.runId,
        })
        .catch(() => {});
      await currentTestWorld().idle();
      await anchor.cancel().catch(() => {});
      await currentTestWorld().idle();
    }
  });
  expect(output.unexpected(workflowSdkNotice.unpinnedDelivery)).toEqual([]);
});

it("refuses takeover and does not resurrect an out-of-band cancelled ID-only session", async () => {
  const output = captureConsoleOutput();
  const runtime = await createTestRuntime({
    agent: { name: "workflow-entry-portal-source-gone" },
  });
  await runtime.run(async () => {
    const world = await getWorld();
    const currentDeploymentId = await world.getDeploymentId();
    const serializedContext = {
      ...buildSerializedContext({ acceptedDeploymentId: "dpl_old_cancel", channelKind: "http" }),
      [STATE_LAYOUT_KEY]: STATE_LAYOUT_VERSION,
    };
    const anchor = await startSessionOwner(workflowEntry, [
      {
        input: { message: "Alice opens a session that gets cancelled." },
        kind: "initial",
        ownerDeploymentId: "dpl_old_cancel",
        serializedContext,
        sessionTimeoutMs: false,
      },
    ]);
    const stream = captureTurnEvents(anchor);
    const inboxToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
    try {
      await stream.nextTurn();
      await waitForParkedTurnStep(anchor.runId);
      await anchor.cancel();
      await vi.waitFor(async () =>
        expect((await world.runs.get(anchor.runId)).status).toBe("cancelled"),
      );

      const staleSuccessor = await start(workflowEntry, [
        {
          activationToken: `${anchor.runId}:handoff:0`,
          attemptKey: `${anchor.runId}:0`,
          checkpoint: {
            admittedDeliveryKeys: [],
            history: [],
            serializedContext,
            sessionState: createTestSessionState({ sessionId: anchor.runId }),
            sessionTimeoutMs: false,
            version: SESSION_CHECKPOINT_VERSION,
          },
          delivery: {
            kind: "deliver",
            payloads: [{ message: "Should never resurrect" }],
          },
          handoffVersion: 3,
          hookTokens: [sessionCommandHookToken(anchor.runId)],
          kind: "handoff",
          ownerDeploymentId: currentDeploymentId,
          sessionId: anchor.runId,
          sessionWritable: getRun(anchor.runId).getWritable<Uint8Array>(),
          sourceRunId: anchor.runId,
        },
      ]);
      await expect(staleSuccessor.returnValue).resolves.toEqual({ output: "" });
      await expect(world.hooks.getByToken(inboxToken)).rejects.toThrow();
    } finally {
      stream.dispose();
      await currentTestWorld().idle();
    }
  });
  expect(output.unexpected(workflowSdkNotice.unpinnedDelivery)).toEqual([]);
});

it("does not leak portals on busy-turn follow-ups or boot portals for HITL answers", async () => {
  const output = captureConsoleOutput();
  const gate = Promise.withResolvers<void>();
  let toolEnteredResolve: (() => void) | undefined;
  const toolEntered = new Promise<void>((resolve) => {
    toolEnteredResolve = resolve;
  });
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const text = JSON.stringify(prompt);
        if (!text.includes("call_wait_1")) {
          return toolCallsStreamResult([
            { input: "{}", toolCallId: "call_wait_1", toolName: "wait_gate" },
          ]);
        }
        const markers = ["BUSY_FOLLOWUP_1", "BUSY_FOLLOWUP_2"].filter((m) => text.includes(m));
        return textStreamResult(`Handled: ${markers.join(",") || "initial"}`);
      },
      modelId: "scripted",
      provider: "eve-test",
    }),
  );
  const runtime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        experimental: { workflow: { retention: 0 } },
        model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
      }),
      name: "workflow-entry-portal-steering",
    },
    tools: {
      wait_gate: defineTool({
        description: "Pause until released.",
        execute: async () => {
          toolEnteredResolve?.();
          await gate.promise;
          return { ok: true };
        },
        inputSchema: { properties: {}, type: "object" },
      }),
    },
  });
  await runtime.run(async () => {
    let anchorRunId: string | undefined;
    const patch = await enablePortalWorldCapabilities("dpl_old_busy", () => anchorRunId, {
      oldRunAttributes: { [EVE_HANDOFF_PORTAL_ATTRIBUTE]: "1" },
    });
    const { currentDeploymentId, world } = patch;
    const tracker = trackPortalRunStarts(world);
    const serializedContext = {
      ...buildSerializedContext({ acceptedDeploymentId: "dpl_old_busy", channelKind: "http" }),
      [STATE_LAYOUT_KEY]: STATE_LAYOUT_VERSION,
    };
    const anchor = await startSessionOwner(workflowEntry, [
      {
        input: { message: "LONG_RUNNING_TURN" },
        kind: "initial",
        ownerDeploymentId: "dpl_old_busy",
        retention: 0,
        serializedContext,
        sessionTimeoutMs: false,
      },
    ]);
    anchorRunId = anchor.runId;
    const stream = captureTurnEvents(anchor);
    const workflowRuntime = createWorkflowRuntime({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    const inboxToken = sessionInboxHookToken(sessionCommandHookToken(anchor.runId));
    try {
      await toolEntered;
      vi.stubEnv("VERCEL_DEPLOYMENT_ID", currentDeploymentId);
      await workflowRuntime.dispatchSession({
        command: handoffFollowUp(currentDeploymentId, "BUSY_FOLLOWUP_1", "delivery-busy-1"),
        sessionId: anchor.runId,
      });
      await workflowRuntime.dispatchSession({
        command: handoffFollowUp(currentDeploymentId, "BUSY_FOLLOWUP_2", "delivery-busy-2"),
        sessionId: anchor.runId,
      });
      const portalsAfterBusy = tracker.portalRunIds.length;
      expect(portalsAfterBusy).toBe(2);

      await workflowRuntime.dispatchSession({
        command: {
          delivery: {
            acceptedDeploymentId: currentDeploymentId,
            channelKind: "http",
            channelName: "test",
            deliveryId: "delivery-answer-1",
          },
          kind: "send",
          payload: { answers: [{ interactionId: "req-1", value: "approved" }] },
        },
        sessionId: anchor.runId,
      });
      expect(tracker.portalRunIds).toHaveLength(portalsAfterBusy);

      gate.resolve();
      const firstTurn = await stream.nextTurn();
      const handledBothInFirst = firstTurn.some(
        (event) =>
          event.type === "content.completed" &&
          String(event.data.value).includes("BUSY_FOLLOWUP_1") &&
          String(event.data.value).includes("BUSY_FOLLOWUP_2"),
      );
      if (!handledBothInFirst) {
        const secondTurn = await stream.nextTurn();
        expect(secondTurn).toContainEqual(
          expect.objectContaining({
            type: "content.completed",
            data: expect.objectContaining({
              value: expect.stringContaining("BUSY_FOLLOWUP_1"),
            }),
          }),
        );
      }

      expect((await waitForHookOwner(inboxToken)).runId).toBe(anchor.runId);
      for (const portalRunId of tracker.portalRunIds) {
        await vi.waitFor(
          async () => expect((await world.runs.get(portalRunId)).status).toBe("completed"),
          { timeout: 10_000 },
        );
      }
    } finally {
      gate.resolve();
      tracker.restore();
      patch.restore();
      stream.dispose();
      await workflowRuntime
        .dispatchSession({
          command: { deliveryId: "reset-portal-busy", kind: "reset" },
          sessionId: anchor.runId,
        })
        .catch(() => {});
      await currentTestWorld().idle();
      await anchor.cancel().catch(() => {});
      await currentTestWorld().idle();
    }
  });
  expect(output.unexpected(workflowSdkNotice.unpinnedDelivery)).toEqual([]);
});

it("caches a legacy deployment without $eve.handoff_portal and skips portal pre-boot on later sends", async () => {
  const output = captureConsoleOutput();
  const runtime = await createTestRuntime({
    agent: { name: "workflow-entry-portal-rolling" },
  });
  await runtime.run(async () => {
    let anchorRunId: string | undefined;
    const patch = await enablePortalWorldCapabilities("dpl_old_rolling", () => anchorRunId, {
      oldRunAttributes: {
        [EVE_HANDOFF_PORTAL_ATTRIBUTE]: "",
        [EVE_SESSION_ATTRIBUTE]: "legacy-session",
      },
    });
    const { currentDeploymentId, world } = patch;
    const tracker = trackPortalRunStarts(world);
    const serializedContext = {
      ...buildSerializedContext({ acceptedDeploymentId: "dpl_old_rolling", channelKind: "http" }),
      [STATE_LAYOUT_KEY]: STATE_LAYOUT_VERSION,
    };
    const anchor = await startSessionOwner(workflowEntry, [
      {
        input: { message: "Alice starts on a legacy deployment." },
        kind: "initial",
        ownerDeploymentId: "dpl_old_rolling",
        retention: "default",
        serializedContext,
        sessionTimeoutMs: false,
      },
    ]);
    anchorRunId = anchor.runId;
    const stream = captureTurnEvents(anchor);
    const workflowRuntime = createWorkflowRuntime({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    try {
      await stream.nextTurn();
      await waitForParkedTurnStep(anchor.runId);

      vi.stubEnv("VERCEL_DEPLOYMENT_ID", currentDeploymentId);
      await workflowRuntime.dispatchSession({
        command: handoffFollowUp(
          "dpl_old_rolling",
          "First probe on legacy deployment.",
          "delivery-roll-1",
        ),
        sessionId: anchor.runId,
      });
      await stream.nextTurn();
      await waitForParkedTurnStep(anchor.runId);
      expect(tracker.portalRunIds).toHaveLength(1);
      await vi.waitFor(
        async () =>
          expect((await world.runs.get(tracker.portalRunIds[0]!)).status).toBe("completed"),
        { timeout: 10_000 },
      );

      await workflowRuntime.dispatchSession({
        command: handoffFollowUp(
          "dpl_old_rolling",
          "Second message skips portal.",
          "delivery-roll-2",
        ),
        sessionId: anchor.runId,
      });
      await stream.nextTurn();
      expect(tracker.portalRunIds).toHaveLength(1);
    } finally {
      tracker.restore();
      patch.restore();
      stream.dispose();
      await workflowRuntime
        .dispatchSession({
          command: { deliveryId: "reset-portal-rolling", kind: "reset" },
          sessionId: anchor.runId,
        })
        .catch(() => {});
      await currentTestWorld().idle();
      await anchor.cancel().catch(() => {});
      await currentTestWorld().idle();
    }
  });
  expect(output.unexpected(workflowSdkNotice.unpinnedDelivery)).toEqual([]);
});
