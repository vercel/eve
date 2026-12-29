import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { adoptLegacyV30SessionIntoWorldActorStep } from "#backcompat/v30-handoff/adopt-world-actor.js";
import { createChannelOperations } from "#channel/channel-operations.js";
import { createSession } from "#channel/session.js";
import type { Runtime, SessionAuthContext } from "#channel/types.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { defineParentSandbox, defineSandbox } from "#definitions/authoring/sandbox.js";
import { defineState } from "#definitions/authoring/state.js";
import { cachedHostedWorldActorRuntime } from "#execution/default-session-runtime.js";
import { defineSandboxProvider } from "#public/sandbox/provider.js";
import { createSandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";
import { createDurableSessionState } from "#execution/durable-session-store.js";
import {
  EVE_STREAM_VERSION_ATTRIBUTE,
  EVE_TYPE_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { deliverToHostedHook } from "#execution/hosts.js";
import {
  readSessionMembers,
  SESSION_ADDRESS_ATTRIBUTE,
  SESSION_MEMBERS_ATTRIBUTE,
  sessionMembersAttribute,
} from "#execution/session-members.js";
import {
  createMemoryRuntimeCompiledArtifactsSource,
  EMPTY_MODEL_METADATA,
  withBundledCompiledArtifacts,
} from "#execution/session/runtime-artifacts-source.js";
import { SUBAGENT_RUNTIME_TARGET_STATE_KEY } from "#hosts/runtime/step-lifecycle.js";
import { setWorld } from "#hosts/workflow/runtime/runtime.js";
import {
  createDualHostedRuntime,
  createHostedWorldActorRuntime,
} from "#hosts/world/hosted-runtime.js";
import { createMemoryWorld } from "#hosts/world/memory-world.js";
import { deriveEveWorldActorQueueTopic } from "#hosts/world/queue-namespace.js";
import type { WorldPort, WorldQueueOptions } from "#hosts/world/world-port.js";
import { handleWorldActorQueueRequest } from "#internal/nitro/routes/world-actor-queue.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import { isLiveProgress, isStoredLine } from "#protocol/session-events/envelope.js";
import { DENY_OPTION_ID } from "#protocol/interaction-options.js";
import { createInitialSessionRecord } from "#hosts/fenced/session-record.js";
import { withPublished, withRelays } from "#testing/session-machine.js";
import {
  createRunIo,
  mintWorldRunId,
  requireFencedWorld,
  WORKFLOW_NAME,
} from "#hosts/world/world-actor-io.js";
import { withSandboxConnectionDisposal } from "#sandbox/runtime/connection-disposal.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import {
  openLocalWorldBackend,
  until,
  type TestWorldBackend,
} from "#testing/world-test-backends.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function openInstalledLocalWorld(): TestWorldBackend {
  const backend = openLocalWorldBackend("eve-hosted-world-actor-");
  setWorld(backend.world);
  cleanups.push(async () => {
    setWorld(undefined);
    await backend.close();
  });
  return backend;
}

const aliceAuth: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "user",
};

const bobAuth: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "bob",
  principalType: "user",
};

async function createMemorySource(input: {
  readonly id: string;
  readonly name: string;
  readonly model: ReturnType<typeof createScriptedModel>["model"];
  readonly retention?: 0 | "default";
  readonly runtime?: "workflow" | "world-actor";
}) {
  const compiled = await compileFromMemory({
    ...(input.runtime !== undefined && { experimental: { runtime: input.runtime } }),
    instructions: "Respond concisely.",
    model: "openai/gpt-5.4",
    name: input.name,
  });
  const agentConfig = {
    ...compiled.agentConfig,
    experimental: {
      ...compiled.agentConfig.experimental,
      workflow: {
        ...compiled.agentConfig.experimental?.workflow,
        retention: input.retention ?? "default",
      },
    },
    model: input.model,
    modelContextWindowTokens: 128_000,
  };
  return {
    compiled: { ...compiled, agentConfig },
    source: createMemoryRuntimeCompiledArtifactsSource({
      agentConfig,
      appRoot: compiled.hostMetadata.appRoot,
      hostMetadata: compiled.hostMetadata,
      id: input.id,
      metadata: null,
      modelMetadata: EMPTY_MODEL_METADATA,
    }),
  };
}

async function readAllEvents(
  runtime: Runtime,
  sessionId: string,
  options?: { readonly follow?: boolean; readonly startIndex?: number },
): Promise<SessionStreamEvent[]> {
  const readable = await runtime.getEventStream(sessionId, options);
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

async function waitForDeliverySettled(
  runtime: Runtime,
  sessionId: string,
  deliveryId: string,
): Promise<SessionStreamEvent[]> {
  const events: SessionStreamEvent[] = [];
  await until(async () => {
    const history = await readAllEvents(runtime, sessionId, { follow: false });
    events.length = 0;
    events.push(...history);
    return history.some(
      (event) => event.type === "delivery.settled" && event.data.deliveryId === deliveryId,
    )
      ? true
      : undefined;
  }, `delivery "${deliveryId}" on session "${sessionId}" to settle`);
  return events;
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

describe("Hosted WorldActor runtime on @workflow/world-local", () => {
  it("stamps sessionId === runId and $eve.session_readers so readSessionMembers admits creator and denies stranger", async () => {
    const { world } = openInstalledLocalWorld();
    const { source } = await createMemorySource({
      id: "hosted-members-test",
      model: createScriptedModel(["Hello Alice."]).model,
      name: "hosted-members-agent",
    });

    const runtime = createHostedWorldActorRuntime({
      compiledArtifactsSource: source,
      world,
    });
    cleanups.push(() => runtime.close());

    const handle = await runtime.createSession({
      adapter: { kind: "http" },
      auth: aliceAuth,
      continuationToken: "thread:alice-members",
      input: { message: "Hi there" },
    });

    expect(handle.sessionId.startsWith("wrun_")).toBe(true);
    expect(handle.claimedContinuation).toBe(true);
    expect(handle.deliveryId).toBeDefined();

    await waitForDeliverySettled(runtime, handle.sessionId, handle.deliveryId!);

    const worldRun = await world.runs.get(handle.sessionId, { resolveData: "none" });
    expect(worldRun.runId).toBe(handle.sessionId);
    expect((worldRun as { readonly workflowName?: string }).workflowName).toBe(WORKFLOW_NAME);
    expect(worldRun.attributes?.[EVE_TYPE_ATTRIBUTE]).toBe("session");
    expect(worldRun.attributes?.[EVE_STREAM_VERSION_ATTRIBUTE]).toBe("27");
    expect(worldRun.attributes?.[EVE_VERSION_ATTRIBUTE]).toBeTruthy();
    expect(worldRun.attributes?.[SESSION_ADDRESS_ATTRIBUTE]).toBe("thread:alice-members");
    expect(worldRun.attributes?.[SESSION_MEMBERS_ATTRIBUTE]).toBeTruthy();

    const members = await readSessionMembers(handle.sessionId);
    expect(members.kind).toBe("members");
    if (members.kind === "members") {
      expect(members.includes(aliceAuth)).toBe(true);
      expect(members.includes(bobAuth)).toBe(false);
      expect(members.address).toBe("thread:alice-members");
    }
  });

  it("supports multi-turn sends, reply: true, continuation resolution, streaming, emit-data, reset to run_completed, and cold history reads", async () => {
    const { world } = openInstalledLocalWorld();
    const scripted = createScriptedModel(["Turn one reply.", "Turn two reply."]);
    const { source } = await createMemorySource({
      id: "hosted-lifecycle-test",
      model: scripted.model,
      name: "hosted-lifecycle-agent",
    });

    const runtime = createHostedWorldActorRuntime({
      compiledArtifactsSource: source,
      world,
    });
    cleanups.push(() => runtime.close());

    const created = await runtime.createSession({
      adapter: { kind: "http" },
      auth: aliceAuth,
      continuationToken: "slack:C100:T200",
      input: { message: "First message" },
    });
    const sessionId = created.sessionId;
    await waitForDeliverySettled(runtime, sessionId, created.deliveryId!);

    expect(await runtime.resolveContinuation("slack:C100:T200")).toEqual({ sessionId });

    const second = await runtime.dispatchContinuation({
      command: {
        auth: aliceAuth,
        kind: "send",
        payload: { message: "Second message" },
      },
      continuationToken: "slack:C100:T200",
    });
    expect(second.status).toBe("accepted");
    if (second.status !== "accepted") throw new Error("Expected accepted send");
    expect(second.sessionId).toBe(sessionId);
    await waitForDeliverySettled(runtime, sessionId, second.deliveryId!);

    const modelCallsBeforeReply = scripted.calls.length;
    const directReply = await (
      await createSession(sessionId, runtime).reply("Direct human takeover reply.", {
        auth: aliceAuth,
      })
    ).result();
    expect(directReply.status).toBe("completed");
    expect(directReply.reply).toBe("Direct human takeover reply.");
    expect(scripted.calls.length).toBe(modelCallsBeforeReply);

    const tailBeforeData = await runtime.getStreamTailInfo!(sessionId);
    expect(tailBeforeData.tailIndex).toBeGreaterThanOrEqual(0);
    expect(tailBeforeData.streamVersion).toBe("27");

    const emitResult = await runtime.dispatchSession({
      command: {
        data: { kind: "status", value: { step: "done" } },
        kind: "emit-data",
      },
      sessionId,
    });
    expect(emitResult).toEqual({ sessionId, status: "accepted" });

    const tailAfterData = await runtime.getStreamTailInfo!(sessionId);
    expect(tailAfterData.tailIndex).toBe(tailBeforeData.tailIndex + 1);

    const resetResult = await runtime.dispatchSession({
      command: {
        deliveryId: "reset-lifecycle-1",
        kind: "reset",
        reason: "user_reset",
      },
      sessionId,
    });
    expect(resetResult).toEqual({ previousSessionId: sessionId, status: "reset" });

    const completedRun = await world.runs.get(sessionId, { resolveData: "none" });
    expect(completedRun.status).toBe("completed");
    expect(await runtime.resolveContinuation("slack:C100:T200")).toBeUndefined();
    expect(await runtime.hasRunnableOwner!(sessionId)).toBe(false);

    const coldReader = createHostedWorldActorRuntime({
      compiledArtifactsSource: source,
      world,
    });
    cleanups.push(() => coldReader.close());

    const coldEvents = await readAllEvents(coldReader, sessionId, { follow: false });
    expect(replyTexts(coldEvents)).toEqual([
      "Turn one reply.",
      "Turn two reply.",
      "Direct human takeover reply.",
    ]);
    expect(
      coldEvents.some(
        (event) =>
          event.type === "data.emitted" &&
          event.data.kind === "status" &&
          JSON.stringify(event.data.value) === JSON.stringify({ step: "done" }),
      ),
    ).toBe(true);
    expect(coldEvents.some((event) => event.type === "session.ended")).toBe(true);

    const checker = createStreamChecker();
    const violations: unknown[] = [];
    const lineReadable = await coldReader.getLineStream(sessionId, { follow: false });
    const lineReader = lineReadable.getReader();
    let seq = 0;
    try {
      while (true) {
        const next = await lineReader.read();
        if (next.done) break;
        expect(isStoredLine(next.value)).toBe(true);
        if (isStoredLine(next.value)) {
          violations.push(...checker.check(next.value, seq++));
        }
      }
    } finally {
      lineReader.releaseLock();
    }
    expect(violations).toEqual([]);
  });

  it("performs zero-cost cross-revision code upgrade (rev-1 -> rev-2) on the same sessionId with routing: follow", async () => {
    const { world: rawWorld } = openInstalledLocalWorld();
    const baseWorld = rawWorld as WorldPort;
    const queueOptionsSeen: WorldQueueOptions[] = [];
    const world: WorldPort = {
      ...baseWorld,
      capabilities: {
        ...baseWorld.capabilities,
        queueFollowRouting: true,
      },
      async queue(topic, message, options) {
        if (options !== undefined) queueOptionsSeen.push(options);
        return await baseWorld.queue(topic, message, options);
      },
    };

    const { source: sourceV1 } = await createMemorySource({
      id: "hosted-upgrade-v1",
      model: createScriptedModel(["Reply from rev-1."]).model,
      name: "hosted-upgrade-agent",
    });
    const { source: sourceV2 } = await createMemorySource({
      id: "hosted-upgrade-v2",
      model: createScriptedModel(["Reply from rev-2."]).model,
      name: "hosted-upgrade-agent",
    });

    const runtimeV1 = createHostedWorldActorRuntime({
      codeRevision: "rev-1",
      compiledArtifactsSource: sourceV1,
      world,
    });
    const runtimeV2 = createHostedWorldActorRuntime({
      codeRevision: "rev-2",
      compiledArtifactsSource: sourceV2,
      world,
    });
    cleanups.push(async () => {
      await runtimeV2.close();
      await runtimeV1.close();
    });

    const created = await runtimeV1.createSession({
      adapter: { kind: "http" },
      auth: aliceAuth,
      input: { message: "Start on v1" },
    });
    const sessionId = created.sessionId;
    await waitForDeliverySettled(runtimeV1, sessionId, created.deliveryId!);

    const followUp = await runtimeV2.dispatchSession({
      command: {
        auth: aliceAuth,
        kind: "send",
        payload: { message: "Continue on v2" },
      },
      sessionId,
    });
    expect(followUp.status).toBe("accepted");
    if (followUp.status !== "accepted") throw new Error("Expected accepted send on rev-2");

    const events = await waitForDeliverySettled(runtimeV2, sessionId, followUp.deliveryId!);
    expect(replyTexts(events)).toEqual(["Reply from rev-1.", "Reply from rev-2."]);
    expect(queueOptionsSeen.some((opts) => opts.routing === "follow")).toBe(true);
  });

  it("routes new sessions to WorldActor and delegates legacy workflowEntry runs to fallback in createDualHostedRuntime", async () => {
    const { world } = openInstalledLocalWorld();
    const { source } = await createMemorySource({
      id: "hosted-dual-test",
      model: createScriptedModel(["WorldActor turn."]).model,
      name: "hosted-dual-agent",
    });

    const legacyRunId = mintWorldRunId(world);
    await world.events.create(legacyRunId, {
      eventData: {
        deploymentId: "dpl_legacy",
        executionContext: {},
        input: new TextEncoder().encode("{}"),
        startHook: { token: `eve:legacy:${legacyRunId}` },
        workflowName:
          "workflow//packages/eve/src/hosts/workflow/session/workflow-entry.ts//workflowEntry",
      },
      eventType: "run_created",
      specVersion: 9,
    });

    const fallbackCreateSession = vi.fn();
    const fallbackDispatchContinuation = vi.fn(async () => ({
      deliveryId: "legacy-cont-1",
      sessionId: legacyRunId,
      status: "accepted" as const,
    }));
    const fallbackDispatchSession = vi.fn(async () => ({
      deliveryId: "legacy-delivery-1",
      sessionId: legacyRunId,
      status: "accepted" as const,
    }));
    const fallbackGetStreamTailInfo = vi.fn(async () => ({
      streamVersion: "27",
      tailIndex: 42,
    }));
    const fallbackResolveContinuation = vi.fn(async (token: string) =>
      token === "legacy:thread-1" ? { sessionId: legacyRunId } : undefined,
    );

    const fallbackRuntime: Runtime = {
      createSession: fallbackCreateSession,
      dispatchContinuation: fallbackDispatchContinuation as Runtime["dispatchContinuation"],
      dispatchSession: fallbackDispatchSession as Runtime["dispatchSession"],
      getEventStream: vi.fn(async () => new ReadableStream()),
      getLineStream: vi.fn(async () => new ReadableStream()),
      getStreamTailIndex: vi.fn(async () => 42),
      getStreamTailInfo: fallbackGetStreamTailInfo,
      getStreamVersion: vi.fn(async () => "27"),
      resolveContinuation: fallbackResolveContinuation,
    };

    const dual = createDualHostedRuntime({
      compiledArtifactsSource: source,
      fallbackRuntime,
      world,
    });
    cleanups.push(() => dual.close());

    const created = await dual.createSession({
      adapter: { kind: "http" },
      auth: aliceAuth,
      continuationToken: "actor:thread-1",
      input: { message: "Hello dual" },
    });
    await waitForDeliverySettled(dual, created.sessionId, created.deliveryId!);

    expect(fallbackCreateSession).not.toHaveBeenCalled();
    expect(fallbackResolveContinuation).toHaveBeenCalledTimes(1);
    expect(fallbackResolveContinuation).toHaveBeenCalledWith("actor:thread-1");
    fallbackResolveContinuation.mockClear();

    expect(await dual.resolveContinuation("actor:thread-1")).toEqual({
      sessionId: created.sessionId,
    });
    expect(fallbackResolveContinuation).not.toHaveBeenCalled();

    expect(await dual.resolveContinuation("legacy:thread-1")).toEqual({
      sessionId: legacyRunId,
    });
    expect(fallbackResolveContinuation).toHaveBeenCalledWith("legacy:thread-1", undefined);

    const joinedLegacy = await dual.createSession({
      adapter: { kind: "http" },
      auth: aliceAuth,
      continuationConflictCommand: {
        auth: aliceAuth,
        kind: "send",
        payload: { message: "Join legacy thread" },
      },
      continuationToken: "legacy:thread-1",
      input: { message: "Join legacy thread" },
    });
    expect(joinedLegacy.sessionId).toBe(legacyRunId);
    expect(joinedLegacy.claimedContinuation).toBe(false);
    expect(fallbackDispatchContinuation).toHaveBeenCalledTimes(1);
    expect(await dual.resolveContinuation("legacy:thread-1")).toEqual({
      sessionId: legacyRunId,
    });

    const legacyDispatch = await dual.dispatchSession({
      command: {
        auth: aliceAuth,
        kind: "send",
        payload: { message: "To legacy run" },
      },
      sessionId: legacyRunId,
    });
    expect(legacyDispatch).toEqual({
      deliveryId: "legacy-delivery-1",
      sessionId: legacyRunId,
      status: "accepted",
    });
    expect(fallbackDispatchSession).toHaveBeenCalledTimes(1);

    const authDelivered = await dual.deliverAuthorizationCallback(legacyRunId, {
      attemptId: "att-legacy-1",
      callback: { method: "GET", params: { code: "oauth-code" } },
      connectionName: "linear",
    });
    expect(authDelivered).toBe(true);
    expect(fallbackDispatchSession).toHaveBeenCalledTimes(2);

    expect(await dual.getStreamTailInfo!(legacyRunId)).toEqual({
      streamVersion: "27",
      tailIndex: 42,
    });
    expect(fallbackGetStreamTailInfo).toHaveBeenCalledWith(legacyRunId);
  });

  it("registers HostedRoute synchronously so cold-start OAuth callbacks deliver before any other call", async () => {
    const { world } = openInstalledLocalWorld();
    const { source } = await createMemorySource({
      id: "hosted-cold-oauth-test",
      model: createScriptedModel(["Initial turn."]).model,
      name: "hosted-cold-oauth-agent",
    });

    const producer = createHostedWorldActorRuntime({
      compiledArtifactsSource: source,
      world,
    });
    const created = await producer.createSession({
      adapter: { kind: "http" },
      auth: aliceAuth,
      input: { message: "Start session" },
    });
    await waitForDeliverySettled(producer, created.sessionId, created.deliveryId!);
    await producer.close();

    const coldRuntime = createHostedWorldActorRuntime({
      compiledArtifactsSource: source,
      world,
    });
    cleanups.push(() => coldRuntime.close());

    const signInToken = sessionInboxHookToken(sessionCommandHookToken(created.sessionId));
    const delivered = await deliverToHostedHook(signInToken, {
      kind: "authorization-callback",
      payloads: [
        {
          authorizationCallback: {
            attemptId: "att-cold-1",
            callback: { method: "GET", params: { code: "cold-code" } },
            connectionName: "linear",
          },
        },
      ],
    });
    expect(delivered).toBe(true);

    await coldRuntime.close();
    const afterClose = await deliverToHostedHook(signInToken, {
      kind: "authorization-callback",
      payloads: [],
    });
    expect(afterClose).toBe(false);
  });

  it("processes a queued WorldActor HTTP wake through handleWorldActorQueueRequest", async () => {
    const { world: rawWorld } = openInstalledLocalWorld();
    const baseWorld = rawWorld as WorldPort;
    const queuedMessages: { readonly message: unknown; readonly topic: string }[] = [];
    const world: WorldPort = {
      ...baseWorld,
      async queue(topic, message, options) {
        queuedMessages.push({ message, topic });
        return await baseWorld.queue(topic, message, options);
      },
    };
    setWorld(world);

    const agentName = "hosted-queue-agent";
    const { compiled } = await createMemorySource({
      id: "hosted-queue-test",
      model: createScriptedModel(["Processed via HTTP queue wake."]).model,
      name: agentName,
      runtime: "world-actor",
    });

    await withBundledCompiledArtifacts(
      {
        agentConfig: compiled.agentConfig,
        hostMetadata: compiled.hostMetadata,
        modelMetadata: EMPTY_MODEL_METADATA,
        sessionId: "hosted-queue-bundled",
      },
      async () => {
        const producer = createHostedWorldActorRuntime({
          runInRequest: false,
          world,
        });
        cleanups.push(() => producer.close());

        const created = await producer.createSession({
          adapter: { kind: "http" },
          auth: aliceAuth,
          input: { message: "Wake me via HTTP queue" },
        });

        expect(queuedMessages.length).toBeGreaterThan(0);
        const queued = queuedMessages.find(
          (entry) => entry.topic === deriveEveWorldActorQueueTopic(agentName),
        );
        expect(queued).toBeDefined();

        const queueRequest = new Request("https://agent.example/eve/v1/world-actor/queue", {
          body: JSON.stringify(queued!.message),
          headers: {
            "content-type": "application/json",
            "x-vqs-message-attempt": "1",
            "x-vqs-message-id": "msg_hosted_queue_wake_1",
            "x-vqs-queue-name": queued!.topic,
          },
          method: "POST",
        });

        const response = await handleWorldActorQueueRequest(
          { kind: "production", sandboxScope: "hosted-queue-scope" },
          queueRequest,
        );
        expect(response.status).toBe(200);

        const events = await waitForDeliverySettled(
          producer,
          created.sessionId,
          created.deliveryId!,
        );
        expect(replyTexts(events)).toEqual(["Processed via HTTP queue wake."]);
      },
    );
  });

  it("transparently redirects an adopted 1.30 session to WorldActor on the same warm createDualHostedRuntime with IDOR parity", async () => {
    const { world } = openInstalledLocalWorld();
    const agentName = "hosted-adopt-agent";
    const { source } = await createMemorySource({
      id: "hosted-adopt-test",
      model: createScriptedModel(["Adopted WorldActor reply."]).model,
      name: agentName,
    });

    const oldRunId = mintWorldRunId(world);
    const channelToken = "slack:C999:T888";
    const readersAttr = sessionMembersAttribute({
      auth: aliceAuth,
    });

    await world.events.create(oldRunId, {
      eventData: {
        allowReservedAttributes: true,
        attributes: {
          [SESSION_ADDRESS_ATTRIBUTE]: channelToken,
          [SESSION_MEMBERS_ATTRIBUTE]: readersAttr,
        },
        deploymentId: "dpl_130",
        executionContext: {},
        input: new TextEncoder().encode("{}"),
        startHook: { token: `eve:legacy:${oldRunId}` },
        workflowName: "workflow//eve//workflowEntry",
      },
      eventType: "run_created",
      specVersion: 9,
    });

    const dual = createDualHostedRuntime({
      compiledArtifactsSource: source,
      world,
    });
    cleanups.push(() => dual.close());

    expect(await dual.hasRunnableOwner!(oldRunId)).toBe(false);

    const adopted = await adoptLegacyV30SessionIntoWorldActorStep(
      {
        activationToken: `${oldRunId}:handoff:0`,
        checkpoint: {
          admittedDeliveryKeys: [],
          history: [{ content: "Prior 1.30 turn", role: "user" }],
          serializedContext: { "eve.auth": aliceAuth, "eve.initiatorAuth": aliceAuth },
          sessionState: createDurableSessionState({
            session: {
              compaction: {},
              continuationToken: channelToken,
              sessionId: oldRunId,
              state: {},
            },
          }),
          version: 21,
        },
        hookTokens: [sessionCommandHookToken(oldRunId), channelToken],
        kind: "handoff",
        sessionId: oldRunId,
      },
      {
        agentKey: agentName,
        resumeHook: async () => {},
        world,
      },
    );
    expect(adopted.adopted).toBe(true);
    if (!adopted.adopted) throw new Error("Expected adoption");

    const members = await readSessionMembers(adopted.runId);
    expect(members.kind).toBe("members");
    if (members.kind === "members") {
      expect(members.includes(aliceAuth)).toBe(true);
      expect(members.includes(bobAuth)).toBe(false);
    }

    const sent = await dual.dispatchSession({
      command: {
        auth: aliceAuth,
        kind: "send",
        payload: { message: "After adoption" },
      },
      sessionId: oldRunId,
    });
    expect(sent.status).toBe("accepted");
    if (sent.status !== "accepted") throw new Error("Expected accepted send after adoption");
    expect(sent.sessionId).toBe(adopted.runId);

    const events = await waitForDeliverySettled(dual, oldRunId, sent.deliveryId!);
    expect(replyTexts(events)).toEqual(["Adopted WorldActor reply."]);
  });

  it("rejects user continuation tokens starting with legacy-session:", async () => {
    const { world } = openInstalledLocalWorld();
    const { model } = createScriptedModel([{ text: "never" }]);
    const { source } = await createMemorySource({
      id: "legacy-token-idor",
      model,
      name: "legacy-token-idor",
    });
    const hosted = createHostedWorldActorRuntime({ compiledArtifactsSource: source, world });
    const dual = createDualHostedRuntime({ compiledArtifactsSource: source, world });
    cleanups.push(
      () => hosted.close(),
      () => dual.close(),
    );

    for (const rt of [hosted, dual]) {
      await expect(rt.resolveContinuation("legacy-session:wrun_victim")).rejects.toThrow(
        /legacy-session:/,
      );
      await expect(
        rt.dispatchContinuation({
          command: { auth: aliceAuth, kind: "send", payload: { message: "hijack" } },
          continuationToken: "legacy-session:wrun_victim",
        }),
      ).rejects.toThrow(/legacy-session:/);
      await expect(
        rt.createSession({
          adapter: { kind: "http" },
          auth: aliceAuth,
          continuationToken: "legacy-session:wrun_victim",
          input: { message: "hijack" },
        }),
      ).rejects.toThrow(/legacy-session:/);
    }
  });

  it("persists prewarmed channel binding and initial history across cold runtime instances", async () => {
    const { world } = openInstalledLocalWorld();
    const seenPrompts: string[] = [];
    const seenChannelDeliver: string[] = [];
    const customChannel = defineChannel({
      context: (state) => ({ state }),
      deliver(payload, ctx) {
        seenChannelDeliver.push(String(ctx.state.tag ?? "missing"));
        return payload;
      },
      routes: [POST("/hook", async () => new Response("ok"))],
      state: { tag: "" },
    });
    const compiled = await compileFromMemory({
      channels: { custom: customChannel },
      instructions: "Respond concisely.",
      model: "openai/gpt-5.4",
      name: "prewarm-durable-state",
    });
    const { model } = createScriptedModel([
      (call) => {
        seenPrompts.push(JSON.stringify(call.prompt));
        return { text: "Prewarmed reply." };
      },
    ]);
    const agentConfig = {
      ...compiled.agentConfig,
      model,
      modelContextWindowTokens: 128_000,
    };
    const source = createMemoryRuntimeCompiledArtifactsSource({
      agentConfig,
      appRoot: compiled.hostMetadata.appRoot,
      hostMetadata: compiled.hostMetadata,
      id: "prewarm-durable-state",
      metadata: null,
      modelMetadata: EMPTY_MODEL_METADATA,
    });

    const writer = createHostedWorldActorRuntime({ compiledArtifactsSource: source, world });
    cleanups.push(() => writer.close());
    const handle = await writer.createSession({
      adapter: { kind: "channel:custom", state: { tag: "durable-tag" } },
      auth: aliceAuth,
      channelName: "custom",
      continuationToken: "custom:thread-durable",
      input: {
        history: [{ role: "user", text: "Prior imported context from prewarm" }],
      },
    });
    await writer.close();

    const reader = createHostedWorldActorRuntime({ compiledArtifactsSource: source, world });
    cleanups.push(() => reader.close());
    const sent = await reader.dispatchContinuation({
      command: { auth: aliceAuth, kind: "send", payload: { message: "Follow up on cold replica" } },
      continuationToken: "custom:thread-durable",
    });
    expect(sent.status).toBe("accepted");
    if (sent.status !== "accepted") throw new Error("Expected accepted send");
    expect(sent.sessionId).toBe(handle.sessionId);

    const events = await waitForDeliverySettled(reader, handle.sessionId, sent.deliveryId!);
    expect(replyTexts(events)).toEqual(["Prewarmed reply."]);
    expect(seenChannelDeliver).toEqual(["durable-tag"]);
    expect(seenPrompts[0]).toContain("Prior imported context from prewarm");
  });

  it("expires unused prewarmed sessions on sessionTimeoutMs and rolls over channel continuation", async () => {
    const { world } = openInstalledLocalWorld();
    let clock = 1_000_000;
    const { model } = createScriptedModel([{ text: "Replacement turn." }]);
    const compiled = await compileFromMemory({
      instructions: "Respond concisely.",
      limits: { sessionTimeoutMs: 500 },
      model: "openai/gpt-5.4",
      name: "prewarm-timeout-rollover",
    });
    const agentConfig = {
      ...compiled.agentConfig,
      model,
      modelContextWindowTokens: 128_000,
    };
    const source = createMemoryRuntimeCompiledArtifactsSource({
      agentConfig,
      appRoot: compiled.hostMetadata.appRoot,
      hostMetadata: compiled.hostMetadata,
      id: "prewarm-timeout-rollover",
      metadata: null,
      modelMetadata: EMPTY_MODEL_METADATA,
    });
    const runtime = createHostedWorldActorRuntime({
      compiledArtifactsSource: source,
      now: () => clock,
      world,
    });
    cleanups.push(() => runtime.close());

    const token = "threads:prewarm-rollover";
    const first = await runtime.createSession({
      adapter: { kind: "http" },
      auth: aliceAuth,
      continuationToken: token,
      input: {},
    });
    expect(await runtime.resolveContinuation(token)).toEqual({ sessionId: first.sessionId });

    clock += 1_000;
    expect(await runtime.resolveContinuation(token)).toBeUndefined();

    const replacement = await runtime.createSession({
      adapter: { kind: "http" },
      auth: aliceAuth,
      continuationToken: token,
      input: { message: "Fresh turn after prewarm expiry" },
    });
    expect(replacement.sessionId).not.toBe(first.sessionId);
    const events = await waitForDeliverySettled(
      runtime,
      replacement.sessionId,
      replacement.deliveryId!,
    );
    expect(replyTexts(events)).toEqual(["Replacement turn."]);
  });

  it("shares root agentKey across subagent runtimes so root runtime reads subagent streams without WorldAgentKeyMismatchError", async () => {
    const { world } = openInstalledLocalWorld();
    const { model: rootModel } = createScriptedModel([{ text: "Root reply." }]);
    const { model: childModel } = createScriptedModel([{ text: "Worker reply." }]);
    const compiled = await compileFromMemory({
      instructions: "Coordinate.",
      model: "openai/gpt-5.4",
      name: "root-host-agent",
      subagents: {
        worker: {
          description: "Runs work.",
          instructions: "Do work.",
          model: "openai/gpt-5.4",
        },
      },
    });
    const rawWorker = compiled.agentConfig.subagents?.worker as Record<string, unknown>;
    const agentConfig = {
      ...compiled.agentConfig,
      model: rootModel,
      modelContextWindowTokens: 128_000,
      subagents: {
        worker: {
          ...rawWorker,
          model: childModel,
          modelContextWindowTokens: 128_000,
        },
      },
    };
    const source = createMemoryRuntimeCompiledArtifactsSource({
      agentConfig,
      appRoot: compiled.hostMetadata.appRoot,
      hostMetadata: compiled.hostMetadata,
      id: "root-and-worker-agent-key",
      metadata: null,
      modelMetadata: EMPTY_MODEL_METADATA,
    });
    const rootRuntime = createHostedWorldActorRuntime({ compiledArtifactsSource: source, world });
    const workerRuntime = createHostedWorldActorRuntime({
      compiledArtifactsSource: source,
      nodeId: "subagents/worker",
      world,
    });
    cleanups.push(
      () => rootRuntime.close(),
      () => workerRuntime.close(),
    );

    const childHandle = await workerRuntime.createSession({
      adapter: { kind: "http" },
      auth: aliceAuth,
      input: { message: "Do child task" },
    });
    const events = await waitForDeliverySettled(
      rootRuntime,
      childHandle.sessionId,
      childHandle.deliveryId!,
    );
    expect(replyTexts(events)).toEqual(["Worker reply."]);
  });

  it("closes evicted cached hosted runtimes when the 64-entry LRU overflows", () => {
    const closedIds: number[] = [];
    const prefix = `evict-${crypto.randomUUID()}`;
    for (let index = 0; index < 129; index += 1) {
      const id = `${prefix}-${index}`;
      const source = createMemoryRuntimeCompiledArtifactsSource({
        agentConfig: {} as never,
        appRoot: "/tmp/evict",
        hostMetadata: {} as never,
        id,
        metadata: null,
        modelMetadata: EMPTY_MODEL_METADATA,
      });
      cachedHostedWorldActorRuntime(source, () => ({
        async close() {
          closedIds.push(index);
        },
        createSession: vi.fn() as never,
        dispatchContinuation: vi.fn() as never,
        dispatchSession: vi.fn() as never,
        getEventStream: vi.fn() as never,
        getLineStream: vi.fn() as never,
        getStreamTailIndex: vi.fn() as never,
        resolveContinuation: vi.fn() as never,
      }));
    }
    expect(closedIds.length).toBeGreaterThanOrEqual(65);
  });

  it("honors initial channel deliver filtering and context-only payload replacement", async () => {
    const { world } = openInstalledLocalWorld();
    const seenPrompts: string[] = [];
    const scripted = createScriptedModel((call) => {
      seenPrompts.push(JSON.stringify(call.prompt));
      return { text: `Reply ${seenPrompts.length}.` };
    });
    const compiled = await compileFromMemory({
      instructions: "Respond concisely.",
      model: "openai/gpt-5.4",
      name: "initial-deliver-filter-agent",
    });
    const dropChannel = defineChannel({
      deliver: () => ({}),
      routes: [],
    });
    const contextOnlyChannel = defineChannel({
      deliver: () => ({ context: ["Replacement context only."] }),
      routes: [],
    });
    const agentConfig = {
      ...compiled.agentConfig,
      channels: {
        contextOnly: contextOnlyChannel,
        drop: dropChannel,
      },
      experimental: { workflow: { retention: "default" as const } },
      model: scripted.model,
      modelContextWindowTokens: 128_000,
    };
    const source = createMemoryRuntimeCompiledArtifactsSource({
      agentConfig,
      appRoot: compiled.hostMetadata.appRoot,
      hostMetadata: compiled.hostMetadata,
      id: "initial-deliver-filter-test",
      metadata: null,
      modelMetadata: EMPTY_MODEL_METADATA,
    });
    const runtime = createHostedWorldActorRuntime({ compiledArtifactsSource: source, world });
    cleanups.push(() => runtime.close());

    const dropped = await runtime.createSession({
      adapter: { kind: "channel:drop" },
      auth: aliceAuth,
      channelName: "drop",
      delivery: { channelKind: "drop", channelName: "drop", deliveryId: "drop-init-1" },
      input: { message: "Secret text that must never reach the model" },
    });
    const droppedEvents = await waitForDeliverySettled(runtime, dropped.sessionId, "drop-init-1");
    expect(
      droppedEvents.some(
        (event) =>
          event.type === "delivery.settled" &&
          event.data.deliveryId === "drop-init-1" &&
          event.data.outcome === "ignored",
      ),
    ).toBe(true);
    expect(seenPrompts).toHaveLength(0);

    const replaced = await runtime.createSession({
      adapter: { kind: "channel:contextOnly" },
      auth: aliceAuth,
      channelName: "contextOnly",
      delivery: {
        channelKind: "contextOnly",
        channelName: "contextOnly",
        deliveryId: "ctx-only-init-1",
      },
      input: { message: "Original text that must not be forwarded" },
    });
    const replacedEvents = await waitForDeliverySettled(
      runtime,
      replaced.sessionId,
      "ctx-only-init-1",
    );
    expect(replyTexts(replacedEvents)).toEqual(["Reply 1."]);
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain("Replacement context only.");
    expect(seenPrompts[0]).not.toContain("Original text that must not be forwarded");
  });

  it("clears persisted defineState keys when a channel deliver hook updates them to undefined", async () => {
    const { world } = openInstalledLocalWorld();
    const noteState = defineState<string | undefined>(
      `hosted-runtime.clearable-note.${crypto.randomUUID()}`,
      () => undefined,
    );
    const observedNotes: Array<string | undefined> = [];
    const readNoteTool = defineTool({
      description: "Read the note state.",
      execute: async () => {
        const value = noteState.get();
        observedNotes.push(value);
        return { note: value ?? null };
      },
      inputSchema: { type: "object", properties: {} },
    });
    let callCount = 0;
    const scripted = createScriptedModel(() => {
      callCount += 1;
      if (callCount === 1 || callCount === 3) {
        return {
          toolCall: {
            id: `call-read-${callCount}`,
            input: {},
            name: "read_note",
          },
        };
      }
      return { text: `Done ${callCount}.` };
    });
    const statefulChannel = defineChannel({
      deliver: (delivery) => {
        if (delivery.message === "set") {
          noteState.update(() => "persisted-value");
        } else if (delivery.message === "clear") {
          noteState.update(() => undefined);
        }
        return delivery;
      },
      routes: [],
    });
    const compiled = await compileFromMemory({
      instructions: "Use read_note on each turn.",
      model: "openai/gpt-5.4",
      name: "deliver-state-delete-agent",
    });
    const agentConfig = {
      ...compiled.agentConfig,
      channels: { stateful: statefulChannel },
      experimental: { workflow: { retention: "default" as const } },
      model: scripted.model,
      modelContextWindowTokens: 128_000,
      tools: { read_note: readNoteTool },
    };
    const source = createMemoryRuntimeCompiledArtifactsSource({
      agentConfig,
      appRoot: compiled.hostMetadata.appRoot,
      hostMetadata: compiled.hostMetadata,
      id: "deliver-state-delete-test",
      metadata: null,
      modelMetadata: EMPTY_MODEL_METADATA,
    });
    const runtime = createHostedWorldActorRuntime({ compiledArtifactsSource: source, world });
    cleanups.push(() => runtime.close());

    const created = await runtime.createSession({
      adapter: { kind: "channel:stateful" },
      auth: aliceAuth,
      channelName: "stateful",
      delivery: { channelKind: "stateful", channelName: "stateful", deliveryId: "state-set-1" },
      input: { message: "set" },
    });
    await waitForDeliverySettled(runtime, created.sessionId, "state-set-1");
    expect(observedNotes).toEqual(["persisted-value"]);

    const cleared = await runtime.dispatchSession({
      command: {
        auth: aliceAuth,
        delivery: { channelKind: "stateful", channelName: "stateful", deliveryId: "state-clear-2" },
        kind: "send",
        payload: { message: "clear" },
      },
      sessionId: created.sessionId,
    });
    expect(cleared.status).toBe("accepted");
    await waitForDeliverySettled(runtime, created.sessionId, "state-clear-2");
    expect(observedNotes).toEqual(["persisted-value", undefined]);
  });

  it("persists object-valued defineState mutated in place by a channel deliver hook", async () => {
    const { world } = openInstalledLocalWorld();
    const counterState = defineState<{ count: number }>(
      `hosted-runtime.mutable-counter.${crypto.randomUUID()}`,
      () => ({ count: 0 }),
    );
    const observedCounts: number[] = [];
    const readCountTool = defineTool({
      description: "Read the counter state.",
      execute: async () => {
        const value = counterState.get().count;
        observedCounts.push(value);
        return { count: value };
      },
      inputSchema: { type: "object", properties: {} },
    });
    let callCount = 0;
    const scripted = createScriptedModel(() => {
      callCount += 1;
      if (callCount === 1 || callCount === 3) {
        return {
          toolCall: {
            id: `call-count-${callCount}`,
            input: {},
            name: "read_count",
          },
        };
      }
      return { text: `Done ${callCount}.` };
    });
    const mutableChannel = defineChannel({
      deliver: (delivery) => {
        if (delivery.message === "inc" || delivery.message === "drop") {
          counterState.update((state) => {
            state.count += 1;
            return state;
          });
        }
        return delivery.message === "drop" ? {} : delivery;
      },
      routes: [],
    });
    const compiled = await compileFromMemory({
      instructions: "Use read_count on each turn.",
      model: "openai/gpt-5.4",
      name: "deliver-state-inplace-agent",
    });
    const agentConfig = {
      ...compiled.agentConfig,
      channels: { mutable: mutableChannel },
      experimental: { workflow: { retention: "default" as const } },
      model: scripted.model,
      modelContextWindowTokens: 128_000,
      tools: { read_count: readCountTool },
    };
    const source = createMemoryRuntimeCompiledArtifactsSource({
      agentConfig,
      appRoot: compiled.hostMetadata.appRoot,
      hostMetadata: compiled.hostMetadata,
      id: "deliver-state-inplace-test",
      metadata: null,
      modelMetadata: EMPTY_MODEL_METADATA,
    });
    const runtime = createHostedWorldActorRuntime({ compiledArtifactsSource: source, world });
    cleanups.push(() => runtime.close());

    const created = await runtime.createSession({
      adapter: { kind: "channel:mutable" },
      auth: aliceAuth,
      channelName: "mutable",
      delivery: { channelKind: "mutable", channelName: "mutable", deliveryId: "counter-1" },
      input: { message: "inc" },
    });
    await waitForDeliverySettled(runtime, created.sessionId, "counter-1");
    expect(observedCounts).toEqual([1]);

    const dropped = await runtime.dispatchSession({
      command: {
        auth: aliceAuth,
        delivery: { channelKind: "mutable", channelName: "mutable", deliveryId: "counter-drop-2" },
        kind: "send",
        payload: { message: "drop" },
      },
      sessionId: created.sessionId,
    });
    expect(dropped.status).toBe("accepted");
    await waitForDeliverySettled(runtime, created.sessionId, "counter-drop-2");

    const coldRuntime = createHostedWorldActorRuntime({
      autoRegisterQueueHandler: false,
      compiledArtifactsSource: source,
      world,
    });
    cleanups.push(() => coldRuntime.close());

    const second = await coldRuntime.dispatchSession({
      command: {
        auth: aliceAuth,
        delivery: { channelKind: "mutable", channelName: "mutable", deliveryId: "counter-3" },
        kind: "send",
        payload: { message: "inc" },
      },
      sessionId: created.sessionId,
    });
    expect(second.status).toBe("accepted");
    await waitForDeliverySettled(coldRuntime, created.sessionId, "counter-3");
    expect(observedCounts).toEqual([1, 3]);
  });

  it("resolves defineParentSandbox() and prebuilt artifacts via agent.sandbox() on subagent runtimes", async () => {
    const { world } = openInstalledLocalWorld();
    const prepareSpy = vi.fn(async () => ({ prepared: true }));
    const startedSessionIds: string[] = [];
    const provider = defineSandboxProvider({
      environment: () => ({
        async onSessionEnd() {},
        prepare: prepareSpy,
        async resume(context) {
          return mockSandbox({ id: context.session.id }).connection;
        },
        async start(context) {
          startedSessionIds.push(context.session.id);
          return {
            connection: mockSandbox({ id: context.session.id }).connection,
            state: { id: context.session.id },
          };
        },
      }),
      name: "parent-inheritance-test-provider",
    });
    const parentEnv = provider.environment();
    const probeTool = defineTool({
      description: "Touch the shared sandbox.",
      execute: async (_input, ctx) => {
        await ctx.getSandbox();
        return { ok: true };
      },
      inputSchema: { type: "object", properties: {} },
    });
    let childStep = 0;
    const childScripted = createScriptedModel(() => {
      childStep += 1;
      if (childStep === 1) {
        return { toolCall: { id: "probe-1", input: {}, name: "probe" } };
      }
      return { text: "Shared sandbox ok." };
    });
    const compiled = await compileFromMemory({
      instructions: "Root.",
      model: "openai/gpt-5.4",
      name: "parent-sandbox-root",
      subagents: {
        child: {
          description: "Child sharing parent sandbox.",
          instructions: "Call probe.",
          model: "openai/gpt-5.4",
        },
      },
    });
    const rawChild = compiled.agentConfig.subagents?.child as Record<string, unknown>;
    const agentConfig = {
      ...compiled.agentConfig,
      experimental: { workflow: { retention: "default" as const } },
      model: createScriptedModel(["Root."]).model,
      modelContextWindowTokens: 128_000,
      sandbox: {
        environment: parentEnv,
        select: defineSandbox(() => parentEnv.open()),
      },
      subagents: {
        child: {
          ...rawChild,
          model: childScripted.model,
          modelContextWindowTokens: 128_000,
          sandbox: defineParentSandbox(),
          tools: { probe: probeTool },
        },
      },
    };
    const source = createMemoryRuntimeCompiledArtifactsSource({
      agentConfig,
      appRoot: compiled.hostMetadata.appRoot,
      hostMetadata: compiled.hostMetadata,
      id: "parent-sandbox-inheritance-test",
      metadata: null,
      modelMetadata: EMPTY_MODEL_METADATA,
      sandboxPreparedArtifacts: createSandboxPreparedArtifactsManifest([
        {
          artifact: { prepared: true },
          nodeId: "__root__",
          providerName: "parent-inheritance-test-provider",
        },
      ]),
    });
    const childRuntime = createHostedWorldActorRuntime({
      compiledArtifactsSource: source,
      nodeId: "subagents/child",
      world,
    });
    cleanups.push(() => childRuntime.close());

    const handle = await childRuntime.createSession({
      adapter: {
        kind: "subagent",
        state: {
          callId: "call-parent-1",
          parentContinuationToken: "parent-cont-1",
          sandboxSessionId: "parent-session-shared-key",
          subagentName: "child",
        },
      },
      auth: aliceAuth,
      delivery: { channelKind: "subagent", channelName: "subagent", deliveryId: "child-probe-1" },
      input: { message: "Probe parent sandbox" },
    });
    const events = await waitForDeliverySettled(childRuntime, handle.sessionId, "child-probe-1");
    expect(replyTexts(events)).toEqual(["Shared sandbox ok."]);
    expect(startedSessionIds).toEqual(["parent-session-shared-key"]);
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  it("omits ephemeral live progress lines on follow=false getLineStream and rejects unknown sessions with WorkflowRunNotFoundError", async () => {
    const { world } = openInstalledLocalWorld();
    const { source } = await createMemorySource({
      id: "hosted-line-stream-progress-test",
      model: createScriptedModel([
        { text: "Alpha beta gamma delta epsilon reply." },
        { text: "Second turn reply." },
      ]).model,
      name: "hosted-line-stream-progress-agent",
    });
    const runtime = createHostedWorldActorRuntime({ compiledArtifactsSource: source, world });
    cleanups.push(() => runtime.close());

    expect(await runtime.getStreamVersion!("missing-session-id")).toBeUndefined();
    await expect(
      runtime.getLineStream("missing-session-id", { follow: false }),
    ).rejects.toMatchObject({ name: "WorkflowRunNotFoundError" });
    await expect(runtime.getStreamTailInfo!("missing-session-id")).rejects.toMatchObject({
      name: "WorkflowRunNotFoundError",
    });

    const created = await runtime.createSession({
      adapter: { kind: "http" },
      auth: aliceAuth,
      delivery: { channelKind: "http", channelName: "http", deliveryId: "line-turn-1" },
      input: { message: "First message" },
    });
    await waitForDeliverySettled(runtime, created.sessionId, "line-turn-1");

    const second = await runtime.dispatchSession({
      command: {
        auth: aliceAuth,
        delivery: { channelKind: "http", channelName: "http", deliveryId: "line-turn-2" },
        kind: "send",
        payload: { message: "Second message" },
      },
      sessionId: created.sessionId,
    });
    expect(second.status).toBe("accepted");
    await waitForDeliverySettled(runtime, created.sessionId, "line-turn-2");

    const tailInfo = await runtime.getStreamTailInfo!(created.sessionId);
    const stream = await runtime.getLineStream(created.sessionId, {
      follow: false,
      startIndex: 0,
      tailIndex: Promise.resolve(tailInfo.tailIndex),
    });
    const reader = stream.getReader();
    const lines: unknown[] = [];
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        lines.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }
    expect(lines.length).toBe(tailInfo.tailIndex + 1);
    expect(lines.some((line) => isStoredLine(line) && isLiveProgress(line))).toBe(false);
    expect(JSON.stringify(lines)).toContain("Second message");
  });

  it("stamps $retention=0 on zero-retention runs and reports RunExpiredError after ending", async () => {
    const { world } = openInstalledLocalWorld();
    const { source } = await createMemorySource({
      id: "hosted-zero-retention-test",
      model: createScriptedModel(["Ephemeral reply."]).model,
      name: "hosted-zero-retention-agent",
      retention: 0,
    });
    const runtime = createHostedWorldActorRuntime({ compiledArtifactsSource: source, world });
    cleanups.push(() => runtime.close());

    const created = await runtime.createSession({
      adapter: { kind: "http" },
      auth: aliceAuth,
      delivery: { channelKind: "http", channelName: "http", deliveryId: "ret-turn-1" },
      input: { message: "Hello ephemeral" },
    });
    await waitForDeliverySettled(runtime, created.sessionId, "ret-turn-1");

    const run = await world.runs.get(created.sessionId, { resolveData: "none" });
    expect(run.attributes?.["$retention"]).toBe("0");

    await runtime.endSession(created.sessionId, "user_reset");
    expect(await runtime.hasRunnableOwner!(created.sessionId)).toBe(false);
    await expect(runtime.getStreamTailInfo!(created.sessionId)).rejects.toMatchObject({
      name: "RunExpiredError",
    });
    const coldReader = createHostedWorldActorRuntime({ compiledArtifactsSource: source, world });
    cleanups.push(() => coldReader.close());
    await expect(
      (await coldReader.getLineStream(created.sessionId, { follow: false })).getReader().read(),
    ).rejects.toMatchObject({
      name: "RunExpiredError",
    });
  });

  it("cancels the parent turn when a relayed child budget request is denied", async () => {
    const { world } = openInstalledLocalWorld();
    const { source } = await createMemorySource({
      id: "hosted-budget-deny-cancel-test",
      model: createScriptedModel(["Should not finish."]).model,
      name: "hosted-budget-deny-cancel-agent",
    });
    const runtime = createHostedWorldActorRuntime({ compiledArtifactsSource: source, world });
    cleanups.push(() => runtime.close());

    const parentSessionId = mintWorldRunId(world);
    const turnId = "turn_parent_budget";
    const interactionId = "int_budget_1";
    const seededHarnessSession = withRelays(
      withPublished(
        {
          compaction: {},
          continuationToken: "parent-budget-token",
          history: [],
          sessionId: parentSessionId,
        },
        [
          { data: {}, type: "session.started" },
          { data: { deliveryId: "d_parent_0" }, type: "delivery.admitted" },
          {
            data: { cause: { deliveryId: "d_parent_0" }, follows: null, turnId },
            type: "turn.started",
          },
          {
            data: {
              deliveryId: "d_parent_0",
              parts: [{ kind: "text", text: "Run worker" }],
              turnId,
            },
            type: "delivery.consumed",
          },
          {
            data: {
              interactionId,
              origin: { interactionId: "child_budget_1", sessionId: "child_sess_1" },
              request: {
                kind: "budget",
                options: [
                  { id: "approve", label: "Approve" },
                  { id: DENY_OPTION_ID, label: "Deny" },
                ],
                prompt: "Extend session budget?",
              },
              subject: { turnId },
            },
            scope: { turnId },
            type: "interaction.opened",
          },
        ],
      ),
      {
        [interactionId]: {
          childContinuationToken: "child-budget-token-missing",
          childSessionInbox: { sessionId: "child_sess_1" },
        },
      },
    );
    const specVersion = requireFencedWorld(world);
    const io = createRunIo(
      { queueNamespace: "hosted-budget-deny-cancel-agent", world },
      specVersion,
    );
    const seededRecord = {
      ...createInitialSessionRecord(parentSessionId, Date.now()),
      agentKey: "hosted-budget-deny-cancel-agent",
      state: seededHarnessSession.state,
    };
    const handle = await io.open(parentSessionId, true, { fresh: true, runId: parentSessionId });
    await io.cas(handle!, () => ({ kind: "write", record: seededRecord, result: undefined }));

    const denied = await runtime.dispatchSession({
      command: {
        auth: aliceAuth,
        delivery: { channelKind: "http", channelName: "http", deliveryId: "d_budget_deny" },
        kind: "send",
        payload: {
          answers: [{ interactionId, optionId: DENY_OPTION_ID }],
        },
      },
      sessionId: parentSessionId,
    });
    expect(denied.status).toBe("accepted");

    await until(async () => {
      const turnState = await runtime.getTurnState!(parentSessionId);
      return turnState.status === "idle" ? true : undefined;
    }, "parent turn to be cancelled after relayed budget denial");
  });

  it("preserves follow-up history across a channel adapter with fetchFile/deliver", async () => {
    const { world } = openInstalledLocalWorld();
    const seededChannel = defineChannel({
      async fetchFile() {
        return null;
      },
      routes: [POST("/seeded", async () => new Response("ok"))],
    });
    const scripted = createScriptedModel(["heron", "egret"]);
    const compiled = await compileFromMemory({
      instructions: "Respond concisely.",
      model: "openai/gpt-5.4",
      name: "hosted-seeded-history-agent",
    });
    const agentConfig = {
      ...compiled.agentConfig,
      channels: { seeded: seededChannel },
      experimental: { workflow: { retention: "default" as const } },
      model: scripted.model,
      modelContextWindowTokens: 128_000,
    };
    const source = createMemoryRuntimeCompiledArtifactsSource({
      agentConfig,
      appRoot: compiled.hostMetadata.appRoot,
      hostMetadata: compiled.hostMetadata,
      id: "hosted-seeded-history-test",
      metadata: null,
      modelMetadata: EMPTY_MODEL_METADATA,
    });
    const runtime = createHostedWorldActorRuntime({ compiledArtifactsSource: source, world });
    cleanups.push(() => runtime.close());

    const address = createChannelOperations({
      adapter: { kind: "channel:seeded" },
      channelName: "seeded",
      runtime,
    }).from(`seeded:${crypto.randomUUID()}`);

    const created = await address.create({
      auth: aliceAuth,
      history: [
        { id: "alice-1", role: "user", text: "What code word should we use?" },
        { id: "agent-1", role: "assistant", text: "The code word is heron." },
      ],
    });
    expect(created.created).toBe(true);

    const first = await address.send("What was the code word earlier?", { auth: aliceAuth });
    const firstEvents = await waitForDeliverySettled(runtime, first.sessionId, first.deliveryId);
    const firstConsumed = firstEvents.find(
      (event) => event.type === "delivery.consumed" && event.data.deliveryId === first.deliveryId,
    );
    expect(firstConsumed?.type === "delivery.consumed" ? firstConsumed.data.history : []).toEqual([
      expect.objectContaining({ id: "alice-1", role: "user" }),
      expect.objectContaining({ id: "agent-1", role: "assistant" }),
    ]);

    const second = await address.send("What is the code word now?", {
      auth: aliceAuth,
      history: [
        { id: "bob-1", role: "user", text: "Please rotate the code word." },
        { id: "agent-2", role: "assistant", text: "The code word is now egret." },
      ],
    });
    const secondEvents = await waitForDeliverySettled(runtime, second.sessionId, second.deliveryId);
    const secondConsumed = secondEvents.find(
      (event) => event.type === "delivery.consumed" && event.data.deliveryId === second.deliveryId,
    );
    expect(secondConsumed?.type === "delivery.consumed" ? secondConsumed.data.history : []).toEqual(
      [
        expect.objectContaining({ id: "bob-1", role: "user" }),
        expect.objectContaining({ id: "agent-2", role: "assistant" }),
      ],
    );
    expect(JSON.stringify(scripted.calls[1])).toContain("egret");
  });

  it("keeps line stream startIndex aligned across concurrent and replayed idempotencyKey retries", async () => {
    const { world } = openInstalledLocalWorld();
    const { source } = await createMemorySource({
      id: "hosted-idempotency-line-alignment-test",
      model: createScriptedModel(["Ack 1.", "Ack 2.", "Ack 3."]).model,
      name: "hosted-idempotency-line-alignment-agent",
    });
    const runtime = createHostedWorldActorRuntime({ compiledArtifactsSource: source, world });
    cleanups.push(() => runtime.close());

    const address = createChannelOperations({
      adapter: { kind: "http" },
      channelName: "target",
      runtime,
    }).from(`deliveries:${crypto.randomUUID()}`);

    const sendKeyed = (message: string, idempotencyKey?: string) =>
      address.send(message, { auth: null, idempotencyKey, turnPolicy: "queue" });

    const [firstA, firstB] = await Promise.all([
      sendKeyed("Turn one", "key-one"),
      sendKeyed("Turn one", "key-one"),
    ]);
    expect(firstB.sessionId).toBe(firstA.sessionId);
    await Promise.all([
      waitForDeliverySettled(runtime, firstA.sessionId, firstA.deliveryId),
      waitForDeliverySettled(runtime, firstB.sessionId, firstB.deliveryId),
    ]);

    const [replayFirst, secondA, secondB] = await Promise.all([
      sendKeyed("Turn one", "key-one"),
      sendKeyed("Turn two", "key-two"),
      sendKeyed("Turn two", "key-two"),
    ]);
    await Promise.all([
      waitForDeliverySettled(runtime, replayFirst.sessionId, replayFirst.deliveryId),
      waitForDeliverySettled(runtime, secondA.sessionId, secondA.deliveryId),
      waitForDeliverySettled(runtime, secondB.sessionId, secondB.deliveryId),
    ]);

    const tailBeforeThird = await runtime.getStreamTailInfo!(firstA.sessionId);
    const storedLines: unknown[] = [];
    const reader = (
      await runtime.getLineStream(firstA.sessionId, { follow: false, startIndex: 0 })
    ).getReader();
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        storedLines.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }
    expect(storedLines.length).toBe(tailBeforeThird.tailIndex + 1);

    const third = await sendKeyed("Turn three");
    await waitForDeliverySettled(runtime, third.sessionId, third.deliveryId);
    const thirdSlice = await readAllEvents(runtime, third.sessionId, {
      follow: false,
      startIndex: storedLines.length,
    });
    expect(
      thirdSlice.some(
        (event) =>
          event.type === "delivery.consumed" &&
          event.data.parts.some((part) => part.kind === "text" && part.text === "Turn three"),
      ),
    ).toBe(true);
  });

  it("routes subagent follow-up dispatchSession and queue wakes through a cold root runtime to the subagent model", async () => {
    const { world } = openInstalledLocalWorld();
    const rootScripted = createScriptedModel(["ROOT_MODEL_WRONG", "ROOT_MODEL_WRONG"]);
    const workerScripted = createScriptedModel([
      "WORKER_TURN_1",
      "WORKER_TURN_2",
      "WORKER_QUEUED_TURN_3",
    ]);
    const compiled = await compileFromMemory({
      instructions: "Respond concisely.",
      model: "openai/gpt-5.4",
      name: "root-delegates-subagent-routing-agent",
      subagents: {
        worker: {
          description: "Worker",
          instructions: "Do worker tasks.",
          model: "openai/gpt-5.4",
        },
      },
    });
    const rawWorker = compiled.agentConfig.subagents?.worker as Record<string, unknown>;
    const agentConfig = {
      ...compiled.agentConfig,
      experimental: { workflow: { retention: "default" as const } },
      model: rootScripted.model,
      modelContextWindowTokens: 128_000,
      subagents: {
        worker: {
          ...rawWorker,
          model: workerScripted.model,
          modelContextWindowTokens: 128_000,
        },
      },
    };
    const source = createMemoryRuntimeCompiledArtifactsSource({
      agentConfig,
      appRoot: compiled.hostMetadata.appRoot,
      hostMetadata: compiled.hostMetadata,
      id: "root-delegates-subagent-routing",
      metadata: null,
      modelMetadata: EMPTY_MODEL_METADATA,
    });

    const starterWorkerRuntime = createHostedWorldActorRuntime({
      compiledArtifactsSource: source,
      nodeId: "subagents/worker",
      world,
    });
    cleanups.push(() => starterWorkerRuntime.close());

    const childHandle = await starterWorkerRuntime.createSession({
      adapter: { kind: "http" },
      auth: aliceAuth,
      delivery: { channelKind: "subagent", channelName: "subagent", deliveryId: "sub-turn-1" },
      input: { message: "Start worker" },
    });
    const turn1Events = await waitForDeliverySettled(
      starterWorkerRuntime,
      childHandle.sessionId,
      "sub-turn-1",
    );
    expect(replyTexts(turn1Events)).toEqual(["WORKER_TURN_1"]);

    const coldRootRuntime = createHostedWorldActorRuntime({
      compiledArtifactsSource: source,
      world,
    });
    cleanups.push(() => coldRootRuntime.close());

    const turn2Dispatch = await coldRootRuntime.dispatchSession({
      command: {
        auth: aliceAuth,
        delivery: { channelKind: "subagent", channelName: "subagent", deliveryId: "sub-turn-2" },
        kind: "send",
        payload: { message: "Check worker" },
      },
      sessionId: childHandle.sessionId,
    });
    expect(turn2Dispatch.status).toBe("accepted");
    const turn2Events = await waitForDeliverySettled(
      coldRootRuntime,
      childHandle.sessionId,
      "sub-turn-2",
    );
    expect(replyTexts(turn2Events)).toEqual(["WORKER_TURN_1", "WORKER_TURN_2"]);

    const baseWorld: WorldPort = world;
    const queuedMessages: unknown[] = [];
    const queueInterceptWorld: WorldPort = {
      ...baseWorld,
      async queue(queueName, message, opts) {
        queuedMessages.push(message);
        return await baseWorld.queue(queueName, message, opts);
      },
    };
    const producerRoot = createHostedWorldActorRuntime({
      autoRegisterQueueHandler: false,
      compiledArtifactsSource: source,
      runInRequest: false,
      world: queueInterceptWorld,
    });
    const consumerRoot = createHostedWorldActorRuntime({
      autoRegisterQueueHandler: false,
      compiledArtifactsSource: source,
      world,
    });
    cleanups.push(
      () => producerRoot.close(),
      () => consumerRoot.close(),
    );

    const turn3Dispatch = await producerRoot.dispatchSession({
      command: {
        auth: aliceAuth,
        delivery: { channelKind: "subagent", channelName: "subagent", deliveryId: "sub-turn-3" },
        kind: "send",
        payload: { message: "Queued wake worker" },
      },
      sessionId: childHandle.sessionId,
    });
    expect(turn3Dispatch.status).toBe("accepted");
    expect(queuedMessages.length).toBeGreaterThan(0);
    await consumerRoot.handleQueueMessage(queuedMessages.at(-1));

    const turn3Events = await waitForDeliverySettled(
      consumerRoot,
      childHandle.sessionId,
      "sub-turn-3",
    );
    expect(replyTexts(turn3Events)).toEqual([
      "WORKER_TURN_1",
      "WORKER_TURN_2",
      "WORKER_QUEUED_TURN_3",
    ]);
    expect(rootScripted.calls).toHaveLength(0);
  });

  it("forwards relayed HITL approvals from a cold root runtime directly to a WorldActor subagent child session", async () => {
    const { world } = openInstalledLocalWorld();
    const rootScripted = createScriptedModel(["ROOT_UNEXPECTED"]);
    const workerScripted = createScriptedModel([
      { toolCall: { id: "ship-1", input: { release: "canary-v1" }, name: "ship_release" } },
      "WORKER_SHIPPED:canary-v1",
    ]);
    const shipRelease = defineTool({
      approval: always(),
      description: "Ship a canary release after approval.",
      execute: async ({ release }) => ({ release, shipped: true }),
      inputSchema: z.object({ release: z.string() }),
    });
    const compiled = await compileFromMemory({
      instructions: "Root agent.",
      model: "openai/gpt-5.4",
      name: "hosted-subagent-hitl-relay-agent",
    });
    const agentConfig = {
      ...compiled.agentConfig,
      experimental: { workflow: { retention: "default" as const } },
      model: rootScripted.model,
      modelContextWindowTokens: 128_000,
      subagents: {
        worker: {
          description: "Worker subagent with approval-gated ship_release tool.",
          instructions: "Worker subagent.",
          model: workerScripted.model,
          modelContextWindowTokens: 128_000,
          tools: { ship_release: shipRelease },
        },
      },
    };
    const source = createMemoryRuntimeCompiledArtifactsSource({
      agentConfig,
      appRoot: compiled.hostMetadata.appRoot,
      hostMetadata: compiled.hostMetadata,
      id: "hosted-subagent-hitl-relay",
      metadata: null,
      modelMetadata: EMPTY_MODEL_METADATA,
    });

    const childContinuationToken = `agent-session:wf_relay:${crypto.randomUUID()}`;
    const starterWorkerRuntime = createHostedWorldActorRuntime({
      compiledArtifactsSource: source,
      nodeId: "subagents/worker",
      world,
    });
    const childHandle = await starterWorkerRuntime.createSession({
      adapter: { kind: "http" },
      auth: aliceAuth,
      continuationToken: childContinuationToken,
      delivery: { channelKind: "subagent", channelName: "subagent", deliveryId: "sub-ship-1" },
      input: { message: "Ship canary release." },
    });
    const childOpened = await until(async () => {
      const events = await readAllEvents(starterWorkerRuntime, childHandle.sessionId, {
        follow: false,
      });
      return events.find((event) => event.type === "interaction.opened");
    }, "worker subagent to park on ship_release approval");
    await starterWorkerRuntime.idle();
    await starterWorkerRuntime.close();

    const parentSessionId = mintWorldRunId(world);
    const parentTurnId = "turn_0";
    const mirroredInteractionId = `mirror_${childOpened.data.interactionId}`;
    const seededParent = withRelays(
      withPublished(
        {
          compaction: {},
          continuationToken: "parent-relay-token",
          history: [],
          sessionId: parentSessionId,
          state: {},
        },
        [
          {
            data: { cause: { deliveryId: "d_parent_0" }, follows: null, turnId: parentTurnId },
            scope: { turnId: parentTurnId },
            type: "turn.started",
          },
          {
            data: {
              interactionId: mirroredInteractionId,
              origin: {
                interactionId: childOpened.data.interactionId,
                sessionId: childHandle.sessionId,
              },
              request: childOpened.data.request,
              subject: { turnId: parentTurnId },
            },
            scope: { turnId: parentTurnId },
            type: "interaction.opened",
          },
        ],
      ),
      {
        [mirroredInteractionId]: {
          childContinuationToken,
        },
      },
    );
    const io = createRunIo(
      { queueNamespace: "hosted-subagent-hitl-relay-agent", world },
      requireFencedWorld(world),
    );
    const parentHandle = await io.open(parentSessionId, true, {
      fresh: true,
      runId: parentSessionId,
    });
    await io.cas(parentHandle!, () => ({
      kind: "write",
      record: {
        ...createInitialSessionRecord(parentSessionId, Date.now()),
        agentKey: "hosted-subagent-hitl-relay-agent",
        auth: { current: aliceAuth, initiator: aliceAuth },
        state: seededParent.state,
      },
      result: undefined,
    }));

    const coldRootRuntime = createHostedWorldActorRuntime({
      compiledArtifactsSource: source,
      world,
    });
    cleanups.push(() => coldRootRuntime.close());

    const approved = await coldRootRuntime.dispatchSession({
      command: {
        auth: aliceAuth,
        delivery: { channelKind: "http", channelName: "http", deliveryId: "d_approve_ship" },
        kind: "send",
        payload: {
          answers: [{ interactionId: mirroredInteractionId, optionId: "approve" }],
        },
      },
      sessionId: parentSessionId,
    });
    expect(approved.status).toBe("accepted");

    const settledChildEvents = await until(async () => {
      const events = await readAllEvents(coldRootRuntime, childHandle.sessionId, {
        follow: false,
      });
      return events.some((event) => event.type === "turn.settled") ? events : undefined;
    }, "worker subagent turn to settle after relayed approval");
    expect(settledChildEvents.find((event) => event.type === "turn.settled")?.data).toMatchObject({
      outcome: "completed",
    });
    expect(replyTexts(settledChildEvents)).toEqual(["WORKER_SHIPPED:canary-v1"]);
    expect(rootScripted.calls).toHaveLength(0);
  });

  it("does not close an active child runtime when 65 distinct dynamic targets exceed the child cache cap", async () => {
    const world = createMemoryWorld();
    cleanups.push(() => world.close());

    let resumeCalls = 0;
    const firstStepPaused = Promise.withResolvers<void>();
    const releaseFirstStep = Promise.withResolvers<void>();
    const provider = defineSandboxProvider({
      environment: () => ({
        async onSessionEnd() {},
        async prepare() {
          return { prepared: true };
        },
        async resume(context) {
          resumeCalls += 1;
          return mockSandbox({ id: context.session.id }).connection;
        },
        async start(context) {
          const connection = mockSandbox({ id: context.session.id }).connection;
          return {
            connection: withSandboxConnectionDisposal(connection, async () => {}, {
              reopen: () => connection,
            }),
            state: { id: context.session.id },
          };
        },
      }),
      name: "eviction-active-child-provider",
    });

    const runWork = defineTool({
      description: "Run work inside the child sandbox.",
      execute: async ({ phase }, ctx) => {
        await ctx.getSandbox();
        if (phase === "one") {
          firstStepPaused.resolve();
          await releaseFirstStep.promise;
        }
        return { phase };
      },
      inputSchema: z.object({ phase: z.string() }),
    });

    const rootScripted = createScriptedModel(["ROOT_UNEXPECTED"]);
    const workerScripted = createScriptedModel([
      { toolCall: { id: "work-1", input: { phase: "one" }, name: "run_work" } },
      { toolCall: { id: "work-2", input: { phase: "two" }, name: "run_work" } },
      "WORKER_SURVIVED_EVICTION",
    ]);
    const agentName = "hosted-child-eviction-agent";
    const compiled = await compileFromMemory({
      instructions: "Root agent.",
      model: "openai/gpt-5.4",
      name: agentName,
    });
    const agentConfig = {
      ...compiled.agentConfig,
      experimental: { workflow: { retention: "default" as const } },
      model: rootScripted.model,
      modelContextWindowTokens: 128_000,
      subagents: {
        worker: {
          description: "Worker subagent with sandbox.",
          instructions: "Worker subagent.",
          model: workerScripted.model,
          modelContextWindowTokens: 128_000,
          sandbox: provider.environment(),
          tools: { run_work: runWork },
        },
      },
    };
    const source = createMemoryRuntimeCompiledArtifactsSource({
      agentConfig,
      appRoot: compiled.hostMetadata.appRoot,
      hostMetadata: compiled.hostMetadata,
      id: "hosted-child-eviction",
      metadata: null,
      modelMetadata: EMPTY_MODEL_METADATA,
      sandboxPreparedArtifacts: createSandboxPreparedArtifactsManifest([
        {
          artifact: { prepared: true },
          nodeId: "subagents/worker",
          providerName: "eviction-active-child-provider",
        },
      ]),
    });

    const io = createRunIo({ queueNamespace: agentName, world }, requireFencedWorld(world));
    const activeChildId = mintWorldRunId(world);
    const activeHandle = (await io.open(activeChildId, true, {
      fresh: true,
      runId: activeChildId,
    }))!;
    await io.cas(activeHandle, () => ({
      kind: "write",
      record: {
        ...createInitialSessionRecord(activeChildId, Date.now()),
        agentKey: agentName,
        auth: { current: aliceAuth, initiator: aliceAuth },
        harnessState: {
          [SUBAGENT_RUNTIME_TARGET_STATE_KEY]: { nodeId: "subagents/worker" },
        },
      },
      result: undefined,
    }));
    await io.post(
      activeHandle,
      {
        input: {
          auth: aliceAuth,
          deliveries: [
            { deliveryId: "child-evict-d1", parts: [{ kind: "text", text: "Start work" }] },
          ],
          deliveryId: "child-evict-d1",
          message: "Start work",
        },
        kind: "input",
      },
      "child-evict-d1",
    );

    const dynamicSessionIds: string[] = [];
    for (let i = 1; i <= 64; i += 1) {
      const dynId = mintWorldRunId(world);
      dynamicSessionIds.push(dynId);
      const dynHandle = (await io.open(dynId, true, { fresh: true, runId: dynId }))!;
      await io.cas(dynHandle, () => ({
        kind: "write",
        record: {
          ...createInitialSessionRecord(dynId, Date.now()),
          agentKey: agentName,
          auth: { current: aliceAuth, initiator: aliceAuth },
          harnessState: {
            [SUBAGENT_RUNTIME_TARGET_STATE_KEY]: {
              dynamicSubagentAgentConfig: {
                description: `Dynamic worker ${i}`,
                instructions: `Dynamic worker ${i}`,
                model: { id: "openai/gpt-5.4" },
                name: `dyn-${i}`,
              },
              nodeId: "subagents/worker",
            },
          },
        },
        result: undefined,
      }));
    }

    const rootRuntime = createHostedWorldActorRuntime({
      compiledArtifactsSource: source,
      runInRequest: false,
      world,
    });
    cleanups.push(() => rootRuntime.close());

    const activeDrive = rootRuntime.handleQueueMessage({
      input: {
        agentKey: agentName,
        eve: 1,
        reason: "delivery",
        sessionId: activeChildId,
      },
    });
    await firstStepPaused.promise;

    for (const dynId of dynamicSessionIds) {
      await rootRuntime.handleQueueMessage({
        input: {
          agentKey: agentName,
          eve: 1,
          reason: "backstop",
          sessionId: dynId,
        },
      });
    }

    releaseFirstStep.resolve();
    await activeDrive;

    const events = await waitForDeliverySettled(rootRuntime, activeChildId, "child-evict-d1");
    expect(replyTexts(events)).toEqual(["WORKER_SURVIVED_EVICTION"]);
    expect(resumeCalls).toBe(0);
    expect(rootScripted.calls).toHaveLength(0);
  });
});
