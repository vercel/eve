import { beforeEach, describe, expect, it, vi } from "vitest";

import { legacyHandoverPayloads } from "#backcompat/v30-handoff/index.js";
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
import {
  runLegacyV30HandoffSuccessor,
  runWorkflowUpgradeSuccessor,
} from "#hosts/workflow/session/code-upgrade.js";
import { readCodeUpgradeState } from "#kernel/upgrade.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";

const mocks = vi.hoisted(() => {
  const claimed: { readonly force?: boolean; readonly token: string }[] = [];
  const leases: string[] = [];
  const resumedHooks: { readonly payload: unknown; readonly token: string }[] = [];
  const runPreparedCalls: {
    readonly boot: SessionBoot;
    readonly inbox: ReturnType<typeof createSessionInbox>;
    readonly host: SessionHost;
  }[] = [];
  return { claimed, leases, resumedHooks, runPreparedCalls };
});

vi.mock("@workflow/core", () => ({
  createHook: (opts: { readonly token: string }) => {
    mocks.leases.push(opts.token);
    return { dispose: async () => {}, token: opts.token };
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
      const rawPayloads: unknown[] =
        token === sessionCommandHookToken(sessionId)
          ? [
              {
                attemptKey: "wrun_legacy:0",
                final: true,
                index: 0,
                kind: "handover",
                payloads: [{ deliveryId: "forwarded-1", kind: "cancel" }],
              },
            ]
          : [];
      return {
        token,
        async *[Symbol.asyncIterator]() {
          for (const item of rawPayloads) yield item as SessionInboxPayload;
          await new Promise<void>(() => {});
        },
      };
    },
    async confirm() {},
    async dispose() {},
    ownerRunId: () => "wrun_successor_131",
    unwrapPayload: legacyHandoverPayloads,
  }),
}));

vi.mock("#hosts/workflow/session/code-upgrade-steps.js", () => ({
  forwardCodeUpgradePayloadsStep: async () => {},
  isCodeUpgradeConfirmOpenStep: async () => true,
  resumeCodeUpgradeHookStep: async (token: string, payload: unknown) => {
    mocks.resumedHooks.push({ payload, token });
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
  return { ...actual, resumeSessionInbox: runtimeMocks.resumeSessionInbox };
});

vi.mock("#hosts/workflow/runtime/runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#hosts/workflow/runtime/runtime.js")>();
  return { ...actual, resumeHook: runtimeMocks.resumeHook };
});

beforeEach(() => {
  mocks.claimed.length = 0;
  mocks.leases.length = 0;
  mocks.resumedHooks.length = 0;
  mocks.runPreparedCalls.length = 0;
  runtimeMocks.resumeHook.mockClear();
  runtimeMocks.resumeSessionInbox.mockReset();
});

describe("Workflow <1.31 -> 1.31+ code upgrade bridge", () => {
  it("adopts a valid 1.30 handoff, claims aliases before stable token, preserves full timeoutMs, unwraps handover payloads, and signals the 1.30 anchor", async () => {
    const sessionId = "wrun_legacy_130";
    const stableToken = sessionCommandHookToken(sessionId);
    const aliasToken = "slack:T1:C1:ts1";
    const deadline = new Date(Date.now() + 120_000);

    const result = await runLegacyV30HandoffSuccessor({
      activationToken: `${sessionId}:handoff:0`,
      attemptKey: `${sessionId}:0`,
      checkpoint: {
        admittedDeliveryKeys: ["k-1"],
        history: [],
        serializedContext: { "eve.bundle": { source: {} } },
        sessionState: createDurableSessionState({
          session: { compaction: {}, continuationToken: "", sessionId, state: {} },
        }),
        sessionTimeoutMs: 3_600_000,
        version: 21,
      },
      hookTokens: [stableToken, aliasToken],
      kind: "handoff",
      reason: "prewarm",
      sessionId,
      sessionTimeoutDeadline: deadline,
      sessionWritable: new WritableStream<Uint8Array>(),
    });

    expect(result).toEqual({ output: "final-131-output" });
    expect(mocks.leases).toContain(`eve:handoff:lease:${sessionId}:0`);
    expect(mocks.claimed).toEqual([
      { force: true, token: aliasToken },
      { force: true, token: stableToken },
    ]);
    expect(mocks.resumedHooks).toEqual([
      { payload: { output: "final-131-output" }, token: `${sessionId}:anchor` },
    ]);

    const call = mocks.runPreparedCalls[0]!;
    expect(call.boot.start).toEqual({ kind: "parked" });
    expect(call.boot.retireIdleTasks).toBe(true);
    expect(call.boot.sessionTimeoutControl?.getState?.().timeoutMs).toBe(3_600_000);
    expect(
      readCodeUpgradeState(call.boot.sessionState.snapshot.session.state)?.lastUpgradedAt,
    ).toBeTypeOf("number");
    await new Promise((resolve) => setImmediate(resolve));
    expect(call.inbox.drain()).toEqual([{ deliveryId: "forwarded-1", kind: "cancel" }]);
  });

  it("rejects an incompatible legacy checkpoint without claiming any hooks", async () => {
    const result = await runLegacyV30HandoffSuccessor({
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
    });

    expect(result).toEqual({ output: "" });
    expect(mocks.claimed).toEqual([]);
    expect(mocks.runPreparedCalls).toEqual([]);
    const preV21 = await runLegacyV30HandoffSuccessor({
      activationToken: "wrun_v20:handoff:0",
      checkpoint: {
        admittedDeliveryKeys: [],
        history: [],
        serializedContext: {},
        sessionState: createDurableSessionState({
          session: { compaction: {}, continuationToken: "", sessionId: "wrun_v20", state: {} },
        }),
        sessionTimeoutMs: false,
        version: 20,
      },
      kind: "handoff",
      sessionId: "wrun_v20",
      sessionWritable: new WritableStream<Uint8Array>(),
    });
    expect(preV21).toEqual({ output: "" });
    expect(mocks.claimed).toEqual([]);
    expect(mocks.runPreparedCalls).toEqual([]);
    expect(mocks.resumedHooks).toEqual([
      {
        payload: { kind: "incompatible", payloads: [], reason: "checkpoint-version" },
        token: "wrun_ancient:handoff:0",
      },
      {
        payload: { kind: "incompatible", payloads: [], reason: "checkpoint-version" },
        token: "wrun_v20:handoff:0",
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
    await new Promise((resolve) => setImmediate(resolve));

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

    runtimeMocks.resumeSessionInbox.mockResolvedValueOnce({
      ownerDeploymentId: "dpl_131_prev",
      ownerRunId: "wrun_cached_handle",
      readMetadata: async () => undefined,
      sessionId: Promise.resolve("wrun_cached_handle"),
    });
    await runtime.dispatchSession({
      command: {
        delivery: createChannelDeliveryMetadata({
          channelKind: "channel:eve",
          channelName: "eve",
          observedRevision: "dpl_131_next",
        }),
        kind: "send",
        payload: { message: "hello cached" },
      },
      sessionId: "wrun_cached_handle",
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(runtimeMocks.resumeHook).not.toHaveBeenCalled();
  });

  it("preserves capabilities across native Workflow code upgrades", async () => {
    const sessionId = "wrun_native_caps";
    const result = await runWorkflowUpgradeSuccessor({
      admittedDeliveryKeys: [],
      anchorToken: `eve:session:${sessionId}:anchor`,
      capabilities: { requestInput: true },
      claimedTokens: [sessionCommandHookToken(sessionId)],
      confirmToken: `eve:session:${sessionId}:upgrade:r1:1`,
      history: [],
      serializedContext: {},
      sessionId,
      sessionState: createDurableSessionState({
        session: { compaction: {}, continuationToken: "", sessionId, state: {} },
      }),
      sessionWritable: new WritableStream<Uint8Array>(),
    });

    expect(result).toEqual({ output: "final-131-output" });
    expect(mocks.runPreparedCalls[0]!.boot.capabilities).toEqual({ requestInput: true });
  });
});
