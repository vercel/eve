import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HookConflictError, HookNotFoundError, WorkflowStartError } from "@workflow/errors";
import type { World } from "@workflow/world";

import type { SessionCommand } from "#channel/types.js";
import { SESSION_CHECKPOINT_VERSION } from "#execution/session/checkpoint.js";
import { SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import {
  isOfferTakeoverEligible,
  tryOfferedTakeover,
  type OfferEligibleCommand,
} from "#hosts/workflow/session-inbox/offer-takeover.js";
import { handoffLeaseToken, type HandoffOffer } from "#hosts/workflow/session/handoff-offer.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { createTestSessionState } from "#testing/session-state.js";

const mocks = vi.hoisted(() => ({
  deserializeContext: vi.fn(),
  getHookByToken: vi.fn(),
  readLatestHandoffOffer: vi.fn(),
  resumeHook: vi.fn(),
  start: vi.fn(),
}));

vi.mock("#execution/session/serialize-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/session/serialize-context.js")>()),
  deserializeContext: (...args: unknown[]) => mocks.deserializeContext(...args),
}));

vi.mock("#hosts/workflow/session/handoff-offer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#hosts/workflow/session/handoff-offer.js")>()),
  readLatestHandoffOffer: (...args: unknown[]) => mocks.readLatestHandoffOffer(...args),
}));

vi.mock("#hosts/workflow/runtime/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#hosts/workflow/runtime/runtime.js")>()),
  getHookByToken: (...args: unknown[]) => mocks.getHookByToken(...args),
  resumeHook: (...args: unknown[]) => mocks.resumeHook(...args),
  start: (...args: unknown[]) => mocks.start(...args),
}));

const FULL_CAPABILITIES = {
  atomicStartHook: { active: true },
  deploymentAffinity: true,
  hookForceClaim: true,
  hookRetention: { active: true },
  resolvedHookResume: true,
};

const STABLE_TOKEN = sessionCommandHookToken("wrun_session");
const ALIAS_TOKEN = "channel:thread-1";

type TestEvent = Awaited<ReturnType<World["events"]["list"]>>["data"][number];

const FRESH_OFFER_EVENTS: readonly TestEvent[] = [
  {
    correlationId: "step_offer",
    createdAt: new Date("2026-10-26T00:00:00Z"),
    eventId: "ev_3",
    eventType: "step_completed",
    runId: "wrun_old",
  } as TestEvent,
  {
    correlationId: "step_offer",
    createdAt: new Date("2026-10-26T00:00:00Z"),
    eventId: "ev_2",
    eventType: "step_started",
    runId: "wrun_old",
  } as TestEvent,
  {
    correlationId: "step_offer",
    createdAt: new Date("2026-10-26T00:00:00Z"),
    eventData: { stepName: "step//eve//publishHandoffOfferStep" },
    eventId: "ev_1",
    eventType: "step_created",
    runId: "wrun_old",
  } as TestEvent,
];

function createHolder(deploymentId = "dpl_old", logicalToken = STABLE_TOKEN) {
  return {
    createdAt: new Date("2026-10-26T00:00:00Z"),
    environment: "production",
    hookId: "hook_old",
    metadata: Promise.resolve({ sessionId: "wrun_session" }),
    ownerId: "team_test",
    projectId: "prj_test",
    resumeContext: { deploymentId, workflowName: "workflow//eve//workflowEntry" },
    runId: "wrun_old",
    token: sessionInboxHookToken(logicalToken),
  };
}

function createOffer(overrides: Partial<HandoffOffer> = {}): HandoffOffer {
  return {
    activationToken: "wrun_old:handoff:0",
    attemptKey: "wrun_old:0",
    checkpoint: {
      admittedDeliveryKeys: ["prev-key"],
      history: [{ content: "Turn 1", kind: "user", role: "user" }],
      serializedContext: { "eve.stateLayout": 1 },
      sessionState: createTestSessionState({ sessionId: "wrun_session" }),
      sessionTimeoutMs: 60_000,
      version: SESSION_CHECKPOINT_VERSION,
    },
    hookTokens: [STABLE_TOKEN],
    sessionId: "wrun_session",
    sessionWritable: new WritableStream<Uint8Array>(),
    sourceRunId: "wrun_old",
    version: 1,
    ...overrides,
  };
}

function createWorld(options?: {
  readonly events?: readonly TestEvent[];
  readonly run?: Record<string, unknown>;
}): World {
  const runsGet = vi.fn(async () => ({
    attributes: { "$eve.handoff_offer": "1" },
    createdAt: new Date("2026-10-26T00:00:00Z"),
    deploymentId: "dpl_old",
    input: undefined,
    output: undefined,
    runId: "wrun_old",
    status: "running" as const,
    updatedAt: new Date("2026-10-26T00:00:00Z"),
    workflowName: "workflow//eve//workflowEntry",
    ...options?.run,
  })) as World["runs"]["get"];
  const eventsList: World["events"]["list"] = vi.fn(async () => ({
    cursor: null,
    data: [...(options?.events ?? FRESH_OFFER_EVENTS)],
    hasMore: false,
  }));
  const partial: Partial<World> = {
    capabilities: FULL_CAPABILITIES,
    createRunId: () => "01PINNEDRUNID0000000000000",
    events: { list: eventsList } as World["events"],
    runs: { get: runsGet } as World["runs"],
  };
  return partial as World;
}

function sendCommand(overrides: Partial<OfferEligibleCommand> = {}): OfferEligibleCommand {
  return {
    delivery: {
      acceptedDeploymentId: "dpl_new",
      channelKind: "http",
      channelName: "http",
      deliveryId: "del-2",
    },
    idempotencyKey: "msg-2",
    kind: "send",
    payload: { message: "Follow up on D_new" },
    ...overrides,
  };
}

beforeEach(() => {
  mocks.deserializeContext.mockResolvedValue({
    get: (key: unknown) =>
      key === SessionAgentKey ? { sandbox: async () => undefined } : undefined,
  });
  mocks.getHookByToken.mockResolvedValue({ runId: "wrun_old" });
  mocks.readLatestHandoffOffer.mockResolvedValue(createOffer());
  mocks.resumeHook.mockResolvedValue(createHolder());
  mocks.start.mockResolvedValue({ runId: "wrun_01PINNEDRUNID0000000000000" });
});

afterEach(() => {
  vi.resetAllMocks();
});

describe("isOfferTakeoverEligible", () => {
  it("accepts lone cross-deployment send commands whose acceptedDeploymentId matches currentDeploymentId", () => {
    const world = createWorld();
    const holder = createHolder("dpl_old");
    expect(isOfferTakeoverEligible(world, holder, sendCommand(), "dpl_new")).toBe(true);
  });

  it.each([
    ["same deployment", createWorld(), createHolder("dpl_new"), sendCommand()],
    [
      "missing acceptedDeploymentId",
      createWorld(),
      createHolder("dpl_old"),
      sendCommand({ delivery: undefined }),
    ],
    [
      "mismatched acceptedDeploymentId",
      createWorld(),
      createHolder("dpl_old"),
      sendCommand({
        delivery: {
          acceptedDeploymentId: "dpl_other",
          channelKind: "http",
          channelName: "http",
          deliveryId: "del-2",
        },
      }),
    ],
    [
      "HITL answer payload",
      createWorld(),
      createHolder("dpl_old"),
      sendCommand({ payload: { answers: [{ interactionId: "i1", optionId: "yes" }] } }),
    ],
    [
      "caller attached",
      createWorld(),
      createHolder("dpl_old"),
      sendCommand({ caller: { kind: "subagent", sessionId: "parent", turnId: "t1" } as never }),
    ],
    ["direct reply", createWorld(), createHolder("dpl_old"), sendCommand({ reply: true })],
    [
      "control command",
      createWorld(),
      createHolder("dpl_old"),
      { deliveryId: "d1", kind: "clear" } satisfies SessionCommand,
    ],
    [
      "missing atomicStartHook capability",
      { capabilities: { ...FULL_CAPABILITIES, atomicStartHook: { active: false } } },
      createHolder("dpl_old"),
      sendCommand(),
    ],
    [
      "missing hookForceClaim capability",
      { capabilities: { ...FULL_CAPABILITIES, hookForceClaim: false } },
      createHolder("dpl_old"),
      sendCommand(),
    ],
  ])("rejects %s", (_label, world, holder, payload) => {
    expect(isOfferTakeoverEligible(world, holder, payload, "dpl_new")).toBe(false);
  });
});

describe("tryOfferedTakeover", () => {
  it("validates in-process, starts same-deployment with lease hook, and sends tagged supervision copy", async () => {
    const holder = createHolder("dpl_old");
    const command = sendCommand();
    const offer = createOffer();
    mocks.readLatestHandoffOffer.mockResolvedValue(offer);

    const result = await tryOfferedTakeover({
      command,
      currentDeploymentId: "dpl_new",
      holder,
      knownSessionId: "wrun_session",
      world: createWorld(),
    });

    expect(result).toEqual({
      kind: "offered",
      ownerRunId: "wrun_01PINNEDRUNID0000000000000",
      sessionId: "wrun_session",
    });
    expect(mocks.start).toHaveBeenCalledWith(
      expect.objectContaining({ workflowId: expect.stringContaining("workflowEntry") }),
      [
        expect.objectContaining({
          activationToken: "wrun_old:handoff:0",
          attemptKey: "wrun_old:0",
          checkpoint: expect.objectContaining({
            admittedDeliveryKeys: ["prev-key", "msg-2"],
          }),
          handoffVersion: 3,
          kind: "handoff",
          leaseClaimedAtStart: true,
          offersSupported: true,
          ownerDeploymentId: "dpl_new",
          prevalidated: true,
          sessionId: "wrun_session",
          sourceRunId: "wrun_old",
        }),
      ],
      expect.objectContaining({
        allowReservedAttributes: true,
        attributes: {
          "$eve.direct_reply": "1",
          "$eve.handoff_offer": "1",
          "$eve.prewarm": "1",
          "$eve.session": "wrun_session",
          "$eve.version": resolveInstalledPackageInfo().version,
        },
        deploymentId: "dpl_new",
        hook: {
          minRetention: "7d",
          token: handoffLeaseToken("wrun_old:0"),
        },
      }),
    );
    expect(mocks.resumeHook).toHaveBeenCalledExactlyOnceWith(holder, {
      ...command,
      offeredTakeover: {
        attemptKey: "wrun_old:0",
        runId: "wrun_01PINNEDRUNID0000000000000",
        targetDeploymentId: "dpl_new",
      },
    });
    expect(mocks.getHookByToken).not.toHaveBeenCalled();
  });

  it("sends the supervision notice to the stable session token when triggered via a continuation alias", async () => {
    const aliasHolder = createHolder("dpl_old", ALIAS_TOKEN);
    const command = sendCommand();
    mocks.readLatestHandoffOffer.mockResolvedValue(
      createOffer({ hookTokens: [STABLE_TOKEN, ALIAS_TOKEN] }),
    );
    mocks.getHookByToken.mockResolvedValue({ runId: "wrun_old" });

    const result = await tryOfferedTakeover({
      command,
      currentDeploymentId: "dpl_new",
      holder: aliasHolder,
      world: createWorld(),
    });

    expect(result).toEqual({
      kind: "offered",
      ownerRunId: "wrun_01PINNEDRUNID0000000000000",
      sessionId: "wrun_session",
    });
    expect(mocks.resumeHook).toHaveBeenCalledExactlyOnceWith(sessionInboxHookToken(STABLE_TOKEN), {
      ...command,
      offeredTakeover: {
        attemptKey: "wrun_old:0",
        runId: "wrun_01PINNEDRUNID0000000000000",
        targetDeploymentId: "dpl_new",
      },
    });
  });

  it("allows concurrent startSessionTimeoutStep alongside publishHandoffOfferStep with older hook_received before turnStep", async () => {
    const concurrentEvents: readonly TestEvent[] = [
      {
        correlationId: "step_offer",
        createdAt: new Date("2026-10-26T00:00:00Z"),
        eventId: "ev_6",
        eventType: "step_completed",
        runId: "wrun_old",
      } as TestEvent,
      {
        correlationId: "step_timeout",
        createdAt: new Date("2026-10-26T00:00:00Z"),
        eventId: "ev_5",
        eventType: "step_completed",
        runId: "wrun_old",
      } as TestEvent,
      {
        correlationId: "step_offer",
        createdAt: new Date("2026-10-26T00:00:00Z"),
        eventData: { stepName: "step//eve//publishHandoffOfferStep" },
        eventId: "ev_4",
        eventType: "step_started",
        runId: "wrun_old",
      } as TestEvent,
      {
        correlationId: "step_timeout",
        createdAt: new Date("2026-10-26T00:00:00Z"),
        eventData: { stepName: "step//eve//startSessionTimeoutStep" },
        eventId: "ev_3",
        eventType: "step_started",
        runId: "wrun_old",
      } as TestEvent,
      {
        correlationId: "step_turn",
        createdAt: new Date("2026-10-26T00:00:00Z"),
        eventId: "ev_2",
        eventType: "step_completed",
        runId: "wrun_old",
      } as TestEvent,
      {
        correlationId: "hook_old",
        createdAt: new Date("2026-10-26T00:00:00Z"),
        eventId: "ev_1",
        eventType: "hook_received",
        runId: "wrun_old",
      } as TestEvent,
    ];

    await expect(
      tryOfferedTakeover({
        command: sendCommand(),
        currentDeploymentId: "dpl_new",
        holder: createHolder("dpl_old"),
        world: createWorld({ events: concurrentEvents }),
      }),
    ).resolves.toEqual({
      kind: "offered",
      ownerRunId: "wrun_01PINNEDRUNID0000000000000",
      sessionId: "wrun_session",
    });
  });

  it("retries transient supervision failures and throws if all supervision attempts fail", async () => {
    const holder = createHolder("dpl_old");
    mocks.resumeHook
      .mockRejectedValueOnce(new Error("transient 503"))
      .mockResolvedValueOnce(holder);

    await expect(
      tryOfferedTakeover({
        command: sendCommand(),
        currentDeploymentId: "dpl_new",
        holder,
        world: createWorld(),
      }),
    ).resolves.toEqual({
      kind: "offered",
      ownerRunId: "wrun_01PINNEDRUNID0000000000000",
      sessionId: "wrun_session",
    });
    expect(mocks.resumeHook).toHaveBeenCalledTimes(2);

    mocks.resumeHook.mockReset();
    const persistent = new Error("supervision store unavailable");
    mocks.resumeHook.mockRejectedValue(persistent);

    await expect(
      tryOfferedTakeover({
        command: sendCommand(),
        currentDeploymentId: "dpl_new",
        holder,
        world: createWorld(),
      }),
    ).rejects.toBe(persistent);
    expect(mocks.resumeHook).toHaveBeenCalledTimes(3);
  });

  it("returns conflict when atomic lease start throws HookConflictError", async () => {
    mocks.start.mockRejectedValueOnce(new HookConflictError(handoffLeaseToken("wrun_old:0")));

    await expect(
      tryOfferedTakeover({
        command: sendCommand(),
        currentDeploymentId: "dpl_new",
        holder: createHolder("dpl_old"),
        world: createWorld(),
      }),
    ).resolves.toEqual({ kind: "conflict" });
    expect(mocks.resumeHook).not.toHaveBeenCalled();
  });

  it("sends tagged supervision copy with WorkflowStartError.runId on uncertain admission", async () => {
    const holder = createHolder("dpl_old");
    const command = sendCommand();
    mocks.start.mockRejectedValueOnce(
      new WorkflowStartError("wrun_01PINNEDRUNID0000000000000", "admission"),
    );

    const result = await tryOfferedTakeover({
      command,
      currentDeploymentId: "dpl_new",
      holder,
      world: createWorld(),
    });

    expect(result).toEqual({
      kind: "offered",
      ownerRunId: "wrun_old",
      sessionId: "wrun_session",
    });
    expect(mocks.resumeHook).toHaveBeenCalledExactlyOnceWith(holder, {
      ...command,
      offeredTakeover: {
        attemptKey: "wrun_old:0",
        runId: "wrun_01PINNEDRUNID0000000000000",
        targetDeploymentId: "dpl_new",
      },
    });
  });

  it("retries transient supervision errors on WorkflowStartError uncertain admission", async () => {
    const holder = createHolder("dpl_old");
    const command = sendCommand();
    mocks.start.mockRejectedValueOnce(
      new WorkflowStartError("wrun_01PINNEDRUNID0000000000000", "admission"),
    );
    mocks.resumeHook
      .mockRejectedValueOnce(new Error("transient 503"))
      .mockResolvedValueOnce(holder);

    await expect(
      tryOfferedTakeover({
        command,
        currentDeploymentId: "dpl_new",
        holder,
        world: createWorld(),
      }),
    ).resolves.toEqual({
      kind: "offered",
      ownerRunId: "wrun_old",
      sessionId: "wrun_session",
    });
    expect(mocks.resumeHook).toHaveBeenCalledTimes(2);
  });

  it("re-resolves token on HookNotFoundError during WorkflowStartError supervision", async () => {
    const holder = createHolder("dpl_old");
    const command = sendCommand();
    mocks.start.mockRejectedValueOnce(
      new WorkflowStartError("wrun_01PINNEDRUNID0000000000000", "admission"),
    );
    mocks.resumeHook
      .mockRejectedValueOnce(new HookNotFoundError(holder.token))
      .mockResolvedValueOnce({ ...holder, runId: "wrun_01PINNEDRUNID0000000000000" });

    const result = await tryOfferedTakeover({
      command,
      currentDeploymentId: "dpl_new",
      holder,
      world: createWorld(),
    });

    expect(result).toEqual({
      kind: "offered",
      ownerRunId: "wrun_01PINNEDRUNID0000000000000",
      sessionId: "wrun_session",
    });
    expect(mocks.resumeHook).toHaveBeenNthCalledWith(2, holder.token, {
      ...command,
      offeredTakeover: {
        attemptKey: "wrun_old:0",
        runId: "wrun_01PINNEDRUNID0000000000000",
        targetDeploymentId: "dpl_new",
      },
    });
  });

  it.each([
    ["old owner lacks $eve.handoff_offer", { run: { attributes: {} } }],
    [
      "earlier durable hook_received newer than publishHandoffOfferStep",
      {
        events: [
          {
            correlationId: "hook_old",
            createdAt: new Date("2026-10-26T00:00:00Z"),
            eventId: "ev_4",
            eventType: "hook_received",
            runId: "wrun_old",
          } as TestEvent,
          ...FRESH_OFFER_EVENTS,
        ],
      },
    ],
    [
      "hook_received committed between previous step_completed and publishHandoffOfferStep step_started",
      {
        events: [
          ...FRESH_OFFER_EVENTS,
          {
            correlationId: "hook_old",
            createdAt: new Date("2026-10-26T00:00:00Z"),
            eventId: "ev_0b",
            eventType: "hook_received",
            runId: "wrun_old",
          } as TestEvent,
          {
            correlationId: "step_turn",
            createdAt: new Date("2026-10-26T00:00:00Z"),
            eventId: "ev_0a",
            eventType: "step_completed",
            runId: "wrun_old",
          } as TestEvent,
        ],
      },
    ],
    [
      "no completed publishHandoffOfferStep in recent events",
      {
        events: [
          {
            correlationId: "step_offer",
            createdAt: new Date("2026-10-26T00:00:00Z"),
            eventData: { stepName: "step//eve//publishHandoffOfferStep" },
            eventId: "ev_1",
            eventType: "step_created",
            runId: "wrun_old",
          } as TestEvent,
        ],
      },
    ],
  ])("cancels offer stream read immediately and falls back when %s", async (_label, worldOpts) => {
    let signalCancelled = false;
    mocks.readLatestHandoffOffer.mockImplementation(
      (_world: unknown, input: { signal?: { onCancel(fn: () => void): () => void } }) => {
        input.signal?.onCancel(() => {
          signalCancelled = true;
        });
        return new Promise(() => {});
      },
    );

    const result = await tryOfferedTakeover({
      command: sendCommand(),
      currentDeploymentId: "dpl_new",
      holder: createHolder("dpl_old"),
      world: createWorld(worldOpts),
    });

    expect(result).toBeUndefined();
    expect(signalCancelled).toBe(true);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it.each([
    [
      "duplicate idempotencyKey",
      () => {
        mocks.readLatestHandoffOffer.mockResolvedValue(createOffer());
        return { command: sendCommand({ idempotencyKey: "prev-key" }) };
      },
    ],
    ["mismatched knownSessionId", () => ({ knownSessionId: "wrun_other" })],
    [
      "incompatible checkpoint version",
      () => {
        mocks.readLatestHandoffOffer.mockResolvedValue(
          createOffer({
            checkpoint: { ...createOffer().checkpoint, version: 999 as never },
          }),
        );
        return {};
      },
    ],
    [
      "non-idle durable session state",
      () => {
        mocks.readLatestHandoffOffer.mockResolvedValue(
          createOffer({
            checkpoint: {
              ...createOffer().checkpoint,
              sessionState: createTestSessionState(
                { sessionId: "wrun_session" },
                { sequence: 1, turnId: "turn_0" },
              ),
            },
          }),
        );
        return {};
      },
    ],
    [
      "proxy input requests open",
      () => {
        const base = createOffer();
        mocks.readLatestHandoffOffer.mockResolvedValue(
          createOffer({
            checkpoint: {
              ...base.checkpoint,
              sessionState: { ...base.checkpoint.sessionState, hasProxyInputRequests: true },
            },
          }),
        );
        return {};
      },
    ],
    [
      "alias hook no longer held by source run",
      () => {
        mocks.readLatestHandoffOffer.mockResolvedValue(
          createOffer({ hookTokens: [STABLE_TOKEN, ALIAS_TOKEN] }),
        );
        mocks.getHookByToken.mockResolvedValue({ runId: "wrun_other" });
        return {};
      },
    ],
  ])("falls back without calling start on %s", async (_label, setup) => {
    const extra = setup();
    const result = await tryOfferedTakeover({
      command: sendCommand(),
      currentDeploymentId: "dpl_new",
      holder: createHolder("dpl_old"),
      world: createWorld(),
      ...extra,
    });

    expect(result).toBeUndefined();
    expect(mocks.start).not.toHaveBeenCalled();
  });
});
