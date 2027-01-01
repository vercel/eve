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
import type { WorldPort } from "#hosts/world/world-port.js";
import { createSimulatedWorld } from "#testing/simulated-world.js";
import {
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#shared/session-inbox-address.js";

function buildTransferState(overrides: {
  readonly continuationToken?: string;
  readonly sessionId?: string;
} = {}): SessionTransferState {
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
    const exportSpy = vi
      .spyOn(handoffSteps, "exportSessionToWorldStep")
      .mockResolvedValueOnce({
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
});
