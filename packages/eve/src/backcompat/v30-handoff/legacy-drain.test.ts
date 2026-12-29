import { dehydrateStepArguments, deriveRunPayloadKeys } from "@workflow/core/serialization";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createLegacyWorkflowDrainRuntime } from "#backcompat/v30-handoff/legacy-drain.js";
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import type { RunInput, SessionAuthContext } from "#channel/types.js";
import {
  EVE_SESSION_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { StrandedSessionOwnerError } from "#hosts/workflow/session-inbox/owner.js";
import { createMemoryWorld } from "#hosts/world/memory-world.js";
import { mintWorldRunId } from "#hosts/world/world-actor-io.js";
import type { WorldPort } from "#hosts/world/world-port.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { SessionStrandedError } from "#shared/session-stranded-error.js";

const aliceAuth: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "user",
};

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function encodeWorkflowMetadata(
  value: Record<string, unknown>,
  runId: string,
  keys?: Awaited<ReturnType<typeof deriveRunPayloadKeys>>,
): Promise<Uint8Array> {
  const bytes = await dehydrateStepArguments(value, runId, keys);
  if (!(bytes instanceof Uint8Array)) {
    throw new Error("Expected Workflow metadata serialization to produce Uint8Array.");
  }
  return bytes;
}

function createStrandedError(
  ownerRunId: string,
  logicalSessionId: string,
): StrandedSessionOwnerError {
  const now = new Date();
  return new StrandedSessionOwnerError({
    attributes: {
      [EVE_SESSION_ATTRIBUTE]: logicalSessionId,
      [EVE_VERSION_ATTRIBUTE]: "1.30.0",
    },
    createdAt: now,
    deploymentId: "dpl_130",
    runId: ownerRunId,
    status: "running",
    updatedAt: now,
    workflowName: "workflow//eve//workflowEntry",
  });
}

const dummySuccessor: RunInput = {
  adapter: { kind: "slack" },
  auth: aliceAuth,
  continuationToken: "slack:C500:T600",
  input: { message: "Continue after upgrade" },
};

describe("legacy Workflow drain runtime", () => {
  it("drains un-adopted legacy sessions, triggers session-prewarm for <1.31 owners, and forbids creating new sessions", async () => {
    const world = createMemoryWorld();
    cleanups.push(() => world.close());
    const oldRunId = mintWorldRunId(world);
    const stablePhysicalToken = sessionInboxHookToken(sessionCommandHookToken(oldRunId));
    const continuationToken = "slack:C300:T400";
    const continuationPhysicalToken = sessionInboxHookToken(continuationToken);

    await world.events.create(oldRunId, {
      eventData: {
        deploymentId: "dpl_130",
        executionContext: {},
        input: new TextEncoder().encode("{}"),
        startHook: { token: `eve:legacy:${oldRunId}` },
        workflowName: "workflow//eve//workflowEntry",
      },
      eventType: "run_created",
      specVersion: 9,
    });
    await world.events.create(oldRunId, {
      correlationId: "hook_inbox_1",
      eventData: {
        metadata: new TextEncoder().encode(JSON.stringify({ sessionId: oldRunId })),
        token: stablePhysicalToken,
      },
      eventType: "hook_created",
      specVersion: 9,
    });
    await world.events.create(oldRunId, {
      correlationId: "hook_cont_1",
      eventData: {
        metadata: new TextEncoder().encode(JSON.stringify({ sessionId: oldRunId })),
        token: continuationPhysicalToken,
      },
      eventType: "hook_created",
      specVersion: 9,
    });

    const resumed = vi.fn(async (_token: string, _payload: unknown) => {});
    const drain = createLegacyWorkflowDrainRuntime({
      resumeHook: resumed,
      world,
    });

    await expect(
      drain.createSession({
        adapter: { kind: "http" },
        auth: aliceAuth,
        input: { message: "Should fail" },
      }),
    ).rejects.toThrow(/cannot create new sessions/i);

    expect(await drain.hasRunnableOwner!(oldRunId)).toBe(true);
    expect(await drain.resolveContinuation(continuationToken)).toEqual({ sessionId: oldRunId });

    const sent = await drain.dispatchSession({
      command: {
        auth: aliceAuth,
        delivery: createChannelDeliveryMetadata({
          channelKind: "channel:eve",
          channelName: "eve",
          observedRevision: "dpl_131",
        }),
        kind: "send",
        payload: { message: "Drain this legacy session" },
      },
      sessionId: oldRunId,
    });
    expect(sent.status).toBe("accepted");
    if (sent.status !== "accepted") throw new Error("Expected accepted drain send");
    expect(sent.sessionId).toBe(oldRunId);

    expect(resumed).toHaveBeenCalledTimes(2);
    expect(resumed.mock.calls[0]?.[0]).toBe(stablePhysicalToken);
    expect(resumed.mock.calls[1]).toEqual([
      stablePhysicalToken,
      {
        expectedOwnerRunId: oldRunId,
        kind: "session-prewarm",
        targetDeploymentId: "dpl_131",
      },
    ]);

    resumed.mockClear();
    const contSent = await drain.dispatchContinuation({
      command: {
        deliveryId: "cancel-legacy-1",
        kind: "cancel",
      },
      continuationToken,
    });
    expect(contSent).toEqual({ sessionId: oldRunId, status: "accepted" });
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(resumed.mock.calls[0]?.[0]).toBe(continuationPhysicalToken);
  });

  it("hydrates Workflow-serialized devl and encrypted encr hook metadata so post-handoff legacy runs resolve their true logical sessionId", async () => {
    const base = createMemoryWorld();
    cleanups.push(() => base.close());
    const runKey = crypto.getRandomValues(new Uint8Array(32));
    const world: WorldPort = {
      ...base,
      getEncryptionKeyForRun: async () => runKey,
    };

    const logicalSessionId = mintWorldRunId(base);
    const ownerRunId = mintWorldRunId(base);
    const continuationToken = "slack:C400:T500";
    const continuationPhysicalToken = sessionInboxHookToken(continuationToken);
    const encryptedToken = "slack:C401:T501";
    const encryptedPhysicalToken = sessionInboxHookToken(encryptedToken);
    const stableLogicalToken = sessionInboxHookToken(sessionCommandHookToken(logicalSessionId));

    await base.events.create(ownerRunId, {
      eventData: {
        deploymentId: "dpl_130",
        executionContext: {},
        input: new TextEncoder().encode("{}"),
        startHook: { token: `eve:legacy:${ownerRunId}` },
        workflowName: "workflow//eve//workflowEntry",
      },
      eventType: "run_created",
      specVersion: 9,
    });

    const devlMetadata = await encodeWorkflowMetadata({ sessionId: logicalSessionId }, ownerRunId);
    expect(new TextDecoder().decode(devlMetadata.subarray(0, 4))).toBe("devl");

    const encrMetadata = await encodeWorkflowMetadata(
      { sessionId: logicalSessionId },
      ownerRunId,
      await deriveRunPayloadKeys(runKey),
    );
    expect(new TextDecoder().decode(encrMetadata.subarray(0, 4))).toBe("encr");

    await base.events.create(ownerRunId, {
      correlationId: "hook_cont_handoff",
      eventData: {
        metadata: devlMetadata,
        token: continuationPhysicalToken,
      },
      eventType: "hook_created",
      specVersion: 9,
    });
    await base.events.create(ownerRunId, {
      correlationId: "hook_cont_encrypted",
      eventData: {
        metadata: encrMetadata,
        token: encryptedPhysicalToken,
      },
      eventType: "hook_created",
      specVersion: 9,
    });

    const resumed = vi.fn(async (_token: string, _payload: unknown) => {});
    const drain = createLegacyWorkflowDrainRuntime({
      resumeHook: resumed,
      world,
    });

    expect(await drain.resolveContinuation(continuationToken)).toEqual({
      sessionId: logicalSessionId,
    });
    expect(await drain.resolveContinuation(encryptedToken)).toEqual({
      sessionId: logicalSessionId,
    });

    const dispatched = await drain.dispatchContinuation({
      command: {
        auth: aliceAuth,
        delivery: createChannelDeliveryMetadata({
          channelKind: "channel:slack",
          channelName: "slack",
          observedRevision: "dpl_131",
        }),
        kind: "send",
        payload: { message: "Post-handoff message" },
      },
      continuationToken,
    });
    expect(dispatched.status).toBe("accepted");
    if (dispatched.status !== "accepted") throw new Error("Expected accepted continuation send");
    expect(dispatched.sessionId).toBe(logicalSessionId);
    expect(resumed).toHaveBeenCalledTimes(2);
    expect(resumed.mock.calls[0]?.[0]).toBe(continuationPhysicalToken);
    expect(resumed.mock.calls[1]).toEqual([
      stableLogicalToken,
      {
        expectedOwnerRunId: ownerRunId,
        kind: "session-prewarm",
        targetDeploymentId: "dpl_131",
      },
    ]);
  });

  it("retires stranded legacy owners on reset and channel send with successor, and surfaces SessionStrandedError when a stranded session cannot be replaced", async () => {
    const world = createMemoryWorld();
    cleanups.push(() => world.close());

    const seedStranded = async (continuationToken: string) => {
      const logicalSessionId = mintWorldRunId(world);
      const ownerRunId = mintWorldRunId(world);
      await world.events.create(logicalSessionId, {
        eventData: {
          deploymentId: "dpl_130",
          executionContext: {},
          input: new TextEncoder().encode("{}"),
          startHook: { token: `eve:legacy:${logicalSessionId}` },
          workflowName: "workflow//eve//workflowEntry",
        },
        eventType: "run_created",
        specVersion: 9,
      });
      await world.events.create(ownerRunId, {
        eventData: {
          deploymentId: "dpl_130",
          executionContext: {},
          input: new TextEncoder().encode("{}"),
          startHook: { token: `eve:legacy:${ownerRunId}` },
          workflowName: "workflow//eve//workflowEntry",
        },
        eventType: "run_created",
        specVersion: 9,
      });
      await world.events.create(ownerRunId, {
        correlationId: `hook_${ownerRunId}`,
        eventData: {
          metadata: await encodeWorkflowMetadata({ sessionId: logicalSessionId }, ownerRunId),
          token: sessionInboxHookToken(continuationToken),
        },
        eventType: "hook_created",
        specVersion: 9,
      });
      await world.events.create(ownerRunId, {
        correlationId: `hook_stable_${ownerRunId}`,
        eventData: {
          metadata: await encodeWorkflowMetadata({ sessionId: logicalSessionId }, ownerRunId),
          token: sessionInboxHookToken(sessionCommandHookToken(logicalSessionId)),
        },
        eventType: "hook_created",
        specVersion: 9,
      });
      return { logicalSessionId, ownerRunId };
    };

    const resetToken = "slack:C500:T600";
    const resetSeed = await seedStranded(resetToken);
    const drainReset = createLegacyWorkflowDrainRuntime({
      resumeHook: async () => {
        throw createStrandedError(resetSeed.ownerRunId, resetSeed.logicalSessionId);
      },
      world,
    });

    const resetResult = await drainReset.dispatchContinuation({
      command: { deliveryId: "reset-1", kind: "reset", reason: "user" },
      continuationToken: resetToken,
    });
    expect(resetResult).toEqual({
      previousSessionId: resetSeed.logicalSessionId,
      status: "reset",
    });
    expect(world.runStatus(resetSeed.ownerRunId)).toBe("completed");
    expect(world.runStatus(resetSeed.logicalSessionId)).toBe("completed");
    expect(await drainReset.resolveContinuation(resetToken)).toBeUndefined();

    const sendToken = "slack:C501:T601";
    const sendSeed = await seedStranded(sendToken);
    const drainSend = createLegacyWorkflowDrainRuntime({
      resumeHook: async () => {
        throw createStrandedError(sendSeed.ownerRunId, sendSeed.logicalSessionId);
      },
      world,
    });

    await expect(
      drainSend.dispatchContinuation({
        command: {
          auth: aliceAuth,
          kind: "send",
          payload: { answers: [{ interactionId: "req_1", optionId: "approve" }] },
        },
        continuationToken: sendToken,
        successor: dummySuccessor,
      }),
    ).rejects.toBeInstanceOf(SessionStrandedError);
    expect(await drainSend.resolveContinuation(sendToken)).toEqual({
      sessionId: sendSeed.logicalSessionId,
    });

    const channelSendResult = await drainSend.dispatchContinuation({
      command: {
        auth: aliceAuth,
        kind: "send",
        payload: { message: "Fresh message on stranded channel" },
      },
      continuationToken: sendToken,
      successor: dummySuccessor,
    });
    expect(channelSendResult).toEqual({ status: "session_not_active" });
    expect(world.runStatus(sendSeed.ownerRunId)).toBe("completed");
    expect(await drainSend.resolveContinuation(sendToken)).toBeUndefined();

    const directToken = "slack:C502:T602";
    const directSeed = await seedStranded(directToken);
    const drainDirect = createLegacyWorkflowDrainRuntime({
      resumeHook: async () => {
        throw createStrandedError(directSeed.ownerRunId, directSeed.logicalSessionId);
      },
      world,
    });

    await expect(
      drainDirect.dispatchSession({
        command: { auth: aliceAuth, kind: "send", payload: { message: "Direct send" } },
        sessionId: directSeed.logicalSessionId,
      }),
    ).rejects.toBeInstanceOf(SessionStrandedError);
  });
});
