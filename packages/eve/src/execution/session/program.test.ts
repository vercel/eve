import { beforeEach, describe, expect, it, vi } from "vitest";

import { createInitialSessionValues } from "#execution/initial-session-values.js";
import { finalizeSession } from "#execution/session/finalization.js";
import { prewarmSessionStep } from "#hosts/workflow/session/prewarm-step.js";
import {
  runPreparedSession,
  type SessionBoot,
  type SessionHost,
} from "#execution/session/program.js";
import {
  createSessionInbox,
  type InboxHook,
  type SessionInboxHandle,
  type SessionInboxPayload,
} from "#execution/session-inbox/inbox.js";
import type { SessionTimeoutControl } from "#execution/session/timeout.js";

vi.mock("./finalization.js", () => ({
  finalizeSession: vi.fn(async () => ({ output: "" })),
}));

vi.mock("#hosts/workflow/subagents/parent-notification.js", () => ({
  notifyCancelledTaskCallerStep: vi.fn(),
  notifyTurnCallerStep: vi.fn(),
  resolveInitialTurnCallerStep: vi.fn(),
}));

vi.mock("#hosts/workflow/session/prewarm-step.js", () => ({
  prewarmSessionStep: vi.fn(async () => ({ stateDelta: {} })),
}));

function makeInbox(
  options: {
    readonly dispose?: () => Promise<void>;
  } = {},
): {
  readonly inbox: SessionInboxHandle;
  push(payload: SessionInboxPayload): void;
} {
  const buffered: SessionInboxPayload[] = [];
  let waiter: ((result: IteratorResult<SessionInboxPayload>) => void) | undefined;
  const hook = (token: string): InboxHook => ({
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          const next = buffered.shift();
          if (next !== undefined) return Promise.resolve({ done: false, value: next });
          return new Promise<IteratorResult<SessionInboxPayload>>((resolve) => {
            waiter = resolve;
          });
        },
      };
    },
    token,
  });
  return {
    inbox: createSessionInbox({
      confirm: async () => {},
      dispose: options.dispose ?? (async () => {}),
      isTakenOver: () => false,
      open: (token) => hook(token),
      ownerRunId: () => "owner-1",
    }),
    push(payload) {
      if (waiter !== undefined) {
        const resolve = waiter;
        waiter = undefined;
        resolve({ done: false, value: payload });
        return;
      }
      buffered.push(payload);
    },
  };
}

function makeTimeout(start: () => Promise<void>): SessionTimeoutControl {
  return {
    dispose: vi.fn(async () => {}),
    getDeadline: () => new Date(),
    handleTimerElapsed: async () => "expired",
    recordActivity: vi.fn(),
    start: vi.fn(start),
  };
}

function makeBoot(
  timeout: SessionTimeoutControl,
  start: SessionBoot["start"] = {
    input: { kind: "deliver", payloads: [{ message: "hello" }] },
    kind: "turn",
  },
): SessionBoot {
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
    start,
  };
}

function makeHost(action: "done" | "parked", moves?: SessionHost["moves"]): SessionHost {
  return {
    applyRunMessages: vi.fn(async () => ({ cancelled: false, stateDelta: {} })),
    ...(moves !== undefined && { moves }),
    runTurnStep: vi.fn(async () =>
      action === "done"
        ? { action: "done" as const, output: "ok", stateDelta: {} }
        : { action: "parked" as const, settled: { output: "ok" }, stateDelta: {} },
    ),
    until: () => new Promise<never>(() => {}),
  };
}

function makeMoves(
  tryPrewarmTransfer: NonNullable<SessionHost["moves"]>["tryPrewarmTransfer"],
): NonNullable<SessionHost["moves"]> {
  return {
    adoptTakeover: vi.fn(async () => ({ kind: "transferred" as const })),
    awaitAnchoredResult: vi.fn(async () => ({ output: "handed-off" })),
    disposeAnchor: vi.fn(async () => {}),
    tryCompactionTransfer: vi.fn(async () => ({
      kind: "retained" as const,
      reason: "same-deployment" as const,
    })),
    tryPrewarmTransfer,
    tryTransfer: vi.fn(async () => ({
      kind: "retained" as const,
      reason: "same-deployment" as const,
    })),
  };
}

beforeEach(() => vi.clearAllMocks());

describe("runPreparedSession deferred session timeout", () => {
  it("skips starting sessionTimeout when a turn-started session completes immediately", async () => {
    const timeout = makeTimeout(async () => {});

    await runPreparedSession(makeBoot(timeout), makeInbox().inbox, makeHost("done"));

    expect(timeout.start).not.toHaveBeenCalled();
    expect(timeout.dispose).toHaveBeenCalledOnce();
  });

  it("fails the session when deferred sessionTimeout.start() rejects after parking", async () => {
    const failure = new Error("timeout workflow failed to start");
    const timeout = makeTimeout(async () => {
      throw failure;
    });

    await expect(
      runPreparedSession(makeBoot(timeout), makeInbox().inbox, makeHost("parked")),
    ).rejects.toThrow("Agent workflow failed.");

    expect(timeout.start).toHaveBeenCalledOnce();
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
      const { inbox, push } = makeInbox({ dispose: disposeHook });
      await inbox.claimSessionHook("channel:alice");
      push({
        expectedOwnerRunId: "owner-1",
        kind: "session-prewarm",
        targetDeploymentId: "dpl_2",
      });

      const timeout = makeTimeout(() => timerStart.promise);
      const host = makeHost(
        "parked",
        makeMoves(
          vi.fn(async () => {
            prewarmEntered.resolve();
            return await handoff.promise;
          }),
        ),
      );

      const run = runPreparedSession(makeBoot(timeout), inbox, host);
      await prewarmEntered.promise;

      const failure = new Error("timeout workflow throttled");
      timerStart.reject(failure);
      await Promise.resolve();
      await Promise.resolve();

      expect(disposeHook).not.toHaveBeenCalled();
      expect(finalizeSession).not.toHaveBeenCalled();

      if (outcome === "transferred") {
        handoff.resolve({ kind: "transferred" });
        await expect(run).resolves.toEqual({ output: "handed-off" });
        expect(finalizeSession).not.toHaveBeenCalled();
      } else {
        push({ deliveryId: "queued-compact", kind: "compact" });
        handoff.resolve({ kind: "retained", reason: "activation-failed" });
        await expect(run).rejects.toThrow("Agent workflow failed.");
        expect(host.runTurnStep).toHaveBeenCalledTimes(1);
        expect(finalizeSession).toHaveBeenCalledWith(
          expect.objectContaining({ error: failure, kind: "failed" }),
          expect.anything(),
        );
      }
    },
  );

  it("transfers cleanly on a first-message session if sessionTimeout.start() rejects during prewarm handoff", async () => {
    const prewarmDone = Promise.withResolvers<void>();
    vi.mocked(prewarmSessionStep).mockImplementationOnce(async () => {
      prewarmDone.resolve();
      return { stateDelta: {} };
    });
    const timerStart = Promise.withResolvers<void>();
    const handoff = Promise.withResolvers<{ readonly kind: "transferred" }>();
    const prewarmEntered = Promise.withResolvers<void>();
    const { inbox, push } = makeInbox();
    await inbox.claimSessionHook("channel:alice");
    const timeout = makeTimeout(() => timerStart.promise);
    const host = makeHost(
      "parked",
      makeMoves(
        vi.fn(async () => {
          prewarmEntered.resolve();
          return await handoff.promise;
        }),
      ),
    );

    const run = runPreparedSession(makeBoot(timeout, { kind: "first-message" }), inbox, host);
    await prewarmDone.promise;
    await Promise.resolve();
    await Promise.resolve();
    push({
      expectedOwnerRunId: "owner-1",
      kind: "session-prewarm",
      targetDeploymentId: "dpl_2",
    });
    await prewarmEntered.promise;
    timerStart.reject(new Error("timeout workflow throttled"));
    await Promise.resolve();
    handoff.resolve({ kind: "transferred" });

    await expect(run).resolves.toEqual({ output: "handed-off" });
    expect(finalizeSession).not.toHaveBeenCalled();
  });

  it("fails an idle first-message session promptly when sessionTimeout.start() rejects", async () => {
    const failure = new Error("timeout workflow throttled");
    const timeout = makeTimeout(async () => {
      throw failure;
    });

    await expect(
      runPreparedSession(
        makeBoot(timeout, { kind: "first-message" }),
        makeInbox().inbox,
        makeHost("parked"),
      ),
    ).rejects.toThrow("Agent workflow failed.");
    expect(finalizeSession).toHaveBeenCalledWith(
      expect.objectContaining({ error: failure, kind: "failed" }),
      expect.anything(),
    );
  });

  it("preserves idle-expiry caller ownership across idle compaction handoff to a successor", async () => {
    const initialCaller = {
      callId: "call-1",
      replyId: "0",
      replyTo: { kind: "hook" as const, token: "reply-hook-0" },
      subagentName: "worker",
    };
    const transferredContexts: Array<Record<string, unknown>> = [];
    const { inbox: sourceInbox } = makeInbox();
    await sourceInbox.claimSessionHook("session:session-1");
    const sourceTimeout = makeTimeout(() => new Promise<void>(() => {}));
    const sourceMoves = {
      ...makeMoves(
        vi.fn(async () => ({ kind: "retained" as const, reason: "same-deployment" as const })),
      ),
      tryCompactionTransfer: vi.fn(
        async (state: { readonly serializedContext: Record<string, unknown> }) => {
          transferredContexts.push(state.serializedContext);
          return { kind: "transferred" as const };
        },
      ),
    };
    const sourceHost: SessionHost = {
      applyRunMessages: vi.fn(async () => ({ cancelled: false, stateDelta: {} })),
      moves: sourceMoves,
      runTurnStep: vi.fn(async () => ({
        action: "parked" as const,
        compacted: true as const,
        settled: { output: "compacted reply" },
        stateDelta: {},
      })),
      until: () => new Promise<never>(() => {}),
    };
    const sourceBoot: SessionBoot = {
      ...makeBoot(sourceTimeout),
      caller: initialCaller,
      serializedContext: {
        "eve.channel": {
          kind: "subagent",
          state: {
            callId: "call-0",
            parentContinuationToken: "old-hook",
            parentSessionId: "parent",
            subagentName: "worker",
          },
        },
      },
    };

    await expect(runPreparedSession(sourceBoot, sourceInbox, sourceHost)).resolves.toEqual({
      output: "handed-off",
    });
    expect(transferredContexts).toHaveLength(1);
    expect(transferredContexts[0]).toMatchObject({
      "eve.channel": {
        kind: "subagent",
        state: expect.objectContaining({
          callId: "call-1",
          parentContinuationToken: "reply-hook-0",
          replyId: "0",
          subagentName: "worker",
        }),
      },
    });

    const { inbox: successorInbox, push: pushSuccessor } = makeInbox();
    await successorInbox.claimSessionHook("session:session-1");
    const successorTimeout = makeTimeout(() => new Promise<void>(() => {}));
    const successorBoot: SessionBoot = {
      ...makeBoot(successorTimeout, { kind: "parked" }),
      anchor: { kind: "successor", notify: vi.fn(async () => {}) },
      caller: undefined,
      serializedContext: transferredContexts[0]!,
    };
    pushSuccessor({ kind: "session-timeout", ownerRunId: "owner-1" });

    await runPreparedSession(successorBoot, successorInbox, makeHost("parked"));
    expect(finalizeSession).toHaveBeenCalledWith(
      { kind: "expired" },
      expect.objectContaining({
        caller: undefined,
        idleCaller: initialCaller,
      }),
    );
  });
});
