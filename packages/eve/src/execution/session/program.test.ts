import { beforeEach, describe, expect, it, vi } from "vitest";

import { createInitialSessionValues } from "#execution/initial-session-values.js";
import { finalizeSession } from "#execution/session/finalization.js";
import {
  runPreparedSession,
  type SessionBoot,
  type SessionHost,
} from "#execution/session/program.js";
import {
  createSessionInbox,
  type InboxHook,
  type SessionInboxHandle,
} from "#execution/session-inbox/inbox.js";
import type { SessionTimeoutControl } from "#execution/session/timeout-control.js";

vi.mock("./finalization.js", () => ({
  finalizeSession: vi.fn(async () => ({ output: "" })),
}));

vi.mock("#subagents/parent-notification.js", () => ({
  notifyCancelledTaskCallerStep: vi.fn(),
  notifyTurnCallerStep: vi.fn(),
  resolveInitialTurnCallerStep: vi.fn(),
}));

function makeInbox(): SessionInboxHandle {
  const hook = (token: string): InboxHook => ({
    async *[Symbol.asyncIterator]() {
      await new Promise<never>(() => {});
    },
    token,
  });
  return createSessionInbox({
    confirm: async () => {},
    dispose: async () => {},
    isTakenOver: () => false,
    open: (token) => hook(token),
    ownerRunId: () => "owner-1",
  });
}

function makeBoot(timeout: SessionTimeoutControl): SessionBoot {
  const initial = createInitialSessionValues({
    continuationToken: "http:session-1",
    sessionId: "session-1",
  });
  return {
    admittedDeliveryKeys: [],
    anchor: { kind: "self" },
    caller: undefined,
    deploymentId: "dpl_1",
    history: initial.history,
    initialTurnControl: {
      cancellation: new AbortController(),
      steering: new AbortController(),
    },
    serializedContext: {},
    sessionId: "session-1",
    sessionState: initial.state,
    sessionTimeoutControl: timeout,
    sessionTimeoutMs: 60_000,
    sessionWritable: new WritableStream(),
    start: {
      input: { kind: "deliver", payloads: [{ message: "hello" }] },
      kind: "turn",
    },
  };
}

function makeHost(action: "done" | "parked"): SessionHost {
  return {
    applyRunMessages: vi.fn(async () => ({ cancelled: false, stateDelta: {} })),
    dispatchRuns: vi.fn(async () => ({
      pending: { executing: [], refused: [], started: [] },
      results: [],
      stateDelta: {},
    })),
    runTurnStep: vi.fn(async () =>
      action === "done"
        ? { action: "done" as const, output: "ok", stateDelta: {} }
        : { action: "parked" as const, settled: { output: "ok" }, stateDelta: {} },
    ),
    until: () => new Promise<never>(() => {}),
  };
}

beforeEach(() => vi.clearAllMocks());

describe("runPreparedSession deferred session timeout", () => {
  it("skips starting sessionTimeout when a turn-started session completes immediately", async () => {
    const start = vi.fn(async () => {});
    const dispose = vi.fn(async () => {});
    const timeout: SessionTimeoutControl = {
      dispose,
      getDeadline: () => new Date(),
      handleTimerElapsed: async () => "expired",
      recordActivity: vi.fn(),
      start,
    };

    await runPreparedSession(makeBoot(timeout), makeInbox(), makeHost("done"));

    expect(start).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("fails the session when deferred sessionTimeout.start() rejects after parking", async () => {
    const failure = new Error("timeout workflow failed to start");
    const start = vi.fn(async () => {
      throw failure;
    });
    const dispose = vi.fn(async () => {});
    const timeout: SessionTimeoutControl = {
      dispose,
      getDeadline: () => new Date(),
      handleTimerElapsed: async () => "expired",
      recordActivity: vi.fn(),
      start,
    };

    await expect(
      runPreparedSession(makeBoot(timeout), makeInbox(), makeHost("parked")),
    ).rejects.toThrow("Agent workflow failed.");

    expect(start).toHaveBeenCalledOnce();
    expect(finalizeSession).toHaveBeenCalledWith(
      expect.objectContaining({ error: failure, kind: "failed" }),
      expect.anything(),
    );
  });

  it.each(["transferred", "retained"] as const)(
    "does not abort an in-flight prewarm handoff when deferred sessionTimeout.start() rejects (%s)",
    async (outcome) => {
      const timerStart = Promise.withResolvers<void>();
      const handoff = Promise.withResolvers<
        | { readonly kind: "transferred" }
        | { readonly kind: "retained"; readonly reason: "activation-failed" }
      >();
      const prewarmEntered = Promise.withResolvers<void>();
      const disposeHook = vi.fn(async () => {});
      const inbox = createSessionInbox({
        confirm: async () => {},
        dispose: disposeHook,
        isTakenOver: () => false,
        open: (token) => ({
          async *[Symbol.asyncIterator]() {
            yield {
              expectedOwnerRunId: "owner-1",
              kind: "session-prewarm" as const,
              targetDeploymentId: "dpl_2",
            };
            await new Promise<never>(() => {});
          },
          token,
        }),
        ownerRunId: () => "owner-1",
      });
      await inbox.claimSessionHook("channel:alice");

      const timeout: SessionTimeoutControl = {
        dispose: vi.fn(async () => {}),
        getDeadline: () => new Date(),
        handleTimerElapsed: async () => "expired",
        recordActivity: vi.fn(),
        start: vi.fn(() => timerStart.promise),
      };
      const host: SessionHost = {
        ...makeHost("parked"),
        moves: {
          adoptTakeover: vi.fn(async () => ({ kind: "transferred" as const })),
          awaitAnchoredResult: vi.fn(async () => ({ output: "handed-off" })),
          disposeAnchor: vi.fn(async () => {}),
          tryCompactionTransfer: vi.fn(async () => ({
            kind: "retained" as const,
            reason: "same-deployment" as const,
          })),
          tryPrewarmTransfer: vi.fn(async () => {
            prewarmEntered.resolve();
            return await handoff.promise;
          }),
          tryTransfer: vi.fn(async () => ({
            kind: "retained" as const,
            reason: "same-deployment" as const,
          })),
        },
      };

      const run = runPreparedSession(makeBoot(timeout), inbox, host);
      await prewarmEntered.promise;

      const failure = new Error("timeout workflow throttled");
      timerStart.reject(failure);
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(disposeHook).not.toHaveBeenCalled();
      expect(finalizeSession).not.toHaveBeenCalled();

      if (outcome === "transferred") {
        handoff.resolve({ kind: "transferred" });
        await expect(run).resolves.toEqual({ output: "handed-off" });
        expect(finalizeSession).not.toHaveBeenCalled();
      } else {
        handoff.resolve({ kind: "retained", reason: "activation-failed" });
        await expect(run).rejects.toThrow("Agent workflow failed.");
        expect(finalizeSession).toHaveBeenCalledWith(
          expect.objectContaining({ error: failure, kind: "failed" }),
          expect.anything(),
        );
      }
    },
  );
});
