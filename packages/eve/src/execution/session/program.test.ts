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
    caller: undefined,
    history: initial.history,
    initialTurnControl: {
      cancellation: new AbortController(),
      steering: new AbortController(),
    },
    serializedContext: {},
    sessionId: "session-1",
    sessionState: initial.state,
    sessionTimeoutControl: timeout,
    sessionWritable: new WritableStream(),
    start,
  };
}

function makeHost(action: "done" | "parked"): SessionHost {
  return {
    applyRunMessages: vi.fn(async () => ({ cancelled: false, stateDelta: {} })),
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
});
