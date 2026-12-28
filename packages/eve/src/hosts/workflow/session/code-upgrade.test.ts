import { beforeEach, describe, expect, it, vi } from "vitest";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { DURABLE_SESSION_VERSION } from "#execution/durable-session-read.js";
import { createDurableSessionState } from "#execution/durable-session-store.js";
import {
  createSessionInbox,
  type InboxHook,
  type SessionInboxPayload,
  type SessionInboxTransport,
} from "#execution/session-inbox/inbox.js";
import type { SessionBoot, SessionHost } from "#execution/session/program.js";
import { runLegacyV30HandoffSuccessor } from "#hosts/workflow/session/code-upgrade.js";
import { readCodeUpgradeState } from "#kernel/upgrade.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";

const mocks = vi.hoisted(() => {
  const claimed: { readonly force?: boolean; readonly token: string }[] = [];
  const leases: string[] = [];
  const activations: { readonly activationToken: string; readonly verdict: unknown }[] = [];
  const anchors: { readonly anchorToken: string; readonly result: unknown }[] = [];
  const runPreparedCalls: {
    readonly boot: SessionBoot;
    readonly inbox: ReturnType<typeof createSessionInbox>;
    readonly host: SessionHost;
  }[] = [];
  return { activations, anchors, claimed, leases, runPreparedCalls };
});

vi.mock("@workflow/core", () => ({
  createHook: (opts: { readonly token: string }) => {
    mocks.leases.push(opts.token);
    return {
      dispose: async () => {},
      token: opts.token,
    };
  },
  getWorkflowMetadata: () => ({
    workflowRunId: "wrun_successor_131",
    workflowStartedAt: new Date("2026-12-28T00:00:00.000Z"),
  }),
  sleep: async () => {},
}));

vi.mock("#hosts/workflow/runtime/hook-ownership.js", () => ({
  claimHookOwnership: async () => {},
  isHookConflictError: () => false,
}));

vi.mock("#hosts/workflow/session-inbox/workflow-transport.js", () => ({
  workflowInboxTransport: (sessionId: string): SessionInboxTransport<InboxHook> => ({
    open(token, options) {
      mocks.claimed.push({ force: options.force, token });
      const payloads: SessionInboxPayload[] =
        token === sessionCommandHookToken(sessionId)
          ? [
              {
                attemptKey: "wrun_legacy:0",
                final: true,
                index: 0,
                kind: "handover",
                payloads: [{ deliveryId: "forwarded-1", kind: "cancel" }],
              } as unknown as SessionInboxPayload,
            ]
          : [];
      return {
        token,
        async *[Symbol.asyncIterator]() {
          for (const item of payloads) yield item;
          await new Promise<void>(() => {});
        },
      };
    },
    async confirm() {},
    async dispose() {},
    ownerRunId: () => "wrun_successor_131",
  }),
}));

vi.mock("#hosts/workflow/session/code-upgrade-steps.js", () => ({
  completeCodeUpgradeAnchorStep: async (input: {
    readonly anchorToken: string;
    readonly result?: unknown;
  }) => {
    mocks.anchors.push({ anchorToken: input.anchorToken, result: input.result });
  },
  confirmCodeUpgradeStep: async () => {},
  forwardCodeUpgradePayloadsStep: async () => {},
  reportLegacyActivationStep: async (input: {
    readonly activationToken: string;
    readonly verdict: unknown;
  }) => {
    mocks.activations.push(input);
  },
  startCodeUpgradeSuccessorStep: async () => ({ kind: "retained" as const }),
}));

vi.mock("#execution/session/program.js", () => ({
  runPreparedSession: async (
    boot: SessionBoot,
    inbox: ReturnType<typeof createSessionInbox>,
    host: SessionHost,
  ) => {
    mocks.runPreparedCalls.push({ boot, host, inbox });
    const result = { output: "final-131-output" };
    await boot.onComplete?.(result);
    return result;
  },
}));

const runtimeMocks = vi.hoisted(() => ({
  resumeHook: vi.fn(async () => ({ hookId: "h-prewarm", runId: "wrun_old" })),
  resumeSessionInbox: vi.fn(),
}));

vi.mock("#hosts/workflow/session-inbox/resume.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#hosts/workflow/session-inbox/resume.js")>();
  return {
    ...actual,
    resumeSessionInbox: runtimeMocks.resumeSessionInbox,
  };
});

vi.mock("#hosts/workflow/runtime/runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#hosts/workflow/runtime/runtime.js")>();
  return {
    ...actual,
    resumeHook: runtimeMocks.resumeHook,
  };
});

beforeEach(() => {
  mocks.activations.length = 0;
  mocks.anchors.length = 0;
  mocks.claimed.length = 0;
  mocks.leases.length = 0;
  mocks.runPreparedCalls.length = 0;
  runtimeMocks.resumeHook.mockClear();
  runtimeMocks.resumeSessionInbox.mockReset();
});

describe("Workflow <1.31 -> 1.31+ code upgrade bridge", () => {
  it("adopts a valid 1.30 handoff, claims aliases before stable token, unwraps handover payloads, and signals the 1.30 anchor", async () => {
    const sessionId = "wrun_legacy_130";
    const stableToken = sessionCommandHookToken(sessionId);
    const aliasToken = "slack:T1:C1:ts1";
    const recordedAnchors: string[] = [];

    const result = await runLegacyV30HandoffSuccessor(
      {
        activationToken: `${sessionId}:handoff:0`,
        attemptKey: `${sessionId}:0`,
        checkpoint: {
          admittedDeliveryKeys: ["k-1"],
          history: [],
          serializedContext: { "eve.bundle": { source: {} } },
          sessionState: createDurableSessionState({
            session: { compaction: {}, continuationToken: "", sessionId, state: {} },
          }),
          sessionTimeoutMs: 60_000,
          version: 21,
        },
        hookTokens: [stableToken, aliasToken],
        kind: "handoff",
        reason: "prewarm",
        sessionId,
        sessionWritable: new WritableStream<Uint8Array>(),
      },
      (_boot, _inbox, _onUpgraded, anchorToken) => {
        recordedAnchors.push(anchorToken);
        return {
          applyRunMessages: async () => ({ cancelled: false, stateDelta: {} }),
          refreshChannelStatus: async () => ({ active: false, stateDelta: {} }),
          runTurnStep: async () => {
            throw new Error("Unused");
          },
          until: async () => {},
        };
      },
    );

    expect(result).toEqual({ output: "final-131-output" });
    expect(mocks.leases).toContain(`eve:handoff:lease:${sessionId}:0`);
    expect(mocks.claimed).toEqual([
      { force: true, token: aliasToken },
      { force: true, token: stableToken },
    ]);
    expect(recordedAnchors).toEqual([`${sessionId}:anchor`]);
    expect(mocks.anchors).toEqual([
      { anchorToken: `${sessionId}:anchor`, result: { output: "final-131-output" } },
    ]);

    const call = mocks.runPreparedCalls[0]!;
    expect(call.boot.start).toEqual({ kind: "parked" });
    expect(
      readCodeUpgradeState(call.boot.sessionState.snapshot.session.state)?.lastUpgradedAt,
    ).toBeTypeOf("number");
    await new Promise((resolve) => setImmediate(resolve));
    expect(call.inbox.drain()).toEqual([{ deliveryId: "forwarded-1", kind: "cancel" }]);
    expect(mocks.activations).toEqual([]);
  });

  it("rejects an incompatible legacy checkpoint without claiming any hooks", async () => {
    const result = await runLegacyV30HandoffSuccessor(
      {
        activationToken: "wrun_ancient:handoff:0",
        checkpoint: {
          admittedDeliveryKeys: [],
          history: [],
          serializedContext: {},
          sessionState: { version: DURABLE_SESSION_VERSION + 99 },
          sessionTimeoutMs: false,
        },
        kind: "handoff",
        sessionId: "wrun_ancient",
        sessionWritable: new WritableStream<Uint8Array>(),
      },
      () => {
        throw new Error("Should not construct host for incompatible checkpoint");
      },
    );

    expect(result).toEqual({ output: "" });
    expect(mocks.claimed).toEqual([]);
    expect(mocks.runPreparedCalls).toEqual([]);
    expect(mocks.activations).toEqual([
      {
        activationToken: "wrun_ancient:handoff:0",
        verdict: { kind: "incompatible", payloads: [], reason: "checkpoint-version" },
      },
    ]);
  });

  it("dispatches send without acceptedDeploymentId and sends session-prewarm only to older <1.31 owners", async () => {
    const { createWorkflowRuntime } = await import("#hosts/workflow/runtime/workflow-runtime.js");
    const runtime = createWorkflowRuntime();

    runtimeMocks.resumeSessionInbox.mockResolvedValueOnce({
      ownerDeploymentId: "dpl_130",
      ownerRunId: "wrun_legacy_owner",
      readMetadata: async () => ({ sessionId: "wrun_legacy_owner" }),
      sessionId: Promise.resolve("wrun_legacy_owner"),
    });

    await runtime.dispatchSession({
      command: {
        delivery: createChannelDeliveryMetadata({
          channelKind: "channel:eve",
          channelName: "eve",
          observedRevision: "dpl_131",
        }),
        kind: "send",
        payload: { message: "hello legacy" },
      },
      sessionId: "wrun_legacy_owner",
    });

    const delivered = runtimeMocks.resumeSessionInbox.mock.calls[0]![1] as Record<string, unknown>;
    expect("acceptedDeploymentId" in delivered).toBe(false);
    expect(runtimeMocks.resumeHook).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.resumeHook).toHaveBeenCalledWith(
      sessionInboxHookToken(sessionCommandHookToken("wrun_legacy_owner")),
      {
        expectedOwnerRunId: "wrun_legacy_owner",
        kind: "session-prewarm",
        targetDeploymentId: "dpl_131",
      },
    );

    runtimeMocks.resumeHook.mockClear();
    runtimeMocks.resumeSessionInbox.mockResolvedValueOnce({
      ownerDeploymentId: "dpl_131_prev",
      ownerRunId: "wrun_native_131",
      readMetadata: async () => ({ codeUpgrade: "1", sessionId: "wrun_native_131" }),
      sessionId: Promise.resolve("wrun_native_131"),
    });

    await runtime.dispatchSession({
      command: {
        delivery: createChannelDeliveryMetadata({
          channelKind: "channel:eve",
          channelName: "eve",
          observedRevision: "dpl_131_next",
        }),
        kind: "send",
        payload: { message: "hello native" },
      },
      sessionId: "wrun_native_131",
    });

    expect(runtimeMocks.resumeHook).not.toHaveBeenCalled();
  });
});
