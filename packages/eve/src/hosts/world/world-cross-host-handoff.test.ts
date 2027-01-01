import { describe, expect, it, vi } from "vitest";

import { createDurableSessionState } from "#execution/durable-session-store.js";
import { registerSessionMembersReader } from "#execution/hosts.js";
import type { SessionTransferState } from "#execution/session/checkpoint.js";
import { readSessionMembers } from "#execution/session-members.js";
import { loadHistoryChunks } from "#hosts/fenced/session-record.js";
import { createEmbeddedRuntime } from "#hosts/runtime/channel-route.js";
import { getRuntimeBackend } from "#hosts/runtime/internal.js";
import { createServerAgent } from "#hosts/runtime/server-runtime.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import {
  createRunIo,
  resolveWorldContinuationSessionId,
  seedWorldActorFromTransferState,
} from "#hosts/world/world-actor-io.js";
import { extractTransferStateFromWorkflowRun } from "#hosts/world/workflow-migration.js";
import type { WorldPort } from "#hosts/world/world-port.js";
import { createSimulatedWorld } from "#testing/simulated-world.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";

function buildTransferState(
  overrides: {
    readonly continuationToken?: string;
    readonly sessionId?: string;
  } = {},
): SessionTransferState {
  const sessionId = overrides.sessionId ?? "wrun_01LEGACYWORKFLOWSESSION";
  const continuationToken = overrides.continuationToken ?? "slack:C123:1700.0001";
  const sessionState = createDurableSessionState({
    session: {
      compaction: {
        summary: "User discussed deploying WorldActor.",
      } as never,
      continuationToken,
      outputSchema: { type: "object", properties: { answer: { type: "string" } } },
      rootSessionId: sessionId,
      sandboxState: {
        drive: { id: "drv_01PERSISTED" },
        running: { sandboxId: "sbx_01LIVE" },
      } as never,
      sessionId,
      state: {},
    },
  });

  return {
    admittedDeliveryKeys: ["deliv-1", "deliv-2"],
    history: [
      { content: "Hello from Workflow host", kind: "user", role: "user" },
      {
        content: [{ text: "Hi! Ready to migrate.", type: "text" }],
        role: "assistant",
      },
    ],
    serializedContext: {
      "eve.auth": { actor: { id: "u-owen", kind: "user" } },
      "eve.customFlag": true,
      workspaceName: "owen-harness",
    },
    sessionState,
  };
}

describe("Workflow → WorldActor cross-host handoff", () => {
  it("seeds an idempotent WorldActor eve.checkpoint preserving history, state, sandboxState, deliveredIds, and continuationToken", async () => {
    let now = 1_700_000_000_000;
    const sim = createSimulatedWorld({ now: () => now });
    const world = sim.world as unknown as WorldPort;
    const transferState = buildTransferState();

    const first = await seedWorldActorFromTransferState(
      world,
      "wrun_01LEGACYWORKFLOWSESSION",
      transferState,
      { now, queueNamespace: "eveactor74657374" },
    );
    expect(first.status).toBe("seeded");
    expect(first.sessionId).toBe("wrun_01LEGACYWORKFLOWSESSION");

    // Idempotent second call must no-op cleanly without duplicating state
    now += 1000;
    const second = await seedWorldActorFromTransferState(
      world,
      "wrun_01LEGACYWORKFLOWSESSION",
      transferState,
      { now, queueNamespace: "eveactor74657374" },
    );
    expect(second.status).toBe("already-seeded");
    expect(second.runId).toBe(first.runId);

    // Verify full state round-trip via WorldActor RunIo
    const io = createRunIo({ queueNamespace: "eveactor74657374", world }, 11);
    const handle = (await io.open("wrun_01LEGACYWORKFLOWSESSION", false))!;
    expect(handle).toBeDefined();
    const loaded = await io.load(handle);
    const record = loaded.record!;
    expect(record).toBeDefined();
    expect(record.sessionId).toBe("wrun_01LEGACYWORKFLOWSESSION");
    expect(record.continuationToken).toBe("slack:C123:1700.0001");
    expect(record.deliveredIds).toEqual(["deliv-1", "deliv-2"]);
    expect(record.outputSchema).toEqual({
      properties: { answer: { type: "string" } },
      type: "object",
    });
    expect(record.compaction).toEqual({ summary: "User discussed deploying WorldActor." });
    expect(record.harnessState?.["eve.runtime.sandboxState"]).toEqual({
      drive: { id: "drv_01PERSISTED" },
      running: { sandboxId: "sbx_01LIVE" },
    });
    expect(record.harnessState?.["eve.customFlag"]).toBe(true);
    expect(record.userState).toEqual({ workspaceName: "owen-harness" });
    expect(record.auth?.current).toEqual({ actor: { id: "u-owen", kind: "user" } });

    const history = await loadHistoryChunks(handle.chunks, record.historyChunkIds);
    expect(history).toHaveLength(2);
    expect(history[0]?.role).toBe("user");
    expect(history[1]?.role).toBe("assistant");

    // Durable continuationToken -> sessionId alias resolves on any cold instance
    const resolvedSessionId = await resolveWorldContinuationSessionId(
      world,
      "slack:C123:1700.0001",
    );
    expect(resolvedSessionId).toBe("wrun_01LEGACYWORKFLOWSESSION");
  });

  it("routes cold WorldActor createEmbeddedRuntime resolveContinuation to the migrated wrun_* session", async () => {
    const sim = createSimulatedWorld({ now: () => 1_700_000_000_000 });
    const world = sim.world as unknown as WorldPort;
    const transferState = buildTransferState({
      continuationToken: "board:thr_84643fb0",
      sessionId: "wrun_01BOARDTHREAD",
    });

    await seedWorldActorFromTransferState(world, "wrun_01BOARDTHREAD", transferState, {
      queueNamespace: "eveactor626f617264",
    });

    const eve = createServerAgent(
      {
        instructions: "Test agent",
        model: "anthropic/claude-sonnet-4-5",
        name: "board",
      },
      {
        storage: vercel({
          queueNamespace: "eveactor626f617264",
          world: sim.world,
        }),
      },
    );
    const channelRuntime = createEmbeddedRuntime(eve);

    const resolved = await channelRuntime.resolveContinuation("board:thr_84643fb0");
    expect(resolved).toEqual({ sessionId: "wrun_01BOARDTHREAD" });

    await eve.close();
  });

  it("admits the creator via readSessionMembers for empty WorldActor sessions (POST /eve/v1/session {} -> GET /stream)", async () => {
    const sim = createSimulatedWorld({ now: () => 1_700_000_000_000 });
    const eve = createServerAgent(
      {
        instructions: "Test agent",
        model: "anthropic/claude-sonnet-4-5",
        name: "smoke",
      },
      {
        storage: vercel({
          queueNamespace: "eveactor736d6f6b65",
          world: sim.world,
        }),
      },
    );
    const backend = getRuntimeBackend(eve);
    const unregister = registerSessionMembersReader(async (sessionId) => {
      const record = await backend.readRecord(sessionId);
      if (record === undefined) return undefined;
      return {
        ...(record.channel?.continuationToken !== undefined && {
          address: record.channel.continuationToken,
        }),
        auths: [
          record.auth?.current,
          record.auth?.initiator,
          ...(record.auth?.steeredBy ?? []),
          record.channel?.auth,
        ],
      };
    });
    try {
      const channelRuntime = createEmbeddedRuntime(eve);
      const owner = {
        attributes: {},
        authenticator: "bearer",
        principalId: "user-owen",
        principalType: "user" as const,
      };
      const stranger = {
        attributes: {},
        authenticator: "bearer",
        principalId: "user-other",
        principalType: "user" as const,
      };

      const created = await channelRuntime.createSession({
        adapter: { kind: "channel:eve", state: {} } as never,
        auth: owner,
        channelName: "eve",
        continuationToken: "session:world-smoke-probe",
        input: {},
      });

      const members = await readSessionMembers(created.sessionId);
      expect(members.kind).toBe("members");
      if (members.kind === "members") {
        expect(members.includes(owner)).toBe(true);
        expect(members.includes(stranger)).toBe(false);
      }

      const stream = await channelRuntime.getEventStream(created.sessionId, { follow: false });
      expect(stream).toBeInstanceOf(ReadableStream);
    } finally {
      unregister();
      await eve.close();
    }
  });

  it("exports and retires the old Workflow session cleanly on { kind: 'handoff-to-world' }", async () => {
    const { runPreparedSession } = await import("#hosts/workflow/session/program.js");
    const handoffSteps = await import("#hosts/workflow/session/handoff-steps.js");
    const exportSpy = vi.spyOn(handoffSteps, "exportSessionToWorldStep").mockResolvedValueOnce({
      kind: "exported",
      runId: "wrun_01NEWWORLD",
      sessionId: "wrun_01OLDWORKFLOW",
      status: "seeded",
    });

    const transferState = buildTransferState({
      continuationToken: "slack:C999:1700.0002",
      sessionId: "wrun_01OLDWORKFLOW",
    });

    const payloads = [
      {
        kind: "handoff-to-world" as const,
        queueNamespace: "eveactor74657374",
      },
    ];
    let disposed = false;
    const inbox = {
      awaitingHandover: false,
      claimedTokens: ["wrun_01OLDWORKFLOW"],
      claimSessionHook: vi.fn(async () => {}),
      claimSessionHooks: vi.fn(async () => {}),
      dispose: vi.fn(async () => {
        disposed = true;
      }),
      drain: () => [],
      hasPending: () => payloads.length > 0,
      next: vi.fn(async () => payloads.shift()),
      onDelivery: () => () => {},
      onInterrupt: () => () => {},
      ownerRunId: () => "wrun_01OLDWORKFLOW",
      restore: () => {},
      takeLeading: () => [],
      takenOver: false,
      whenArrival: async () => {},
      whenBlockedOnHandover: async () => {},
      whenHandoverSettled: async () => {},
      whenPending: async () => {},
      whenTakenOver: async () => new Promise<never>(() => {}),
    };

    const awaitAnchoredResult = vi.fn(async () => ({ output: "should-not-be-called" }));
    const result = await runPreparedSession(
      {
        admittedDeliveryKeys: transferState.admittedDeliveryKeys,
        anchor: { kind: "self" },
        caller: undefined,
        deploymentId: "dpl_old",
        history: transferState.history,
        serializedContext: transferState.serializedContext,
        sessionId: "wrun_01OLDWORKFLOW",
        sessionState: transferState.sessionState,
        sessionTimeoutMs: false,
        sessionWritable: new WritableStream(),
        start: { kind: "parked" },
      },
      inbox as never,
      {
        moves: {
          adoptTakeover: vi.fn(async () => ({ kind: "transferred" as const })),
          awaitAnchoredResult,
          disposeAnchor: vi.fn(async () => {}),
          tryCompactionTransfer: vi.fn(async () => ({
            kind: "retained" as const,
            reason: "same-deployment" as const,
          })),
          tryPrewarmTransfer: vi.fn(async () => ({
            kind: "retained" as const,
            reason: "same-deployment" as const,
          })),
          tryTransfer: vi.fn(async () => ({
            kind: "retained" as const,
            reason: "same-deployment" as const,
          })),
        },
        runTurn: vi.fn(async () => {
          throw new Error("should not run a turn during handoff-to-world");
        }),
      } as never,
    );

    expect(exportSpy).toHaveBeenCalledTimes(1);
    expect(exportSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        queueNamespace: "eveactor74657374",
        sessionId: "wrun_01OLDWORKFLOW",
      }),
    );
    expect(disposed).toBe(true);
    expect(awaitAnchoredResult).not.toHaveBeenCalled();
    expect(result).toEqual({ output: "" });

    exportSpy.mockRestore();
  });

  it("looks up sessionInboxHookToken(sessionCommandHookToken(sessionId)) during lazyWorkflowHandoff in readRecord", async () => {
    const sim = createSimulatedWorld({ now: () => 1_700_000_000_000 });
    const world = sim.world as unknown as WorldPort;
    const legacySessionId = "wrun_41MB8TMBDK0GV4WF5N2TZJWX63";
    const physicalToken = sessionInboxHookToken(sessionCommandHookToken(legacySessionId));

    // Register a legacy Workflow run holding the physical inbox command hook token
    await world.events.create(legacySessionId, {
      eventData: {
        deploymentId: "dpl_legacy",
        executionContext: {},
        input: new Uint8Array(),
        startHook: { token: physicalToken },
        workflowName: "eve/workflow-legacy",
      },
      eventType: "run_created",
      specVersion: 11,
    });

    const workflowRuntimeMod = await import("#hosts/workflow/runtime/runtime.js");
    const transferState = buildTransferState({
      continuationToken: "eve:legacy-test",
      sessionId: legacySessionId,
    });
    const resumeSpy = vi
      .spyOn(workflowRuntimeMod, "resumeHook")
      .mockImplementationOnce(async (token, payload) => {
        expect(token).toBe(physicalToken);
        expect(payload).toEqual({
          kind: "handoff-to-world",
          queueNamespace: "eveactor736d6f6b65",
          targetSessionId: legacySessionId,
        });
        await seedWorldActorFromTransferState(world, legacySessionId, transferState, {
          queueNamespace: "eveactor736d6f6b65",
        });
        return {} as never;
      });

    const eve = createServerAgent(
      {
        instructions: "Test agent",
        model: "anthropic/claude-sonnet-4-5",
        name: "smoke",
      },
      {
        storage: vercel({
          lazyWorkflowHandoff: true,
          lazyWorkflowHandoffTimeoutMs: 2_000,
          queueNamespace: "eveactor736d6f6b65",
          world: sim.world,
        }),
      },
    );
    try {
      const backend = getRuntimeBackend(eve);
      const record = await backend.readRecord(legacySessionId);
      expect(resumeSpy).toHaveBeenCalledTimes(1);
      expect(record).toBeDefined();
      expect(record?.sessionId).toBe(legacySessionId);
      expect(record?.deliveredIds).toEqual(["deliv-1", "deliv-2"]);
    } finally {
      resumeSpy.mockRestore();
      await eve.close();
    }
  });

  it("forwards existingRun.deploymentId to world.getEncryptionKeyForRun for cross-deployment checkpoint reads", async () => {
    const keyA = new Uint8Array(32).fill(0xaa);
    const keyB = new Uint8Array(32).fill(0xbb);
    const sim = createSimulatedWorld({ now: () => 1_700_000_000_000 });
    const baseWorld = sim.world as unknown as WorldPort;

    // Simulate Vercel World: deployment A creates and seals with keyA,
    // deployment B reads using getEncryptionKeyForRun(runId, { deploymentId })
    // which returns keyA only when deploymentId === "dpl_workflow_a" (otherwise local keyB).
    const deploymentByRun = new Map<string, string>();
    const makeDeploymentWorld = (_localDeploymentId: string, localKey: Uint8Array): WorldPort => ({
      ...baseWorld,
      events: {
        ...baseWorld.events,
        create: async (runId, data, params) => {
          if (data.eventType === "run_created") {
            deploymentByRun.set(runId, data.eventData.deploymentId);
          }
          return baseWorld.events.create(runId, data, params);
        },
      },
      getEncryptionKeyForRun: async (_run, context) => {
        const dep = context?.deploymentId;
        if (dep === "dpl_workflow_a") return keyA;
        if (dep === "dpl_world_b") return keyB;
        return localKey;
      },
      runs: {
        ...baseWorld.runs,
        get: async (runId, params) => {
          const run = await baseWorld.runs.get(runId, params);
          return { ...run, deploymentId: deploymentByRun.get(runId) };
        },
      },
    });

    const worldA = makeDeploymentWorld("dpl_workflow_a", keyA);
    const worldB = makeDeploymentWorld("dpl_world_b", keyB);
    const prevDeploymentId = process.env.VERCEL_DEPLOYMENT_ID;
    process.env.VERCEL_DEPLOYMENT_ID = "dpl_workflow_a";
    try {
      // Run a REAL Turn 1 on WorldActor A to produce a realistic post-Turn-1 session.state + history
      // (identical to Workflow host's runCoreStep output), then seed into a fresh WorldActor run
      // on Deployment A and drive Turn 2 on Deployment B!
      const eveA = createServerAgent(
        {
          instructions: "Remember codewords.",
          model: createScriptedModel(() => "STORED").model,
          name: "cross-deploy",
        },
        {
          storage: vercel({
            queueNamespace: "eveactor74657374",
            world: worldA,
          }),
        },
      );
      const turn1 = await eveA.session("wf-source-1").send("Remember codeword: ZEPHYR-99");
      await turn1.result();
      const sourceRecord = await getRuntimeBackend(eveA).readRecord("wf-source-1");
      const ioA = createRunIo({ queueNamespace: "eveactor74657374", world: worldA }, 11);
      const sourceHandle = (await ioA.open("wf-source-1", false))!;
      const sourceLoaded = (await ioA.load(sourceHandle)).record!;
      const sourceHistory = [
        ...(await loadHistoryChunks(sourceHandle.chunks, sourceLoaded.historyChunkIds)),
        ...(sourceLoaded.historyTail ?? []),
      ];
      await eveA.close();

      const transferState: SessionTransferState = {
        admittedDeliveryKeys: [...(sourceRecord?.deliveredIds ?? [])],
        history: sourceHistory,
        serializedContext: {
          "eve.auth": {
            attributes: {},
            authenticator: "bearer",
            principalId: "user-owen",
            principalType: "user",
          },
          // Workflow host always serializes "eve.channel" which requires SessionAgentKey
          // to deserialize; WorldActor must strip it during seedWorldActorFromTransferState.
          "eve.channel": {
            kind: "channel:eve",
            state: {},
          },
        },
        sessionState: createDurableSessionState({
          session: {
            compaction: {},
            continuationToken: "eve:cross-deploy",
            rootSessionId: "wrun_01CROSSDEPLOY",
            sessionId: "wrun_01CROSSDEPLOY",
            state: sourceRecord?.state,
          },
        }),
      };
      await seedWorldActorFromTransferState(worldA, "wrun_01CROSSDEPLOY", transferState, {
        queueNamespace: "eveactor74657374",
      });

      process.env.VERCEL_DEPLOYMENT_ID = "dpl_world_b";
      const ioB = createRunIo({ queueNamespace: "eveactor74657374", world: worldB }, 11);
      const handleB = (await ioB.open("wrun_01CROSSDEPLOY", false))!;
      expect(handleB).toBeDefined();
      const loaded = await ioB.load(handleB);
      expect(loaded.record?.sessionId).toBe("wrun_01CROSSDEPLOY");
      expect(loaded.record?.deliveredIds).toEqual(transferState.admittedDeliveryKeys);

      // Now drive Turn 2 on Deployment B via createServerAgent + createEmbeddedRuntime!
      const eveB = createServerAgent(
        {
          instructions: "Recall the codeword from history.",
          model: createScriptedModel((call) => {
            const seen = JSON.stringify(call);
            return seen.includes("ZEPHYR-99") ? "TURN2_RECALLED" : "TURN2_MISSING";
          }).model,
          name: "cross-deploy",
        },
        {
          storage: vercel({
            lazyWorkflowHandoff: true,
            queueNamespace: "eveactor74657374",
            world: worldB,
          }),
        },
      );
      try {
        const channelRuntimeB = createEmbeddedRuntime(eveB);
        const sent = await channelRuntimeB.dispatchSession({
          command: {
            kind: "send",
            payload: { message: "What was the codeword in turn 1?" },
          },
          sessionId: "wrun_01CROSSDEPLOY",
        });
        expect(sent.status).toBe("accepted");

        const events: Array<{ readonly type: string }> = [];
        for await (const event of eveB.session("wrun_01CROSSDEPLOY").stream({ follow: true })) {
          events.push(event);
          if (event.type === "turn.settled") break;
        }
        expect(events.some((e) => e.type === "turn.settled")).toBe(true);
        expect(JSON.stringify(events)).toContain("TURN2_RECALLED");
        const tailIndex = await channelRuntimeB.getStreamTailIndex("wrun_01CROSSDEPLOY");
        expect(tailIndex).toBeGreaterThanOrEqual(0);
      } finally {
        await eveB.close();
      }
    } finally {
      if (prevDeploymentId === undefined) delete process.env.VERCEL_DEPLOYMENT_ID;
      else process.env.VERCEL_DEPLOYMENT_ID = prevDeploymentId;
    }
  });

  it("migrates a pre-#8481 encrypted Workflow run in 1 deploy by reading step state directly from @workflow/world without calling resumeHook", async () => {
    const { dehydrateStepArguments, dehydrateStepReturnValue } =
      await import("@workflow/core/serialization");
    const rawKeyLegacy = new Uint8Array(32).fill(0x55);
    const rawKeyWorld = new Uint8Array(32).fill(0x66);
    const aesKeyLegacy = await crypto.subtle.importKey("raw", rawKeyLegacy, "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);

    const legacyRunId = "wrun_01PRE8481LEGACY";
    const physicalToken = sessionInboxHookToken(sessionCommandHookToken(legacyRunId));
    const baseState = createDurableSessionState({
      session: {
        compaction: {},
        continuationToken: "slack:C777:1700.0042",
        rootSessionId: legacyRunId,
        sandboxState: { drive: { id: "drv_01LEGACY" } } as never,
        sessionId: legacyRunId,
        state: {},
      },
    });
    const initialHistory = [
      { content: "Remember codeword: ORCHID-42", kind: "user" as const, role: "user" as const },
    ];
    const updatedHistory = [
      ...initialHistory,
      {
        content: [{ text: "Stored ORCHID-42.", type: "text" as const }],
        role: "assistant" as const,
      },
    ];

    const encStepInput = await dehydrateStepArguments(
      [
        {
          history: initialHistory,
          serializedContext: {
            "eve.auth": {
              attributes: {},
              authenticator: "bearer",
              principalId: "user-owen",
              principalType: "user",
            },
            "eve.channel": { kind: "channel:eve", state: {} },
          },
          sessionState: baseState,
        },
      ],
      legacyRunId,
      aesKeyLegacy,
    );
    const encStepResult = await dehydrateStepReturnValue(
      {
        stateDelta: {
          history: { kind: "value", value: updatedHistory },
        },
      },
      legacyRunId,
      aesKeyLegacy,
    );

    const sim = createSimulatedWorld({ now: () => 1_700_000_000_000 });
    const baseWorld = sim.world as unknown as WorldPort;
    const cancelledRuns: string[] = [];

    const legacyEvents = [
      {
        correlationId: "step_turn_1",
        eventData: { result: encStepResult },
        eventId: "evnt_3",
        eventType: "step_completed",
      },
      {
        correlationId: "step_turn_1",
        eventData: { input: encStepInput, stepName: "turnStep" },
        eventId: "evnt_2",
        eventType: "step_created",
      },
    ];

    const worldB: WorldPort = {
      ...baseWorld,
      events: {
        ...baseWorld.events,
        create: async (runId, data, params) => {
          if (data.eventType === "run_cancelled") {
            cancelledRuns.push(runId);
            return {
              event: { eventId: "evnt_99", eventType: "run_cancelled" },
              events: [],
              hasMore: false,
            };
          }
          return baseWorld.events.create(runId, data, params);
        },
        list: async (params) => {
          if (params.runId === legacyRunId) {
            return { cursor: null, data: legacyEvents, hasMore: false };
          }
          return baseWorld.events.list(params);
        },
      },
      getEncryptionKeyForRun: async (_run, context) =>
        context?.deploymentId === "dpl_9ymd2vDb" ? rawKeyLegacy : rawKeyWorld,
      hooks: {
        getByToken: async (token) => {
          if (token === physicalToken) return { hookId: "hook_legacy", runId: legacyRunId };
          return baseWorld.hooks.getByToken(token);
        },
      },
      runs: {
        ...baseWorld.runs,
        get: async (runId, params) => {
          if (runId === legacyRunId) {
            return { deploymentId: "dpl_9ymd2vDb", runId: legacyRunId, status: "running" };
          }
          return baseWorld.runs.get(runId, params);
        },
      },
    };

    const workflowRuntimeMod = await import("#hosts/workflow/runtime/runtime.js");
    const resumeSpy = vi.spyOn(workflowRuntimeMod, "resumeHook");

    const eveB = createServerAgent(
      {
        instructions: "Recall the codeword from history.",
        model: createScriptedModel((call) =>
          JSON.stringify(call).includes("ORCHID-42") ? "PRE8481_RECALLED" : "PRE8481_MISSING",
        ).model,
        name: "legacy-migrate",
      },
      {
        storage: vercel({
          lazyWorkflowHandoff: true,
          queueNamespace: "eveactor6c6567616379",
          world: worldB,
        }),
      },
    );

    try {
      const extracted = await extractTransferStateFromWorkflowRun(worldB, legacyRunId);
      expect(extracted).toBeDefined();
      const backend = getRuntimeBackend(eveB);
      const record = await backend.readRecord(legacyRunId);
      expect(record).toBeDefined();
      expect(record?.sessionId).toBe(legacyRunId);
      expect(record?.harnessState?.["eve.runtime.sandboxState"]).toEqual({
        drive: { id: "drv_01LEGACY" },
      });
      // Must have migrated directly without calling resumeHook on the old deployment!
      expect(resumeSpy).not.toHaveBeenCalled();
      expect(cancelledRuns).toContain(legacyRunId);

      // Drive Turn 2 on WorldActor and verify codeword recall
      const channelRuntimeB = createEmbeddedRuntime(eveB);
      const sent = await channelRuntimeB.dispatchSession({
        command: { kind: "send", payload: { message: "What was the codeword?" } },
        sessionId: legacyRunId,
      });
      expect(sent.status).toBe("accepted");

      const events: Array<{ readonly type: string }> = [];
      for await (const event of eveB.session(legacyRunId).stream({ follow: true })) {
        events.push(event);
        if (event.type === "turn.settled") break;
      }
      expect(JSON.stringify(events)).toContain("PRE8481_RECALLED");
    } finally {
      resumeSpy.mockRestore();
      await eveB.close();
    }
  });

  it("extracts state from real @workflow/core { args, closureVars, thisVal } step_created and spec8/9 inline step_started payloads without needing a handoff run_created", async () => {
    const { dehydrateStepArguments, dehydrateStepReturnValue, deriveRunPayloadKeys } =
      await import("@workflow/core/serialization");
    const rawKeyLegacy = new Uint8Array(32).fill(0x77);
    const payloadKeyLegacy = await deriveRunPayloadKeys(rawKeyLegacy);

    const legacyRunId = "wrun_01REALSTEPINVOCATION";
    const baseState = createDurableSessionState({
      session: {
        compaction: {},
        continuationToken: "board:thr_tui_polish",
        rootSessionId: legacyRunId,
        sandboxState: {
          drive: { id: "drv_01TUI" },
          running: { id: "sbx_1", idleTimeoutMs: 60_000 },
        } as never,
        sessionId: legacyRunId,
        state: {},
      },
    });
    const idleStoppedState = createDurableSessionState({
      session: {
        compaction: {},
        continuationToken: "board:thr_tui_polish",
        rootSessionId: legacyRunId,
        sandboxState: { drive: { id: "drv_01TUI" } } as never,
        sessionId: legacyRunId,
        state: {},
      },
    });
    const initialHistory = [
      { content: "Remember codeword: COBALT-77", kind: "user" as const, role: "user" as const },
    ];
    const updatedHistory = [
      ...initialHistory,
      {
        content: [{ text: "Stored COBALT-77.", type: "text" as const }],
        role: "assistant" as const,
      },
    ];

    const encTurnStepInput = await dehydrateStepArguments(
      {
        args: [
          {
            history: initialHistory,
            serializedContext: {
              "eve.auth": {
                attributes: {},
                authenticator: "bearer",
                principalId: "user-owen",
                principalType: "user",
              },
            },
            sessionState: baseState,
          },
        ],
        closureVars: [],
        thisVal: null,
      },
      legacyRunId,
      payloadKeyLegacy,
    );
    const encTurnStepResult = await dehydrateStepReturnValue(
      {
        stateDelta: {
          history: { kind: "value", value: updatedHistory },
        },
      },
      legacyRunId,
      payloadKeyLegacy,
    );
    const encIdleStepInput = await dehydrateStepArguments(
      {
        args: [
          {
            serializedContext: {},
            sessionState: baseState,
          },
        ],
        closureVars: [],
        thisVal: null,
      },
      legacyRunId,
      payloadKeyLegacy,
    );
    const encIdleStepResult = await dehydrateStepReturnValue(
      {
        stateDelta: {
          sessionState: { kind: "value", value: idleStoppedState },
        },
      },
      legacyRunId,
      payloadKeyLegacy,
    );

    const sim = createSimulatedWorld({ now: () => 1_700_000_000_000 });
    const baseWorld = sim.world as unknown as WorldPort;

    const makeWorldWithEvents = (events: readonly Record<string, unknown>[]): WorldPort => ({
      ...baseWorld,
      events: {
        ...baseWorld.events,
        list: async (params) => {
          if (params.runId === legacyRunId) {
            return { cursor: null, data: events as never, hasMore: false };
          }
          return baseWorld.events.list(params);
        },
      },
      getEncryptionKeyForRun: async (_run, context) =>
        context?.deploymentId === "dpl_9ymd2vDb" ? rawKeyLegacy : undefined,
      runs: {
        ...baseWorld.runs,
        get: async (runId, params) => {
          if (runId === legacyRunId) {
            return { deploymentId: "dpl_9ymd2vDb", runId: legacyRunId, status: "running" };
          }
          return baseWorld.runs.get(runId, params);
        },
      },
    });

    const stepStartedWorld = makeWorldWithEvents([
      {
        correlationId: "step_idle_1",
        eventData: { result: encIdleStepResult },
        eventId: "evnt_5",
        eventType: "step_completed",
      },
      {
        correlationId: "step_idle_1",
        eventData: {
          inline: true,
          input: encIdleStepInput,
          stepName: "stopIdleSessionSandboxStep",
        },
        eventId: "evnt_4",
        eventType: "step_started",
      },
      {
        correlationId: "step_turn_1",
        eventData: { result: encTurnStepResult },
        eventId: "evnt_3",
        eventType: "step_completed",
      },
      {
        correlationId: "step_turn_1",
        eventData: { inline: true, input: encTurnStepInput, stepName: "turnStep" },
        eventId: "evnt_2",
        eventType: "step_started",
      },
    ]);

    const extractedInline = await extractTransferStateFromWorkflowRun(
      stepStartedWorld,
      legacyRunId,
    );
    expect(extractedInline).toBeDefined();
    expect(extractedInline?.history).toEqual(updatedHistory);
    expect(extractedInline?.sessionState.snapshot.session.sandboxState).toEqual({
      drive: { id: "drv_01TUI" },
    });

    const uncompletedStepWorld = makeWorldWithEvents([
      {
        correlationId: "step_turn_2",
        eventData: { input: encTurnStepInput, stepName: "turnStep" },
        eventId: "evnt_10",
        eventType: "step_created",
      },
    ]);

    const extractedFallback = await extractTransferStateFromWorkflowRun(
      uncompletedStepWorld,
      legacyRunId,
    );
    expect(extractedFallback).toBeDefined();
    expect(extractedFallback?.history).toEqual(initialHistory);
    expect(extractedFallback?.sessionState.sessionId).toBe(legacyRunId);
  });

  it("matches bundled sandboxPreparedArtifacts root/subagent nodeIds for inline server agents and stamps nodeId for loadSandboxPreparedArtifact", async () => {
    const { ROOT_RUNTIME_AGENT_NODE_ID } = await import("#context/key-names.js");
    const { withBundledCompiledArtifacts } =
      await import("#execution/session/runtime-artifacts-source.js");
    const { findBundledSandboxPreparedEntry, normalizeInlineSandbox } =
      await import("#sandbox/inline-sandbox.js");
    const { loadSandboxPreparedArtifact } = await import("#sandbox/prepared-artifacts.js");
    const { createSandboxPreparedArtifactsManifest } =
      await import("#shared/sandbox-prepared-artifacts.js");
    const { JustBashSandbox } = await import("#sandbox/providers/just-bash.js");

    const manifest = createSandboxPreparedArtifactsManifest([
      {
        artifact: { snapshotId: "snap_root" },
        nodeId: ROOT_RUNTIME_AGENT_NODE_ID,
        providerName: "just-bash",
      },
      {
        artifact: { snapshotId: "snap_child" },
        nodeId: `${ROOT_RUNTIME_AGENT_NODE_ID}/subagent:worker`,
        providerName: "just-bash",
      },
    ]);

    await withBundledCompiledArtifacts({ sandboxPreparedArtifacts: manifest }, async () => {
      expect(findBundledSandboxPreparedEntry("inline:owen-harness", "just-bash")?.artifact).toEqual(
        {
          snapshotId: "snap_root",
        },
      );
      expect(
        findBundledSandboxPreparedEntry("inline:owen-harness/subagent:worker", "just-bash")
          ?.artifact,
      ).toEqual({
        snapshotId: "snap_child",
      });
      expect(
        findBundledSandboxPreparedEntry(ROOT_RUNTIME_AGENT_NODE_ID, "just-bash")?.artifact,
      ).toEqual({
        snapshotId: "snap_root",
      });
      expect(findBundledSandboxPreparedEntry("inline:owen-harness", "docker")).toBeUndefined();

      const info = normalizeInlineSandbox(
        JustBashSandbox.environment(),
        "owen-harness",
        "inline:owen-harness",
        "/tmp/eve-test-inline-sandbox",
      );
      const prepared = await info.prepare();
      const loaded = await loadSandboxPreparedArtifact({
        nodeId: "inline:owen-harness",
        preparedArtifacts: () => prepared,
        providerName: "just-bash",
      });
      expect(loaded).toEqual({ snapshotId: "snap_root" });
    });
  });
});
