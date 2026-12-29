import { dehydrateStepArguments, deriveRunPayloadKeys } from "@workflow/core/serialization";
import { afterEach, describe, expect, it } from "vitest";

import {
  adoptLegacyV30SessionIntoWorldActorStep,
  LEGACY_SESSION_ALIAS_PREFIX,
  legacySessionAliasToken,
} from "#backcompat/v30-handoff/adopt-world-actor.js";
import { createLegacyV30ExternalHookDecoder } from "#backcompat/v30-handoff/wire-codec.js";
import type { Runtime, SessionAuthContext } from "#channel/types.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { createDurableSessionState } from "#execution/durable-session-store.js";
import {
  EVE_DIRECT_REPLY_ATTRIBUTE,
  EVE_STREAM_VERSION_ATTRIBUTE,
  EVE_TYPE_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { SESSION_AGENT_ATTRIBUTE } from "#execution/request-agent.js";
import {
  SESSION_ADDRESS_ATTRIBUTE,
  SESSION_MEMBERS_ATTRIBUTE,
  sessionMembersAttribute,
} from "#execution/session-members.js";
import {
  createMemoryRuntimeCompiledArtifactsSource,
  EMPTY_MODEL_METADATA,
} from "#execution/session/runtime-artifacts-source.js";
import { createDualHostedRuntime } from "#hosts/world/hosted-runtime.js";
import { createMemoryWorld } from "#hosts/world/memory-world.js";
import { createWorldActorRuntime } from "#hosts/world/world-actor.js";
import {
  ALIAS_TOKEN_PREFIX,
  createRunIo,
  mintWorldRunId,
  WORKFLOW_NAME,
} from "#hosts/world/world-actor-io.js";
import type { WorldPort, WorldQueueOptions } from "#hosts/world/world-port.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";
import { createScriptedModel } from "#testing/scripted-model.js";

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

async function createMemoryAgentSource(
  name: string,
  model: ReturnType<typeof createScriptedModel>["model"],
) {
  const compiled = await compileFromMemory({
    instructions: "Remember prior turns and answer concisely.",
    model: "openai/gpt-5.4",
    name,
  });
  const agentConfig = {
    ...compiled.agentConfig,
    model,
    modelContextWindowTokens: 128_000,
  };
  return createMemoryRuntimeCompiledArtifactsSource({
    agentConfig,
    appRoot: compiled.hostMetadata.appRoot,
    hostMetadata: compiled.hostMetadata,
    id: `${name}-source`,
    metadata: null,
    modelMetadata: EMPTY_MODEL_METADATA,
  });
}

async function readAllEvents(runtime: Runtime, sessionId: string): Promise<SessionStreamEvent[]> {
  const readable = await runtime.getEventStream(sessionId, { follow: false });
  const reader = readable.getReader();
  const events: SessionStreamEvent[] = [];
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      events.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return events;
}

async function waitForSettled(
  runtime: Runtime,
  sessionId: string,
  deliveryId: string,
): Promise<SessionStreamEvent[]> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const events = await readAllEvents(runtime, sessionId);
    if (
      events.some(
        (event) => event.type === "delivery.settled" && event.data.deliveryId === deliveryId,
      )
    ) {
      return events;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for delivery "${deliveryId}" on session "${sessionId}".`);
}

function replyTexts(events: readonly SessionStreamEvent[]): string[] {
  return events
    .filter(
      (event): event is Extract<SessionStreamEvent, { readonly type: "content.completed" }> =>
        event.type === "content.completed" &&
        event.data.phase === "reply" &&
        typeof event.data.value === "string",
    )
    .map((event) => String(event.data.value));
}

function makeV21Checkpoint(
  oldSessionId: string,
  channelToken: string,
  overrides: Partial<{
    readonly admittedDeliveryKeys: readonly string[];
    readonly serializedContext: Record<string, unknown>;
    readonly sessionTimeoutMs: number | false;
  }> = {},
) {
  return {
    admittedDeliveryKeys: overrides.admittedDeliveryKeys ?? ["d-130-done"],
    capabilities: { requestInput: true },
    history: [
      { content: "My secret code is 42.", role: "user" },
      { content: "I will remember 42.", role: "assistant" },
    ],
    serializedContext: overrides.serializedContext ?? {
      "eve.auth": aliceAuth,
      "eve.initiatorAuth": aliceAuth,
      customNote: "carried-over",
    },
    sessionState: createDurableSessionState({
      session: {
        compaction: {},
        continuationToken: channelToken,
        sessionId: oldSessionId,
        state: {},
      },
    }),
    ...(overrides.sessionTimeoutMs !== undefined && {
      sessionTimeoutMs: overrides.sessionTimeoutMs,
    }),
    version: 21,
  };
}

describe("1.30 -> WorldActor handoff adoption", () => {
  it("adopts a valid v21 1.30 handoff, restores channel binding/history/state/attributes, claims attemptKey lease without activating activationToken, and runs turns via oldSessionId and continuationToken", async () => {
    const world = createMemoryWorld();
    cleanups.push(() => world.close());
    const oldSessionId = mintWorldRunId(world);
    const channelToken = "slack:C100:T200";
    const readersAttr = sessionMembersAttribute({ auth: aliceAuth });

    await world.events.create(oldSessionId, {
      eventData: {
        allowReservedAttributes: true,
        attributes: {
          [SESSION_ADDRESS_ATTRIBUTE]: channelToken,
          [SESSION_AGENT_ATTRIBUTE]: "support",
          [SESSION_MEMBERS_ATTRIBUTE]: readersAttr,
        },
        deploymentId: "dpl_130",
        executionContext: {},
        input: new TextEncoder().encode("{}"),
        startHook: { token: `eve:legacy:${oldSessionId}` },
        workflowName: "workflow//eve//workflowEntry",
      },
      eventType: "run_created",
      specVersion: 9,
    });

    const activationCalls: { readonly payload: unknown; readonly token: string }[] = [];
    const activationToken = `${oldSessionId}:handoff:0`;
    const attemptKey = `${oldSessionId}:0`;
    const agentName = "adopt-agent";

    const adopted = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken,
        attemptKey,
        bufferedPayloads: {
          attemptKey,
          final: true,
          index: 0,
          kind: "handover",
          payloads: [{ deliveryId: "buffered-cancel-1", kind: "cancel", turnId: "old-turn" }],
        },
        checkpoint: makeV21Checkpoint(oldSessionId, channelToken, {
          serializedContext: {
            "eve.auth": aliceAuth,
            "eve.channel": {
              kind: "slack",
              state: { channelId: "C100", threadTs: "T200" },
            },
            "eve.initiatorAuth": aliceAuth,
            customNote: "carried-over",
          },
          sessionTimeoutMs: 3_600_000,
        }),
        hookTokens: [sessionCommandHookToken(oldSessionId), channelToken],
        kind: "handoff",
        reason: "prewarm",
        sessionId: oldSessionId,
      },
      {
        agentKey: agentName,
        resumeHook: async (token, payload) => {
          activationCalls.push({ payload, token });
        },
        world,
      },
    );

    expect(adopted.adopted).toBe(true);
    if (!adopted.adopted) throw new Error("Expected adoption to succeed");
    expect(adopted.runId.startsWith("wrun_")).toBe(true);
    expect(adopted.runId).not.toBe(oldSessionId);
    expect(activationCalls).toEqual([]);
    expect(world.hasHook(`eve:handoff:lease:${attemptKey}`)).toBe(true);

    const newRun = await world.runs.get(adopted.runId, { resolveData: "none" });
    expect((newRun as { readonly workflowName?: string }).workflowName).toBe(WORKFLOW_NAME);
    expect(newRun.attributes?.[EVE_TYPE_ATTRIBUTE]).toBe("session");
    expect(newRun.attributes?.[EVE_STREAM_VERSION_ATTRIBUTE]).toBe("27");
    expect(newRun.attributes?.[EVE_DIRECT_REPLY_ATTRIBUTE]).toBe("1");
    expect(newRun.attributes?.[SESSION_MEMBERS_ATTRIBUTE]).toBe(readersAttr);
    expect(newRun.attributes?.[SESSION_ADDRESS_ATTRIBUTE]).toBe(channelToken);
    expect(newRun.attributes?.[SESSION_AGENT_ATTRIBUTE]).toBe("support");

    const io = createRunIo({ world }, 9);
    expect(legacySessionAliasToken(oldSessionId)).toBe(
      `${LEGACY_SESSION_ALIAS_PREFIX}${oldSessionId}`,
    );
    expect(await io.resolveContinuationAlias(legacySessionAliasToken(oldSessionId))).toBe(
      adopted.runId,
    );
    expect(await io.resolveContinuationAlias(channelToken)).toBe(adopted.runId);

    const seededHandle = await io.open(adopted.runId, false);
    expect(seededHandle).toBeDefined();
    const seededView = await io.load(seededHandle!);
    expect(seededView.record?.deliveredIds).toEqual(["d-130-done", "ik:d-130-done"]);
    expect(seededView.record?.auth?.current).toEqual(aliceAuth);
    expect(seededView.record?.userState).toEqual({ customNote: "carried-over" });
    expect(seededView.record?.harnessState?.["eve.capabilities"]).toEqual({ requestInput: true });
    expect(seededView.record?.channel).toEqual({
      auth: aliceAuth,
      channelKey: "slack",
      continuationToken: channelToken,
      dispatchedSeq: -1,
      state: { channelId: "C100", threadTs: "T200" },
    });

    const seenPrompts: string[] = [];
    const scripted = createScriptedModel((call) => {
      const serialized = JSON.stringify(call.prompt);
      seenPrompts.push(serialized);
      return serialized.includes("Follow up on Slack")
        ? "Continued over channel token."
        : "Your secret code is 42.";
    });
    const source = await createMemoryAgentSource(agentName, scripted.model);
    const dual = createDualHostedRuntime({ compiledArtifactsSource: source, world });
    cleanups.push(() => dual.close());

    const byOldId = await dual.dispatchSession({
      command: {
        auth: aliceAuth,
        kind: "send",
        payload: { message: "What is my code?" },
      },
      sessionId: oldSessionId,
    });
    expect(byOldId.status).toBe("accepted");
    if (byOldId.status !== "accepted") throw new Error("Expected accepted send by oldSessionId");
    expect(byOldId.sessionId).toBe(adopted.runId);

    const eventsAfterOldId = await waitForSettled(dual, oldSessionId, byOldId.deliveryId!);
    expect(replyTexts(eventsAfterOldId)).toEqual(["Your secret code is 42."]);
    expect(seenPrompts[0]).toContain("My secret code is 42.");

    expect(await dual.resolveContinuation(channelToken)).toEqual({ sessionId: adopted.runId });
    const byContinuation = await dual.dispatchContinuation({
      command: {
        auth: aliceAuth,
        kind: "send",
        payload: { message: "Follow up on Slack" },
      },
      continuationToken: channelToken,
    });
    expect(byContinuation.status).toBe("accepted");
    if (byContinuation.status !== "accepted") {
      throw new Error("Expected accepted send by continuationToken");
    }
    expect(byContinuation.sessionId).toBe(adopted.runId);

    const eventsAfterContinuation = await waitForSettled(
      dual,
      oldSessionId,
      byContinuation.deliveryId!,
    );
    expect(replyTexts(eventsAfterContinuation)).toEqual([
      "Your secret code is 42.",
      "Continued over channel token.",
    ]);
  });

  it("follows the 1.30 takeover protocol: force-claims aliases and disposes them while keeping the stable hook claimed for handover parts, and respects an already-fenced attemptKey", async () => {
    const base = createMemoryWorld();
    cleanups.push(() => base.close());
    const oldSessionId = mintWorldRunId(base);
    const channelToken = "slack:C101:T201";
    const stablePhysical = sessionInboxHookToken(sessionCommandHookToken(oldSessionId));
    const aliasPhysical = sessionInboxHookToken(channelToken);
    const legacyHooks = new Map<string, { readonly hookId: string; readonly runId: string }>([
      [stablePhysical, { hookId: "hook_legacy_stable", runId: oldSessionId }],
      [aliasPhysical, { hookId: "hook_legacy_alias", runId: oldSessionId }],
    ]);
    const forceClaims: string[] = [];
    const disposedIds: string[] = [];

    const world: WorldPort = {
      ...base,
      capabilities: {
        ...base.capabilities,
        hookForceClaim: true,
      } as WorldPort["capabilities"],
      events: {
        ...base.events,
        async create(runId, data, params) {
          const raw = data as {
            readonly correlationId?: string;
            readonly eventData?: { readonly force?: boolean; readonly token?: string };
            readonly eventType: string;
          };
          if (raw.eventType === "hook_created" && raw.eventData?.force === true) {
            const token = raw.eventData.token!;
            forceClaims.push(token);
            legacyHooks.set(token, { hookId: raw.correlationId!, runId });
            return {
              event: { eventId: "evnt_00000000000000000000000099", eventType: "hook_created" },
            };
          }
          if (raw.eventType === "hook_disposed") {
            disposedIds.push(raw.correlationId!);
            for (const [token, entry] of legacyHooks) {
              if (entry.hookId === raw.correlationId) legacyHooks.delete(token);
            }
            return {
              event: { eventId: "evnt_00000000000000000000000100", eventType: "hook_disposed" },
            };
          }
          return await base.events.create(runId, data, params);
        },
      },
      hooks: {
        async getByToken(token) {
          const legacy = legacyHooks.get(token);
          if (legacy !== undefined) return { ...legacy, token };
          return await base.hooks.getByToken(token);
        },
      },
    };

    const activationCalls: unknown[] = [];
    const attemptKey = `${oldSessionId}:0`;
    const adopted = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken: `${oldSessionId}:handoff:0`,
        attemptKey,
        checkpoint: makeV21Checkpoint(oldSessionId, channelToken),
        hookTokens: [sessionCommandHookToken(oldSessionId), channelToken],
        kind: "handoff",
        reason: "prewarm",
        sessionId: oldSessionId,
      },
      {
        agentKey: "takeover-agent",
        resumeHook: async (token, payload) => {
          activationCalls.push({ payload, token });
        },
        world,
      },
    );

    expect(adopted.adopted).toBe(true);
    if (!adopted.adopted) throw new Error("Expected adoption to succeed");
    expect(activationCalls).toEqual([]);
    expect(forceClaims).toEqual([aliasPhysical, stablePhysical]);
    expect(disposedIds).toHaveLength(1);
    expect(legacyHooks.has(aliasPhysical)).toBe(false);
    expect(legacyHooks.get(stablePhysical)?.runId).toBe(adopted.runId);

    const fencedSessionId = mintWorldRunId(base);
    const fencedAttemptKey = `${fencedSessionId}:1`;
    await base.events.create(fencedSessionId, {
      eventData: {
        deploymentId: "dpl_130",
        executionContext: {},
        input: new TextEncoder().encode("{}"),
        startHook: { token: `eve:legacy:${fencedSessionId}` },
        workflowName: "workflow//eve//workflowEntry",
      },
      eventType: "run_created",
      specVersion: 9,
    });
    await base.events.create(fencedSessionId, {
      correlationId: "hook_lease_owner",
      eventData: { token: `eve:handoff:lease:${fencedAttemptKey}` },
      eventType: "hook_created",
      specVersion: 9,
    });

    const fencedResult = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken: `${fencedSessionId}:handoff:1`,
        attemptKey: fencedAttemptKey,
        checkpoint: makeV21Checkpoint(fencedSessionId, "slack:C999:T999"),
        hookTokens: [sessionCommandHookToken(fencedSessionId)],
        kind: "handoff",
        sessionId: fencedSessionId,
      },
      { agentKey: "takeover-agent", world },
    );
    expect(fencedResult).toEqual({ adopted: false, reason: "attempt-fenced" });
    expect(base.hasHook(`${ALIAS_TOKEN_PREFIX}${legacySessionAliasToken(fencedSessionId)}`)).toBe(
      false,
    );
  });

  it("rejects pre-v21 checkpoints cleanly with 1.30 checkpoint-version verdict without claiming aliases", async () => {
    const world = createMemoryWorld();
    cleanups.push(() => world.close());
    const oldSessionId = mintWorldRunId(world);
    const channelToken = "slack:C200:T300";
    const confirmations: { readonly payload: unknown; readonly token: string }[] = [];

    const rejected = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken: `${oldSessionId}:handoff:0`,
        checkpoint: {
          admittedDeliveryKeys: [],
          history: [],
          serializedContext: {},
          sessionState: createDurableSessionState({
            session: {
              compaction: {},
              continuationToken: channelToken,
              sessionId: oldSessionId,
              state: {},
            },
          }),
          version: 20,
        },
        hookTokens: [sessionCommandHookToken(oldSessionId), channelToken],
        kind: "handoff",
        sessionId: oldSessionId,
      },
      {
        resumeHook: async (token, payload) => {
          confirmations.push({ payload, token });
        },
        world,
      },
    );

    expect(rejected).toEqual({ adopted: false, reason: "unsupported-checkpoint" });
    expect(confirmations).toEqual([
      {
        payload: {
          kind: "incompatible",
          payloads: [],
          reason: "checkpoint-version",
        },
        token: `${oldSessionId}:handoff:0`,
      },
    ]);
    expect(world.hasHook(`${ALIAS_TOKEN_PREFIX}${legacySessionAliasToken(oldSessionId)}`)).toBe(
      false,
    );
    expect(world.hasHook(`${ALIAS_TOKEN_PREFIX}${channelToken}`)).toBe(false);
  });

  it("recovers buffered delivery and wake idempotently when the first io.post throws and the step retries", async () => {
    const base = createMemoryWorld();
    cleanups.push(() => base.close());
    const oldSessionId = mintWorldRunId(base);
    const channelToken = "slack:C400:T500";
    let failNextPost = true;
    const queued: { readonly message: unknown; readonly options?: WorldQueueOptions }[] = [];

    const world: WorldPort = {
      ...base,
      events: {
        ...base.events,
        async create(runId, data, params) {
          if (data.eventType === "hook_received" && failNextPost) {
            failNextPost = false;
            throw new Error("Transient mailbox post failure");
          }
          return await base.events.create(runId, data, params);
        },
      },
      async queue(topic, message, options) {
        queued.push({ message, options });
        return await base.queue(topic, message, options);
      },
    };

    const handoffInput = {
      activationToken: `${oldSessionId}:handoff:0`,
      bufferedPayloads: {
        attemptKey: `${oldSessionId}:0`,
        final: true,
        index: 0,
        kind: "handover",
        payloads: [{ kind: "send", payload: { message: "Buffered follow-up" } }],
      },
      checkpoint: makeV21Checkpoint(oldSessionId, channelToken),
      delivery: {
        auth: aliceAuth,
        kind: "deliver" as const,
        payloads: [{ message: "Triggering message" }],
      },
      hookTokens: [sessionCommandHookToken(oldSessionId), channelToken],
      kind: "handoff" as const,
      sessionId: oldSessionId,
    };

    await expect(
      adoptLegacyV30SessionIntoWorldActorStep(handoffInput, { agentKey: "retry-agent", world }),
    ).rejects.toThrow("Transient mailbox post failure");

    const retryResult = await adoptLegacyV30SessionIntoWorldActorStep(handoffInput, {
      agentKey: "retry-agent",
      world,
    });
    expect(retryResult.adopted).toBe(true);
    if (!retryResult.adopted) throw new Error("Expected retry adoption to succeed");

    const io = createRunIo({ world: base }, 9);
    expect(await io.resolveContinuationAlias(channelToken)).toBe(retryResult.runId);
    const handle = (await io.open(retryResult.runId, false))!;
    const loaded = await io.load(handle);
    expect(loaded.record?.pendingInputs).toHaveLength(2);
    expect(loaded.record?.pendingInputs.map((entry) => entry.deliveryId)).toEqual([
      `handover:${oldSessionId}:0`,
      `handover:${oldSessionId}:1`,
    ]);
    expect(loaded.record?.pendingInputs.map((entry) => entry.message)).toEqual([
      "Triggering message",
      "Buffered follow-up",
    ]);
    expect(queued).toHaveLength(1);
    expect(
      (queued[0]?.message as { readonly input?: { readonly reason?: string } })?.input?.reason,
    ).toBe("handover");

    const secondRetry = await adoptLegacyV30SessionIntoWorldActorStep(handoffInput, {
      agentKey: "retry-agent",
      world,
    });
    expect(secondRetry).toEqual(retryResult);
    const afterSecondRetry = await io.load(handle);
    expect(afterSecondRetry.record?.pendingInputs).toHaveLength(2);
  });

  it("schedules a delayed or immediate alarm wake when adopting a parked session with idleTimeoutAt and no buffered payloads", async () => {
    const base = createMemoryWorld();
    cleanups.push(() => base.close());
    const queued: { readonly message: unknown; readonly options?: WorldQueueOptions }[] = [];
    const world: WorldPort = {
      ...base,
      async queue(topic, message, options) {
        queued.push({ message, options });
        return await base.queue(topic, message, options);
      },
    };

    const futureSessionId = mintWorldRunId(base);
    const futureDeadline = new Date(Date.now() + 90_000);
    const futureAdopted = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken: `${futureSessionId}:handoff:0`,
        checkpoint: makeV21Checkpoint(futureSessionId, "slack:C600:T700"),
        hookTokens: [sessionCommandHookToken(futureSessionId), "slack:C600:T700"],
        kind: "handoff",
        reason: "prewarm",
        sessionId: futureSessionId,
        sessionTimeoutDeadline: futureDeadline,
      },
      { agentKey: "alarm-agent", world },
    );
    expect(futureAdopted.adopted).toBe(true);
    if (!futureAdopted.adopted) throw new Error("Expected future parked adoption");

    const io = createRunIo({ world: base }, 9);
    const futureRecord = (await io.load((await io.open(futureAdopted.runId, false))!)).record;
    expect(futureRecord?.idleTimeoutAt).toBe(futureDeadline.getTime());
    expect(futureRecord?.wakeAt).toBe(futureDeadline.getTime());
    expect(queued).toHaveLength(1);
    expect(queued[0]?.message).toMatchObject({
      input: {
        agentKey: "alarm-agent",
        eve: 1,
        reason: "alarm",
        sessionId: futureAdopted.runId,
        wakeAt: futureDeadline.getTime(),
      },
    });
    expect(queued[0]?.options?.delaySeconds).toBeGreaterThan(0);
    expect(queued[0]?.options?.idempotencyKey).toBe(
      `wake:${futureAdopted.runId}:${futureDeadline.getTime()}`,
    );

    const expiredSessionId = mintWorldRunId(base);
    const pastDeadline = new Date(Date.now() - 10_000);
    const pastAdopted = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken: `${expiredSessionId}:handoff:0`,
        checkpoint: makeV21Checkpoint(expiredSessionId, "slack:C601:T701"),
        hookTokens: [sessionCommandHookToken(expiredSessionId), "slack:C601:T701"],
        kind: "handoff",
        reason: "prewarm",
        sessionId: expiredSessionId,
        sessionTimeoutDeadline: pastDeadline,
      },
      { agentKey: "alarm-agent", world },
    );
    expect(pastAdopted.adopted).toBe(true);
    expect(queued).toHaveLength(2);
    expect(queued[1]?.options?.delaySeconds).toBe(0);
  });

  it("rethrows transient world.runs.get failures instead of creating an attribute-less run", async () => {
    const base = createMemoryWorld();
    cleanups.push(() => base.close());
    const oldSessionId = mintWorldRunId(base);
    const world: WorldPort = {
      ...base,
      runs: {
        ...base.runs,
        async get(runId, params) {
          if (runId === oldSessionId) {
            throw Object.assign(new Error("503 Service Unavailable"), {
              name: "WorkflowWorldError",
            });
          }
          return await base.runs.get(runId, params);
        },
      },
    };

    await expect(
      adoptLegacyV30SessionIntoWorldActorStep(
        {
          activationToken: `${oldSessionId}:handoff:0`,
          checkpoint: makeV21Checkpoint(oldSessionId, "slack:C700:T800"),
          hookTokens: [sessionCommandHookToken(oldSessionId), "slack:C700:T800"],
          kind: "handoff",
          sessionId: oldSessionId,
        },
        { agentKey: "idor-agent", world },
      ),
    ).rejects.toThrow("503 Service Unavailable");

    expect(base.listActiveRunIds()).toEqual([]);
  });

  it("completes the losing run on ContinuationAliasConflictError and returns the winner", async () => {
    const base = createMemoryWorld();
    cleanups.push(() => base.close());
    const oldSessionId = mintWorldRunId(base);
    const channelToken = "slack:C800:T900";
    const legacyAlias = legacySessionAliasToken(oldSessionId);
    const io = createRunIo({ world: base }, 9);
    const winnerRunId = mintWorldRunId(base);
    await io.seedSession(
      winnerRunId,
      {
        compaction: {},
        continuationToken: channelToken,
        fence: 0,
        historyChunkIds: [],
        pendingInputs: [],
        schemaVersion: 1,
        sessionId: winnerRunId,
        state: {},
        updatedAt: Date.now(),
      },
      { createOptions: { fresh: true, runId: winnerRunId } },
    );

    let injectedRace = false;
    const world: WorldPort = {
      ...base,
      events: {
        ...base.events,
        async create(runId, data, params) {
          if (
            !injectedRace &&
            data.eventType === "hook_created" &&
            data.eventData.token === `${ALIAS_TOKEN_PREFIX}${legacyAlias}` &&
            runId !== winnerRunId
          ) {
            injectedRace = true;
            await io.bindContinuationAlias(winnerRunId, legacyAlias);
          }
          return await base.events.create(runId, data, params);
        },
      },
    };

    const result = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken: `${oldSessionId}:handoff:0`,
        checkpoint: makeV21Checkpoint(oldSessionId, channelToken),
        delivery: {
          auth: aliceAuth,
          kind: "deliver",
          payloads: [{ message: "Race delivery" }],
        },
        hookTokens: [sessionCommandHookToken(oldSessionId), channelToken],
        kind: "handoff",
        sessionId: oldSessionId,
      },
      { agentKey: "race-agent", world },
    );

    expect(result).toEqual({ adopted: true, runId: winnerRunId, sessionId: winnerRunId });
    const losingRunIds = base.listActiveRunIds().filter((id) => id !== winnerRunId);
    expect(losingRunIds).toEqual([]);
    expect(await io.resolveContinuationAlias(channelToken)).toBe(winnerRunId);
    const winnerView = await io.load((await io.open(winnerRunId, false))!);
    expect(winnerView.record?.pendingInputs.map((entry) => entry.message)).toEqual([
      "Race delivery",
    ]);
  });

  it("receives and processes 1.30 post-takeover handover parts on the claimed stable hook with zero loss and disposes it once final is committed", async () => {
    const base = createMemoryWorld();
    cleanups.push(() => base.close());
    const oldSessionId = mintWorldRunId(base);
    const channelToken = "slack:C900:T950";
    const stablePhysical = sessionInboxHookToken(sessionCommandHookToken(oldSessionId));
    const aliasPhysical = sessionInboxHookToken(channelToken);
    const legacyHooks = new Map<string, { readonly hookId: string; readonly runId: string }>([
      [stablePhysical, { hookId: "hook_legacy_stable_post", runId: oldSessionId }],
      [aliasPhysical, { hookId: "hook_legacy_alias_post", runId: oldSessionId }],
    ]);
    const disposedIds: string[] = [];
    const deferredWakes: {
      readonly message: unknown;
      readonly options?: WorldQueueOptions;
      readonly topic: string;
    }[] = [];

    const world: WorldPort = {
      ...base,
      capabilities: {
        ...base.capabilities,
        hookForceClaim: true,
      } as WorldPort["capabilities"],
      events: {
        ...base.events,
        async create(runId, data, params) {
          const raw = data as {
            readonly correlationId?: string;
            readonly eventData?: {
              readonly force?: boolean;
              readonly metadata?: Uint8Array;
              readonly token?: string;
            };
            readonly eventType: string;
            readonly specVersion: number;
          };
          if (raw.eventType === "hook_created" && raw.eventData?.force === true) {
            const token = raw.eventData.token!;
            const hookId = raw.correlationId!;
            legacyHooks.set(token, { hookId, runId });
            return await base.events.create(
              runId,
              {
                correlationId: hookId,
                eventData: {
                  ...(raw.eventData.metadata !== undefined && {
                    metadata: raw.eventData.metadata,
                  }),
                  token,
                },
                eventType: "hook_created",
                specVersion: raw.specVersion,
              },
              params,
            );
          }
          if (raw.eventType === "hook_disposed") {
            disposedIds.push(raw.correlationId!);
            for (const [token, entry] of legacyHooks) {
              if (entry.hookId === raw.correlationId) legacyHooks.delete(token);
            }
            return await base.events.create(runId, data, params);
          }
          return await base.events.create(runId, data, params);
        },
      },
      hooks: {
        async getByToken(token) {
          const legacy = legacyHooks.get(token);
          if (legacy !== undefined) return { ...legacy, token };
          return await base.hooks.getByToken(token);
        },
      },
      async queue(topic, message, options) {
        if ((options?.delaySeconds ?? 0) > 0) {
          deferredWakes.push({ message, options, topic });
          return {};
        }
        return await base.queue(topic, message, options);
      },
    };

    const agentName = "post-takeover-agent";
    const attemptKey = `${oldSessionId}:0`;
    const adopted = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken: `${oldSessionId}:handoff:0`,
        attemptKey,
        checkpoint: makeV21Checkpoint(oldSessionId, channelToken),
        hookTokens: [sessionCommandHookToken(oldSessionId), channelToken],
        kind: "handoff",
        reason: "prewarm",
        sessionId: oldSessionId,
      },
      { agentKey: agentName, world },
    );

    expect(adopted.adopted).toBe(true);
    if (!adopted.adopted) throw new Error("Expected adoption to succeed");
    expect(legacyHooks.has(aliasPhysical)).toBe(false);
    const claimedStable = legacyHooks.get(stablePhysical);
    expect(claimedStable?.runId).toBe(adopted.runId);
    expect(deferredWakes).toHaveLength(1);
    expect(deferredWakes[0]?.options?.idempotencyKey).toBe(
      `handover-drain:${adopted.runId}:${oldSessionId}`,
    );

    const utf8 = new TextEncoder();
    const part0Devl = utf8.encode(
      `devl${JSON.stringify([
        { attemptKey: 2, index: 3, kind: 1, payloads: 4 },
        "handover",
        attemptKey,
        0,
        [5],
        { auth: 9, kind: 6, payload: 7 },
        "send",
        { answers: -1, message: 8 },
        "Buffered after takeover part 0",
        { attributes: 13, authenticator: 10, principalId: 11, principalType: 12 },
        "test",
        "alice",
        "user",
        {},
      ])}`,
    );
    const part1Json = utf8.encode(
      JSON.stringify({
        attemptKey,
        final: true,
        index: 1,
        kind: "handover",
        payloads: [
          {
            auth: aliceAuth,
            kind: "deliver",
            payloads: [
              { message: "Buffered after takeover part 1a" },
              { message: "Buffered after takeover part 1b" },
            ],
          },
          { kind: "compact" },
        ],
      }),
    );

    const resolvedStable = await world.hooks.getByToken(stablePhysical);
    expect(resolvedStable.runId).toBe(adopted.runId);
    await world.events.create(
      resolvedStable.runId,
      {
        correlationId: resolvedStable.hookId!,
        eventData: { payload: part0Devl, token: stablePhysical },
        eventType: "hook_received",
        specVersion: 9,
      },
      { inBand: false },
    );
    await world.events.create(
      resolvedStable.runId,
      {
        correlationId: resolvedStable.hookId!,
        eventData: { payload: part0Devl, token: stablePhysical },
        eventType: "hook_received",
        specVersion: 9,
      },
      { inBand: false },
    );
    await world.events.create(
      resolvedStable.runId,
      {
        correlationId: resolvedStable.hookId!,
        eventData: { payload: part1Json, token: stablePhysical },
        eventType: "hook_received",
        specVersion: 9,
      },
      { inBand: false },
    );

    const io = createRunIo(
      { decodeExternalHookPayload: createLegacyV30ExternalHookDecoder(world), world },
      9,
    );
    const handle = (await io.open(adopted.runId, false))!;
    const loaded = await io.load(handle);
    expect(loaded.record?.pendingInputs.map((entry) => entry.deliveryId)).toEqual([
      `handover:${oldSessionId}:part:0:0`,
      `handover:${oldSessionId}:part:1:0`,
      `handover:${oldSessionId}:part:1:1`,
    ]);
    expect(loaded.record?.pendingInputs.map((entry) => entry.message)).toEqual([
      "Buffered after takeover part 0",
      "Buffered after takeover part 1a",
      "Buffered after takeover part 1b",
    ]);
    expect(loaded.record?.pendingControls).toEqual([
      { control: "compact", id: `handover:${oldSessionId}:part:1:2` },
    ]);

    const seenPrompts: string[] = [];
    const scripted = createScriptedModel((call) => {
      const serialized = JSON.stringify(call.prompt);
      seenPrompts.push(serialized);
      return `Processed post-takeover batch (${seenPrompts.length}).`;
    });
    const source = await createMemoryAgentSource(agentName, scripted.model);
    const dual = createDualHostedRuntime({ compiledArtifactsSource: source, world });
    cleanups.push(() => dual.close());
    await dual.registerQueueHandler();

    const wake = deferredWakes[0]!;
    await base.queue(wake.topic, wake.message, { delaySeconds: 0 });
    const events = await waitForSettled(dual, oldSessionId, `handover:${oldSessionId}:part:1:1`);

    expect(
      events.some(
        (event) =>
          event.type === "delivery.settled" &&
          event.data.deliveryId === `handover:${oldSessionId}:part:0:0`,
      ),
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === "delivery.settled" &&
          event.data.deliveryId === `handover:${oldSessionId}:part:1:0`,
      ),
    ).toBe(true);
    expect(seenPrompts.join("\n")).toContain("My secret code is 42.");
    expect(seenPrompts.join("\n")).toContain("Buffered after takeover part 0");
    expect(seenPrompts.join("\n")).toContain("Buffered after takeover part 1a");
    expect(seenPrompts.join("\n")).toContain("Buffered after takeover part 1b");
    expect(replyTexts(events).length).toBeGreaterThanOrEqual(1);
    expect(legacyHooks.has(stablePhysical)).toBe(false);
    expect(disposedIds).toContain(claimedStable!.hookId);
  });

  it("fences out a losing successor before exposing aliases, posting buffered payloads, or enqueueing wakes when claimHandoffLease loses a race", async () => {
    const base = createMemoryWorld();
    cleanups.push(() => base.close());
    const oldSessionId = mintWorldRunId(base);
    const channelToken = "slack:C950:T960";
    const attemptKey = `${oldSessionId}:race-0`;
    const leaseToken = `eve:handoff:lease:${attemptKey}`;

    const competingRunId = mintWorldRunId(base);
    await base.events.create(competingRunId, {
      eventData: {
        deploymentId: "dpl_130",
        executionContext: {},
        input: new TextEncoder().encode("{}"),
        startHook: { token: `eve:legacy:${competingRunId}` },
        workflowName: "workflow//eve//workflowEntry",
      },
      eventType: "run_created",
      specVersion: 9,
    });

    let injectedLeaseRace = false;
    const queued: { readonly message: unknown; readonly options?: WorldQueueOptions }[] = [];
    const postedMail: string[] = [];

    const world: WorldPort = {
      ...base,
      events: {
        ...base.events,
        async create(runId, data, params) {
          if (
            !injectedLeaseRace &&
            data.eventType === "hook_created" &&
            data.eventData.token === leaseToken &&
            runId !== competingRunId
          ) {
            injectedLeaseRace = true;
            await base.events.create(competingRunId, {
              correlationId: "hook_competing_lease",
              eventData: { token: leaseToken },
              eventType: "hook_created",
              specVersion: 9,
            });
          }
          if (data.eventType === "hook_received") {
            postedMail.push(runId);
          }
          return await base.events.create(runId, data, params);
        },
      },
      async queue(topic, message, options) {
        queued.push({ message, options });
        return await base.queue(topic, message, options);
      },
    };

    const result = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken: `${oldSessionId}:handoff:0`,
        attemptKey,
        bufferedPayloads: {
          attemptKey,
          final: true,
          index: 0,
          kind: "handover",
          payloads: [{ kind: "send", payload: { message: "Should not be posted" } }],
        },
        checkpoint: makeV21Checkpoint(oldSessionId, channelToken),
        delivery: {
          auth: aliceAuth,
          kind: "deliver",
          payloads: [{ message: "Should not be posted either" }],
        },
        hookTokens: [sessionCommandHookToken(oldSessionId), channelToken],
        kind: "handoff",
        sessionId: oldSessionId,
      },
      { agentKey: "lease-race-agent", world },
    );

    expect(injectedLeaseRace).toBe(true);
    expect(result).toEqual({ adopted: false, reason: "attempt-fenced" });
    expect(base.listActiveRunIds()).toEqual([competingRunId]);
    expect(base.hasHook(`${ALIAS_TOKEN_PREFIX}${legacySessionAliasToken(oldSessionId)}`)).toBe(
      false,
    );
    expect(base.hasHook(`${ALIAS_TOKEN_PREFIX}${channelToken}`)).toBe(false);
    expect(postedMail).toEqual([]);
    expect(queued).toEqual([]);
  });

  it("preserves deliveryMetadata deliveryIds and keeps multi-payload deliver envelopes with a shared idempotencyKey intact", async () => {
    const world = createMemoryWorld();
    cleanups.push(() => world.close());
    const oldSessionId = mintWorldRunId(world);
    const channelToken = "slack:C960:T970";

    const adopted = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken: `${oldSessionId}:handoff:0`,
        bufferedPayloads: {
          attemptKey: `${oldSessionId}:0`,
          final: true,
          index: 0,
          kind: "handover",
          payloads: [
            {
              auth: aliceAuth,
              idempotencyKey: "batch-idem-2",
              kind: "deliver",
              payloads: [{ message: "Third payload" }, { message: "Fourth payload" }],
            },
          ],
        },
        checkpoint: makeV21Checkpoint(oldSessionId, channelToken),
        delivery: {
          auth: aliceAuth,
          deliveryMetadata: [
            {
              channelKind: "slack",
              channelName: "slack",
              deliveryId: "orig-del-0",
              payloadIndex: 0,
            },
            {
              channelKind: "slack",
              channelName: "slack",
              deliveryId: "orig-del-1",
              payloadIndex: 1,
            },
          ],
          idempotencyKey: "batch-idem-1",
          kind: "deliver",
          payloads: [{ message: "First payload" }, { message: "Second payload" }],
        },
        hookTokens: [sessionCommandHookToken(oldSessionId), channelToken],
        kind: "handoff",
        sessionId: oldSessionId,
      },
      { agentKey: "multi-deliver-agent", world },
    );

    expect(adopted.adopted).toBe(true);
    if (!adopted.adopted) throw new Error("Expected adoption to succeed");

    const io = createRunIo({ world }, 9);
    const handle = (await io.open(adopted.runId, false))!;
    const loaded = await io.load(handle);
    expect(loaded.record?.pendingInputs.map((entry) => entry.deliveryId)).toEqual([
      "orig-del-0",
      "orig-del-1",
      `handover:${oldSessionId}:0`,
      `handover:${oldSessionId}:1`,
    ]);
    expect(loaded.record?.pendingInputs.map((entry) => entry.idempotencyKey)).toEqual([
      "batch-idem-1",
      "batch-idem-1",
      "batch-idem-2",
      "batch-idem-2",
    ]);
    expect(loaded.record?.pendingInputs.map((entry) => entry.message)).toEqual([
      "First payload",
      "Second payload",
      "Third payload",
      "Fourth payload",
    ]);
  });

  it("deduplicates retries of already-admitted 1.30 delivery keys via ik:<key> idempotency lookup", async () => {
    const world = createMemoryWorld();
    cleanups.push(() => world.close());
    const oldSessionId = mintWorldRunId(world);
    const channelToken = "slack:C970:T980";
    const agentName = "idem-dedupe-agent";

    const adopted = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken: `${oldSessionId}:handoff:0`,
        checkpoint: makeV21Checkpoint(oldSessionId, channelToken, {
          admittedDeliveryKeys: ["idem-130-done"],
        }),
        hookTokens: [sessionCommandHookToken(oldSessionId), channelToken],
        kind: "handoff",
        sessionId: oldSessionId,
      },
      { agentKey: agentName, world },
    );
    expect(adopted.adopted).toBe(true);
    if (!adopted.adopted) throw new Error("Expected adoption to succeed");

    const seenPrompts: string[] = [];
    const scripted = createScriptedModel((call) => {
      seenPrompts.push(JSON.stringify(call.prompt));
      return "Fresh turn reply.";
    });
    const source = await createMemoryAgentSource(agentName, scripted.model);
    const dual = createDualHostedRuntime({ compiledArtifactsSource: source, world });
    cleanups.push(() => dual.close());

    await dual.dispatchSession({
      command: {
        auth: aliceAuth,
        delivery: {
          channelKind: "channel:eve",
          channelName: "eve",
          deliveryId: "retry-new-delivery-id",
        },
        idempotencyKey: "idem-130-done",
        kind: "send",
        payload: { message: "Duplicate retry from 1.30" },
      },
      sessionId: oldSessionId,
    });

    const fresh = await dual.dispatchSession({
      command: {
        auth: aliceAuth,
        idempotencyKey: "idem-new-turn",
        kind: "send",
        payload: { message: "Fresh turn after upgrade" },
      },
      sessionId: oldSessionId,
    });
    expect(fresh.status).toBe("accepted");
    if (fresh.status !== "accepted") throw new Error("Expected accepted fresh turn");

    const events = await waitForSettled(dual, oldSessionId, fresh.deliveryId!);
    expect(replyTexts(events)).toEqual(["Fresh turn reply."]);
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain("Fresh turn after upgrade");
    expect(seenPrompts[0]).not.toContain("Duplicate retry from 1.30");
  });

  it("re-arms handover drain wakes until final arrives when post-takeover parts arrive after the first drain wake fires, then stops polling", async () => {
    let clock = Date.now();
    const base = createMemoryWorld({ now: () => clock });
    cleanups.push(() => base.close());
    const oldSessionId = mintWorldRunId(base);
    const channelToken = "slack:C980:T990";
    const stablePhysical = sessionInboxHookToken(sessionCommandHookToken(oldSessionId));
    const legacyHooks = new Map<string, { readonly hookId: string; readonly runId: string }>([
      [stablePhysical, { hookId: "hook_legacy_stable_late", runId: oldSessionId }],
    ]);
    const disposedIds: string[] = [];
    const deferredWakes: {
      readonly message: unknown;
      readonly options?: WorldQueueOptions;
      readonly topic: string;
    }[] = [];

    const world: WorldPort = {
      ...base,
      capabilities: {
        ...base.capabilities,
        hookForceClaim: true,
      } as WorldPort["capabilities"],
      events: {
        ...base.events,
        async create(runId, data, params) {
          const raw = data as {
            readonly correlationId?: string;
            readonly eventData?: {
              readonly force?: boolean;
              readonly metadata?: Uint8Array;
              readonly token?: string;
            };
            readonly eventType: string;
            readonly specVersion: number;
          };
          if (raw.eventType === "hook_created" && raw.eventData?.force === true) {
            const token = raw.eventData.token!;
            const hookId = raw.correlationId!;
            legacyHooks.set(token, { hookId, runId });
            return await base.events.create(
              runId,
              {
                correlationId: hookId,
                eventData: {
                  ...(raw.eventData.metadata !== undefined && {
                    metadata: raw.eventData.metadata,
                  }),
                  token,
                },
                eventType: "hook_created",
                specVersion: raw.specVersion,
              },
              params,
            );
          }
          if (raw.eventType === "hook_disposed") {
            disposedIds.push(raw.correlationId!);
            for (const [token, entry] of legacyHooks) {
              if (entry.hookId === raw.correlationId) legacyHooks.delete(token);
            }
            return await base.events.create(runId, data, params);
          }
          return await base.events.create(runId, data, params);
        },
      },
      hooks: {
        async getByToken(token) {
          const legacy = legacyHooks.get(token);
          if (legacy !== undefined) return { ...legacy, token };
          return await base.hooks.getByToken(token);
        },
      },
      async queue(topic, message, options) {
        if ((options?.delaySeconds ?? 0) > 0) {
          deferredWakes.push({ message, options, topic });
          return {};
        }
        return await base.queue(topic, message, options);
      },
    };

    const agentName = "late-drain-agent";
    const attemptKey = `${oldSessionId}:0`;
    const adopted = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken: `${oldSessionId}:handoff:0`,
        attemptKey,
        checkpoint: makeV21Checkpoint(oldSessionId, channelToken),
        hookTokens: [sessionCommandHookToken(oldSessionId), channelToken],
        kind: "handoff",
        reason: "prewarm",
        sessionId: oldSessionId,
      },
      { agentKey: agentName, world },
    );
    expect(adopted.adopted).toBe(true);
    if (!adopted.adopted) throw new Error("Expected adoption to succeed");
    expect(deferredWakes).toHaveLength(1);

    const seenPrompts: string[] = [];
    const core = createCoreAgent({
      model: createScriptedModel((call) => {
        seenPrompts.push(JSON.stringify(call.prompt));
        return `Handled late batch ${seenPrompts.length}.`;
      }).model,
      modelContextWindowTokens: 128_000,
      name: agentName,
    });
    const actor = createWorldActorRuntime({
      ...core,
      agentKey: agentName,
      decodeExternalHookPayload: createLegacyV30ExternalHookDecoder(world),
      now: () => clock,
      world,
    });

    const drainWake = deferredWakes[0]!;
    clock += 2_000;
    const beforeParts = await actor.handleQueueMessage(drainWake.message);
    expect(beforeParts).toEqual({ timeoutSeconds: 2 });
    expect(seenPrompts).toHaveLength(0);
    expect(legacyHooks.has(stablePhysical)).toBe(true);

    const utf8 = new TextEncoder();
    const resolvedStable = await world.hooks.getByToken(stablePhysical);
    await world.events.create(
      resolvedStable.runId,
      {
        correlationId: resolvedStable.hookId!,
        eventData: {
          payload: utf8.encode(
            JSON.stringify({
              attemptKey,
              index: 0,
              kind: "handover",
              payloads: [
                { auth: aliceAuth, kind: "send", payload: { message: "Late part 0 arrival" } },
              ],
            }),
          ),
          token: stablePhysical,
        },
        eventType: "hook_received",
        specVersion: 9,
      },
      { inBand: false },
    );

    clock += 2_000;
    const afterPart0 = await actor.handleQueueMessage(drainWake.message);
    expect(afterPart0).toEqual({ timeoutSeconds: 2 });
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain("Late part 0 arrival");
    expect(legacyHooks.has(stablePhysical)).toBe(true);

    await world.events.create(
      resolvedStable.runId,
      {
        correlationId: resolvedStable.hookId!,
        eventData: {
          payload: utf8.encode(
            JSON.stringify({
              attemptKey,
              final: true,
              index: 1,
              kind: "handover",
              payloads: [
                { auth: aliceAuth, kind: "send", payload: { message: "Late part 1 final" } },
              ],
            }),
          ),
          token: stablePhysical,
        },
        eventType: "hook_received",
        specVersion: 9,
      },
      { inBand: false },
    );

    clock += 2_000;
    const afterFinal = await actor.handleQueueMessage(drainWake.message);
    expect(afterFinal).toBeUndefined();
    expect(seenPrompts).toHaveLength(2);
    expect(seenPrompts[1]).toContain("Late part 1 final");
    expect(legacyHooks.has(stablePhysical)).toBe(false);
    expect(disposedIds).toContain(resolvedStable.hookId);

    const finalRecord = await actor.getRecord(adopted.runId);
    expect(finalRecord?.handoverDrainUntil).toBeUndefined();

    const emptyOldId = mintWorldRunId(base);
    const emptyStablePhysical = sessionInboxHookToken(sessionCommandHookToken(emptyOldId));
    legacyHooks.set(emptyStablePhysical, {
      hookId: "hook_legacy_stable_empty",
      runId: emptyOldId,
    });
    const emptyAdopted = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken: `${emptyOldId}:handoff:0`,
        attemptKey: `${emptyOldId}:0`,
        checkpoint: makeV21Checkpoint(emptyOldId, "slack:C981:T991"),
        hookTokens: [sessionCommandHookToken(emptyOldId)],
        kind: "handoff",
        reason: "prewarm",
        sessionId: emptyOldId,
      },
      { agentKey: agentName, world },
    );
    expect(emptyAdopted.adopted).toBe(true);
    if (!emptyAdopted.adopted) throw new Error("Expected empty adoption to succeed");
    const emptyWake = deferredWakes[1]!;

    clock += 2_000;
    expect(await actor.handleQueueMessage(emptyWake.message)).toEqual({ timeoutSeconds: 2 });

    const resolvedEmpty = await world.hooks.getByToken(emptyStablePhysical);
    await world.events.create(
      resolvedEmpty.runId,
      {
        correlationId: resolvedEmpty.hookId!,
        eventData: {
          payload: utf8.encode(
            JSON.stringify({
              attemptKey: `${emptyOldId}:0`,
              final: true,
              index: 0,
              kind: "handover",
              payloads: [],
            }),
          ),
          token: emptyStablePhysical,
        },
        eventType: "hook_received",
        specVersion: 9,
      },
      { inBand: false },
    );

    clock += 2_000;
    expect(await actor.handleQueueMessage(emptyWake.message)).toBeUndefined();
    expect(legacyHooks.has(emptyStablePhysical)).toBe(false);
    expect((await actor.getRecord(emptyAdopted.runId))?.handoverDrainUntil).toBeUndefined();
  });

  it("propagates transient getEncryptionKeyForRun failures during external handover decoding instead of advancing past the event", async () => {
    const base = createMemoryWorld();
    cleanups.push(() => base.close());
    const runKey = crypto.getRandomValues(new Uint8Array(32));
    let failKeyLookup = false;
    const world: WorldPort = {
      ...base,
      async getEncryptionKeyForRun() {
        if (failKeyLookup) {
          throw new Error("Transient KMS outage");
        }
        return runKey;
      },
    };

    const oldSessionId = mintWorldRunId(base);
    const channelToken = "slack:C995:T995";
    const stablePhysical = sessionInboxHookToken(sessionCommandHookToken(oldSessionId));

    const adopted = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken: `${oldSessionId}:handoff:0`,
        attemptKey: `${oldSessionId}:0`,
        checkpoint: makeV21Checkpoint(oldSessionId, channelToken),
        hookTokens: [sessionCommandHookToken(oldSessionId)],
        kind: "handoff",
        reason: "prewarm",
        sessionId: oldSessionId,
      },
      { agentKey: "kms-transient-agent", world },
    );
    expect(adopted.adopted).toBe(true);
    if (!adopted.adopted) throw new Error("Expected adoption to succeed");

    const encryptedHandover = await dehydrateStepArguments(
      {
        attemptKey: `${oldSessionId}:0`,
        final: true,
        index: 0,
        kind: "handover",
        payloads: [
          {
            auth: aliceAuth,
            kind: "send",
            payload: { message: "Encrypted handover survives transient KMS outage" },
          },
        ],
      },
      adopted.runId,
      await deriveRunPayloadKeys(runKey),
    );
    if (!(encryptedHandover instanceof Uint8Array)) {
      throw new Error("Expected encrypted handover payload to be Uint8Array.");
    }
    expect(new TextDecoder().decode(encryptedHandover.subarray(0, 4))).toBe("encr");

    await base.events.create(
      adopted.runId,
      {
        correlationId: "hook_legacy_encrypted_part",
        eventData: { payload: encryptedHandover, token: stablePhysical },
        eventType: "hook_received",
        specVersion: 9,
      },
      { inBand: false },
    );

    const io = createRunIo(
      { decodeExternalHookPayload: createLegacyV30ExternalHookDecoder(world), world },
      9,
    );
    const handle = (await io.open(adopted.runId, false))!;

    failKeyLookup = true;
    await expect(io.load(handle)).rejects.toThrow("Transient KMS outage");
    await expect(
      io.cas(handle, (existing) => ({
        kind: "write",
        record: { ...existing!, updatedAt: Date.now() },
        result: true,
      })),
    ).rejects.toThrow("Transient KMS outage");

    failKeyLookup = false;
    const recovered = await io.load(handle);
    expect(recovered.record?.pendingInputs.map((entry) => entry.deliveryId)).toEqual([
      `handover:${oldSessionId}:part:0:0`,
    ]);
    expect(recovered.record?.pendingInputs.map((entry) => entry.message)).toEqual([
      "Encrypted handover survives transient KMS outage",
    ]);
    expect(io.isHandoverFinalized(handle)).toBe(true);
  });

  it("recovers its own leased WorldActor run on retry when the initial legacy-session alias bind fails", async () => {
    const base = createMemoryWorld();
    cleanups.push(() => base.close());
    const oldSessionId = mintWorldRunId(base);
    const channelToken = "slack:C996:T996";
    const attemptKey = `${oldSessionId}:0`;
    const legacyAliasHookToken = `${ALIAS_TOKEN_PREFIX}${legacySessionAliasToken(oldSessionId)}`;
    let failLegacyAliasOnce = true;

    const world: WorldPort = {
      ...base,
      events: {
        ...base.events,
        async create(runId, data, params) {
          if (
            failLegacyAliasOnce &&
            data.eventType === "hook_created" &&
            data.eventData.token === legacyAliasHookToken
          ) {
            failLegacyAliasOnce = false;
            throw new Error("Transient alias bind failure");
          }
          return await base.events.create(runId, data, params);
        },
      },
    };

    const handoffInput = {
      activationToken: `${oldSessionId}:handoff:0`,
      attemptKey,
      bufferedPayloads: {
        attemptKey,
        final: true,
        index: 0,
        kind: "handover",
        payloads: [
          {
            auth: aliceAuth,
            kind: "send",
            payload: { message: "Buffered payload after alias retry" },
          },
        ],
      },
      checkpoint: makeV21Checkpoint(oldSessionId, channelToken),
      hookTokens: [sessionCommandHookToken(oldSessionId), channelToken],
      kind: "handoff" as const,
      reason: "prewarm" as const,
      sessionId: oldSessionId,
    };

    await expect(
      adoptLegacyV30SessionIntoWorldActorStep(handoffInput, {
        agentKey: "lease-recovery-agent",
        world,
      }),
    ).rejects.toThrow("Transient alias bind failure");

    const leaseHolder = await base.hooks.getByToken(`eve:handoff:lease:${attemptKey}`);
    expect(leaseHolder.runId.startsWith("wrun_")).toBe(true);
    expect(base.hasHook(legacyAliasHookToken)).toBe(false);

    const retried = await adoptLegacyV30SessionIntoWorldActorStep(handoffInput, {
      agentKey: "lease-recovery-agent",
      world,
    });
    expect(retried).toEqual({
      adopted: true,
      runId: leaseHolder.runId,
      sessionId: leaseHolder.runId,
    });

    const io = createRunIo({ world: base }, 9);
    expect(await io.resolveContinuationAlias(legacySessionAliasToken(oldSessionId))).toBe(
      leaseHolder.runId,
    );
    expect(await io.resolveContinuationAlias(channelToken)).toBe(leaseHolder.runId);
    const handle = (await io.open(leaseHolder.runId, false))!;
    const loaded = await io.load(handle);
    expect(loaded.record?.pendingInputs.map((entry) => entry.message)).toEqual([
      "Buffered payload after alias retry",
    ]);
  });

  it("drops all payloads when replaying a multi-payload legacy deliver envelope whose idempotencyKey was already admitted in 1.30", async () => {
    const world = createMemoryWorld();
    cleanups.push(() => world.close());
    const oldSessionId = mintWorldRunId(world);
    const channelToken = "slack:C997:T997";

    const adopted = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken: `${oldSessionId}:handoff:0`,
        checkpoint: makeV21Checkpoint(oldSessionId, channelToken, {
          admittedDeliveryKeys: ["batch-key"],
        }),
        delivery: {
          auth: aliceAuth,
          deliveryMetadata: [
            {
              channelKind: "slack",
              channelName: "slack",
              deliveryId: "replay-del-0",
              payloadIndex: 0,
            },
            {
              channelKind: "slack",
              channelName: "slack",
              deliveryId: "replay-del-1",
              payloadIndex: 1,
            },
          ],
          idempotencyKey: "batch-key",
          kind: "deliver",
          payloads: [{ message: "Already admitted first" }, { message: "Already admitted second" }],
        },
        hookTokens: [sessionCommandHookToken(oldSessionId), channelToken],
        kind: "handoff",
        sessionId: oldSessionId,
      },
      { agentKey: "batch-dedupe-agent", world },
    );

    expect(adopted.adopted).toBe(true);
    if (!adopted.adopted) throw new Error("Expected adoption to succeed");

    const io = createRunIo({ world }, 9);
    const handle = (await io.open(adopted.runId, false))!;
    const loaded = await io.load(handle);
    expect(loaded.record?.pendingInputs).toEqual([]);
  });
});
