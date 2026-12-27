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
  push(payload: SessionInboxPayload, token?: string): void;
  takeOver(token: string): void;
} {
  const TAKEN_OVER = Symbol("taken-over");
  const hooks = new Map<
    string,
    {
      buffered: SessionInboxPayload[];
      reject?: (error: unknown) => void;
      resolve?: (value: IteratorResult<SessionInboxPayload>) => void;
    }
  >();
  const ensure = (token: string) => {
    let entry = hooks.get(token);
    if (entry === undefined) {
      entry = { buffered: [] };
      hooks.set(token, entry);
    }
    return entry;
  };
  const hook = (token: string): InboxHook => ({
    [Symbol.asyncIterator]() {
      const entry = ensure(token);
      return {
        next: () => {
          const next = entry.buffered.shift();
          if (next !== undefined) return Promise.resolve({ done: false, value: next });
          return new Promise<IteratorResult<SessionInboxPayload>>((resolve, reject) => {
            entry.resolve = resolve;
            entry.reject = reject;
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
      isTakenOver: (error) => error === TAKEN_OVER,
      open: (token) => hook(token),
      ownerRunId: () => "owner-1",
    }),
    push(payload, token) {
      const target = token !== undefined ? ensure(token) : hooks.values().next().value;
      if (target === undefined) return;
      if (target.resolve !== undefined) {
        const resolve = target.resolve;
        target.resolve = undefined;
        target.reject = undefined;
        resolve({ done: false, value: payload });
        return;
      }
      target.buffered.push(payload);
    },
    takeOver(token) {
      const target = ensure(token);
      if (target.reject !== undefined) {
        const reject = target.reject;
        target.resolve = undefined;
        target.reject = undefined;
        reject(TAKEN_OVER);
      }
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
  overrides?: Partial<NonNullable<SessionHost["moves"]>>,
): NonNullable<SessionHost["moves"]> {
  return {
    adoptTakeover: vi.fn(async () => ({ kind: "transferred" as const })),
    awaitAnchoredResult: vi.fn(async () => ({ output: "handed-off" })),
    disposeAnchor: vi.fn(async () => {}),
    hasOpenOffer: false,
    publishOffer: vi.fn(async () => {}),
    tryCompactionTransfer: vi.fn(async () => ({
      kind: "retained" as const,
      reason: "same-deployment" as const,
    })),
    tryPrewarmTransfer,
    tryTransfer: vi.fn(async () => ({
      kind: "retained" as const,
      reason: "same-deployment" as const,
    })),
    withdrawOffer: vi.fn(async () => ({ kind: "withdrawn" as const })),
    ...overrides,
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

  it("does not publish a handoff offer for a single-turn session that completes immediately", async () => {
    const publishOffer = vi.fn(async () => {});
    const host = makeHost(
      "done",
      makeMoves(
        vi.fn(async () => ({ kind: "retained" as const, reason: "same-deployment" as const })),
        { publishOffer },
      ),
    );

    await runPreparedSession(makeBoot(makeTimeout(async () => {})), makeInbox().inbox, host);

    expect(publishOffer).not.toHaveBeenCalled();
  });

  it("publishes an offer when parking idle and withdraws it before consuming the next event", async () => {
    const order: string[] = [];
    const { inbox, push } = makeInbox();
    await inbox.claimSessionHook("channel:alice");
    const publishOffer = vi.fn(async () => {
      order.push("publishOffer");
      push({ deliveryId: "reset-1", kind: "reset" });
    });
    const withdrawOffer = vi.fn(async () => {
      order.push("withdrawOffer");
      return { kind: "transferred" as const };
    });
    const host = makeHost(
      "parked",
      makeMoves(
        vi.fn(async () => ({ kind: "retained" as const, reason: "same-deployment" as const })),
        { publishOffer, withdrawOffer },
      ),
    );

    await expect(
      runPreparedSession(makeBoot(makeTimeout(async () => {})), inbox, host),
    ).resolves.toEqual({ output: "handed-off" });
    expect(order).toEqual(["publishOffer", "withdrawOffer"]);
    expect(finalizeSession).not.toHaveBeenCalled();
  });

  it("does not block an incoming turn while publishOffer is still in flight", async () => {
    const slowPublish = Promise.withResolvers<void>();
    const { inbox, push } = makeInbox();
    await inbox.claimSessionHook("channel:alice");
    let openOffer = false;
    const moves = makeMoves(
      vi.fn(async () => ({ kind: "retained" as const, reason: "same-deployment" as const })),
      {
        get hasOpenOffer() {
          return openOffer;
        },
        publishOffer: vi.fn(async () => {
          openOffer = true;
          await slowPublish.promise;
        }),
        withdrawOffer: vi.fn(async () => {
          openOffer = false;
          return { kind: "withdrawn" as const };
        }),
      },
    );
    const host = makeHost("parked", moves);
    const secondTurnDone = Promise.withResolvers<void>();
    vi.mocked(host.runTurnStep)
      .mockResolvedValueOnce({ action: "parked", settled: { output: "turn-1" }, stateDelta: {} })
      .mockImplementationOnce(async () => {
        secondTurnDone.resolve();
        return { action: "done", output: "turn-2", stateDelta: {} };
      });

    const run = runPreparedSession(makeBoot(makeTimeout(async () => {})), inbox, host);
    await vi.waitFor(() => expect(moves.publishOffer).toHaveBeenCalledOnce());

    push({ kind: "send", payload: { message: "turn 2 arrives while publishing" } });
    await secondTurnDone.promise;
    expect(moves.withdrawOffer).toHaveBeenCalled();
    expect(openOffer).toBe(false);
    slowPublish.resolve();
    await expect(run).resolves.toEqual({ output: "" });
    expect(host.runTurnStep).toHaveBeenCalledTimes(2);
  });

  it("fences timerFailure via withdrawOffer so D_old does not fail a session transferred to D_new", async () => {
    const timerStart = Promise.withResolvers<void>();
    const { inbox } = makeInbox();
    await inbox.claimSessionHook("channel:alice");
    const withdrawOffer = vi.fn(async () => ({ kind: "transferred" as const }));
    const host = makeHost(
      "parked",
      makeMoves(
        vi.fn(async () => ({ kind: "retained" as const, reason: "same-deployment" as const })),
        { withdrawOffer },
      ),
    );

    const run = runPreparedSession(makeBoot(makeTimeout(() => timerStart.promise)), inbox, host);
    await vi.waitFor(() => expect(host.runTurnStep).toHaveBeenCalledOnce());
    timerStart.reject(new Error("timeout workflow failed"));

    await expect(run).resolves.toEqual({ output: "handed-off" });
    expect(withdrawOffer).toHaveBeenCalledOnce();
    expect(finalizeSession).not.toHaveBeenCalled();
  });

  it("shares an in-flight withdrawOffer when timerFailure rejects mid-supervision", async () => {
    const timerStart = Promise.withResolvers<void>();
    const supervision = Promise.withResolvers<{ readonly kind: "transferred" }>();
    const { inbox, push } = makeInbox();
    await inbox.claimSessionHook("channel:alice");
    let inFlight: Promise<{ readonly kind: "transferred" }> | undefined;
    let calls = 0;
    const withdrawOffer = vi.fn(() => {
      calls += 1;
      inFlight ??= supervision.promise;
      return inFlight;
    });
    const host = makeHost(
      "parked",
      makeMoves(
        vi.fn(async () => ({ kind: "retained" as const, reason: "same-deployment" as const })),
        { withdrawOffer },
      ),
    );

    const run = runPreparedSession(makeBoot(makeTimeout(() => timerStart.promise)), inbox, host);
    await vi.waitFor(() => expect(host.runTurnStep).toHaveBeenCalledOnce());

    push({ kind: "send", payload: { message: "supervision copy" } });
    await vi.waitFor(() => expect(calls).toBe(1));

    timerStart.reject(new Error("timeout workflow failed mid-supervision"));
    await vi.waitFor(() => expect(calls).toBe(2));

    supervision.resolve({ kind: "transferred" });
    await expect(run).resolves.toEqual({ output: "handed-off" });
    expect(finalizeSession).not.toHaveBeenCalled();
  });

  it("wakes stopSandboxOnceIdle immediately on partial alias takeover via whenArrival", async () => {
    const { inbox, takeOver } = makeInbox();
    await inbox.claimSessionHook("stable");
    await inbox.claimSessionHook("alias");
    const idleStarted = Promise.withResolvers<void>();
    const withdrawOffer = vi.fn(async () => ({ kind: "transferred" as const }));
    const host: SessionHost = {
      ...makeHost(
        "parked",
        makeMoves(
          vi.fn(async () => ({ kind: "retained" as const, reason: "same-deployment" as const })),
          { withdrawOffer },
        ),
      ),
      until: () => {
        idleStarted.resolve();
        return new Promise<never>(() => {});
      },
    };
    const baseBoot = makeBoot(makeTimeout(async () => {}));
    const boot: SessionBoot = {
      ...baseBoot,
      sessionState: {
        ...baseBoot.sessionState,
        snapshot: {
          ...baseBoot.sessionState.snapshot,
          session: {
            ...baseBoot.sessionState.snapshot.session,
            sandboxState: {
              running: { idleTimeoutMs: 300_000 },
              session: null,
            },
          },
        },
      },
    };

    const run = runPreparedSession(boot, inbox, host);
    await idleStarted.promise;

    takeOver("alias");
    await expect(run).resolves.toEqual({ output: "handed-off" });
    expect(withdrawOffer).toHaveBeenCalledOnce();
    expect(finalizeSession).not.toHaveBeenCalled();
  });

  it("arms the sandbox idle timer and publishes an offer after an empty final handover arrives", async () => {
    const { inbox, push } = makeInbox();
    await inbox.claimSessionHooks(["stable"], {
      force: true,
      handover: "old-run:0",
    });
    const idleStarted = Promise.withResolvers<void>();
    const publishOffer = vi.fn(async () => {});
    const host: SessionHost = {
      ...makeHost(
        "parked",
        makeMoves(
          vi.fn(async () => ({ kind: "retained" as const, reason: "same-deployment" as const })),
          { publishOffer },
        ),
      ),
      until: () => {
        idleStarted.resolve();
        return new Promise<never>(() => {});
      },
    };
    const baseBoot = makeBoot(makeTimeout(async () => {}));
    const boot: SessionBoot = {
      ...baseBoot,
      sessionState: {
        ...baseBoot.sessionState,
        snapshot: {
          ...baseBoot.sessionState.snapshot,
          session: {
            ...baseBoot.sessionState.snapshot.session,
            sandboxState: {
              running: { idleTimeoutMs: 300_000 },
              session: null,
            },
          },
        },
      },
    };

    const run = runPreparedSession(boot, inbox, host);
    await vi.waitFor(() => expect(host.runTurnStep).toHaveBeenCalledOnce());
    expect(publishOffer).not.toHaveBeenCalled();

    push(
      {
        attemptKey: "old-run:0",
        final: true,
        index: 0,
        kind: "handover",
        payloads: [],
      },
      "stable",
    );

    await idleStarted.promise;
    await vi.waitFor(() => expect(publishOffer).toHaveBeenCalledOnce());

    push({ deliveryId: "reset-1", kind: "reset" }, "stable");
    await expect(run).resolves.toEqual({ output: "" });
  });
});
