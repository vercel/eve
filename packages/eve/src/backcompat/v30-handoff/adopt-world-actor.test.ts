import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adoptLegacyV30SessionIntoWorldActorStep,
  LEGACY_SESSION_ALIAS_PREFIX,
  legacySessionAliasToken,
} from "#backcompat/v30-handoff/adopt-world-actor.js";
import { createLegacyWorkflowDrainRuntime } from "#backcompat/v30-handoff/legacy-drain.js";
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import type { Runtime, SessionAuthContext } from "#channel/types.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";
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
import {
  ALIAS_TOKEN_PREFIX,
  createRunIo,
  mintWorldRunId,
  WORKFLOW_NAME,
} from "#hosts/world/world-actor-io.js";
import type { WorldEventCreate, WorldPort } from "#hosts/world/world-port.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { createSimulatedWorld } from "#testing/simulated-world.js";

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

function createInMemoryFencedWorld(): {
  readonly world: WorldPort;
  readonly hooks: Map<
    string,
    {
      readonly hookId: string;
      readonly metadata?: unknown;
      readonly runId: string;
      readonly token: string;
    }
  >;
} {
  const sim = createSimulatedWorld({ now: () => Date.now() });
  const base = sim.world as WorldPort;
  const runMeta = new Map<
    string,
    { readonly attributes: Record<string, string>; readonly deploymentId: string }
  >();
  const hooks = new Map<
    string,
    {
      readonly hookId: string;
      readonly metadata?: unknown;
      readonly runId: string;
      readonly token: string;
    }
  >();

  const world: WorldPort = {
    ...base,
    events: {
      ...base.events,
      async create(runId: string, data: WorldEventCreate, params) {
        if (data.eventType === "run_created") {
          const result = await base.events.create(runId, data, params);
          runMeta.set(runId, {
            attributes: { ...data.eventData.attributes },
            deploymentId: data.eventData.deploymentId,
          });
          if (data.eventData.startHook?.token !== undefined) {
            hooks.set(data.eventData.startHook.token, {
              hookId: `hook_start_${runId}`,
              runId,
              token: data.eventData.startHook.token,
            });
          }
          return result;
        }
        if (data.eventType === "hook_created") {
          const token = data.eventData.token;
          const existing = hooks.get(token);
          if (existing !== undefined && existing.runId !== runId) {
            return {
              event: {
                correlationId: data.correlationId,
                eventData: { conflictingRunId: existing.runId, token },
                eventId: "evnt_conflict",
                eventType: "hook_conflict",
              },
            };
          }
          hooks.set(token, {
            hookId: data.correlationId,
            metadata: data.eventData.metadata,
            runId,
            token,
          });
          return await base.events.create(runId, data, params);
        }
        return await base.events.create(runId, data, params);
      },
    },
    hooks: {
      async getByToken(token: string) {
        const stored = hooks.get(token);
        if (stored !== undefined) return stored;
        return await base.hooks.getByToken(token);
      },
    },
    runs: {
      ...base.runs,
      async get(runId: string, params: { readonly resolveData: "none" }) {
        const run = await base.runs.get(runId, params);
        const meta = runMeta.get(runId);
        return meta === undefined
          ? run
          : { ...run, attributes: meta.attributes, deploymentId: meta.deploymentId };
      },
    },
  };

  return { hooks, world };
}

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

describe("1.30 -> WorldActor handoff adoption and legacy drain", () => {
  it("adopts a valid v21 1.30 handoff into WorldActor, preserves history/state/attributes, confirms D_old, and runs turns via oldSessionId and continuationToken", async () => {
    const { world } = createInMemoryFencedWorld();
    const oldSessionId = mintWorldRunId(world);
    const channelToken = "slack:C100:T200";
    const readersAttr = sessionMembersAttribute({
      auth: aliceAuth,
    });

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

    const confirmations: { readonly payload: unknown; readonly token: string }[] = [];
    const confirmToken = `${oldSessionId}:handoff:0`;
    const agentName = "adopt-agent";

    const adopted = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken: confirmToken,
        bufferedPayloads: {
          attemptKey: `${oldSessionId}:0`,
          final: true,
          index: 0,
          kind: "handover",
          payloads: [{ deliveryId: "buffered-cancel-1", kind: "cancel", turnId: "old-turn" }],
        },
        checkpoint: {
          admittedDeliveryKeys: ["d-130-done"],
          capabilities: { requestInput: true },
          history: [
            { content: "My secret code is 42.", role: "user" },
            { content: "I will remember 42.", role: "assistant" },
          ],
          serializedContext: {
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
          sessionTimeoutMs: 3_600_000,
          version: 21,
        },
        hookTokens: [sessionCommandHookToken(oldSessionId), channelToken],
        kind: "handoff",
        reason: "prewarm",
        sessionId: oldSessionId,
      },
      {
        agentKey: agentName,
        resumeHook: async (token, payload) => {
          confirmations.push({ payload, token });
        },
        world,
      },
    );

    expect(adopted.adopted).toBe(true);
    if (!adopted.adopted) throw new Error("Expected adoption to succeed");
    expect(adopted.runId.startsWith("wrun_")).toBe(true);
    expect(adopted.runId).not.toBe(oldSessionId);
    expect(confirmations).toEqual([
      {
        payload: { kind: "activated", ok: true, successorRunId: adopted.runId },
        token: confirmToken,
      },
    ]);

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
    expect(seededView.record?.deliveredIds).toEqual(["d-130-done"]);
    expect(seededView.record?.auth?.current).toEqual(aliceAuth);
    expect(seededView.record?.userState).toEqual({ customNote: "carried-over" });
    expect(seededView.record?.harnessState?.["eve.capabilities"]).toEqual({ requestInput: true });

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

  it("rejects pre-v21 checkpoints cleanly without claiming legacy or continuation aliases", async () => {
    const { hooks, world } = createInMemoryFencedWorld();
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
          ok: false,
          payloads: [],
          reason: "unsupported-checkpoint",
        },
        token: `${oldSessionId}:handoff:0`,
      },
    ]);
    expect(hooks.has(`${ALIAS_TOKEN_PREFIX}${legacySessionAliasToken(oldSessionId)}`)).toBe(false);
    expect(hooks.has(`${ALIAS_TOKEN_PREFIX}${channelToken}`)).toBe(false);
  });

  it("drains un-adopted legacy sessions via createLegacyWorkflowDrainRuntime, triggers session-prewarm for <1.31 owners, and forbids creating new sessions", async () => {
    const { world } = createInMemoryFencedWorld();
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

    await new Promise((resolve) => setTimeout(resolve, 20));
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
});
