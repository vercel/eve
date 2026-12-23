import { describe, expect, it } from "vitest";

import type { ContinuationSummary } from "#kernel/continuation.js";
import { dueContinuations, sessionWait, type WaitFacts } from "#kernel/wait.js";
import { emptySessionView, foldLines } from "#protocol/session-projection/fold.js";

const facts: WaitFacts = {
  activeTurnId: "turn_0",
  hasQueuedTurnInput: false,
  hasOtherPersonWait: false,
  ownOpenRequestIds: new Set(),
  taskCallIds: [],
  tables: emptySessionView(),
};
const nap: ContinuationSummary = {
  callId: "nap",
  kind: "builtin-durable",
  onSteer: "keep",
  version: 1,
  waiting: { wakeAt: 5_000 },
};

describe("sessionWait", () => {
  it("treats a sleep whose wakeAt has passed as runnable work", () => {
    expect(sessionWait(facts, 5_000, [nap])).toEqual({
      continuation: { callId: "nap", kind: "builtin-durable", onSteer: "keep", version: 1 },
      kind: "runnable",
    });
    expect(dueContinuations([nap], 4_999)).toEqual([nap]);
  });

  it("parks a hook wait without scheduling a timer", () => {
    const hook: ContinuationSummary = {
      callId: "workflow-call",
      kind: "workflow-tool",
      onSteer: "keep",
      version: 1,
      waiting: { hookTokens: ["hook-1"] },
    };
    expect(sessionWait(facts, 5_000, [hook])).toEqual({
      kind: "waiting",
      reasons: ["continuation"],
    });
  });

  it("keeps a message queued behind a pending keep continuation instead of spinning", () => {
    expect(sessionWait({ ...facts, hasQueuedTurnInput: true }, 1_000, [nap])).toEqual({
      kind: "waiting",
      reasons: ["continuation"],
      wakeAt: 5_000,
    });
  });

  it("lets a queued message steer past a cancelable continuation or a person wait", () => {
    const program = { ...nap, onSteer: "cancel" as const };
    const queued = { ...facts, hasQueuedTurnInput: true };
    expect(sessionWait(queued, 1_000, [program])).toEqual({ kind: "runnable" });
    expect(sessionWait({ ...queued, ownOpenRequestIds: new Set(["ask-1"]) }, 1_000, [])).toEqual({
      kind: "runnable",
    });
    expect(sessionWait({ ...facts, ownOpenRequestIds: new Set(["ask-1"]) }, 1_000, [])).toEqual({
      kind: "waiting",
      reasons: ["person"],
    });
  });

  it("holds a message while a budget question waits for its answer", () => {
    const tables = emptySessionView();
    foldLines(
      tables,
      [
        {
          at: "2026-12-06T00:00:00Z",
          facts: [
            {
              data: {
                interactionId: "budget-1",
                request: { kind: "budget", options: [], prompt: "Keep going?" },
                subject: { turnId: "turn_0" },
              },
              type: "interaction.opened",
            },
          ],
        },
      ],
      0,
    );
    expect(
      sessionWait(
        {
          ...facts,
          hasQueuedTurnInput: true,
          ownOpenRequestIds: new Set(["budget-1"]),
          tables,
        },
        1_000,
        [],
      ),
    ).toEqual({ kind: "waiting", reasons: ["person"] });
  });

  it("reports idle only between turns with nothing queued", () => {
    expect(sessionWait({ ...facts, activeTurnId: undefined }, 1_000, [])).toEqual({
      kind: "idle",
    });
    expect(sessionWait(facts, 1_000, [])).toEqual({ kind: "runnable" });
    expect(sessionWait({ ...facts, taskCallIds: ["task-1"] }, 1_000, [])).toEqual({
      kind: "waiting",
      reasons: ["tasks"],
    });
  });

  it("honors resolved steerActions overrides for background, cancel, and keep", () => {
    const queued = { ...facts, hasQueuedTurnInput: true };
    const cancellable = { ...nap, callId: "wf-1", onSteer: "cancel" as const };
    expect(sessionWait({ ...queued, steerActions: { nap: "background" } }, 1_000, [nap])).toEqual({
      kind: "runnable",
    });
    expect(
      sessionWait({ ...queued, steerActions: { "wf-1": "keep" } }, 1_000, [cancellable]),
    ).toEqual({ kind: "waiting", reasons: ["continuation"], wakeAt: 5_000 });
  });

  it("derives wakeAt from open interaction expiresAt and becomes runnable at expiry", () => {
    const tables = emptySessionView();
    const expiresMs = Date.parse("2026-12-06T00:05:00.000Z");
    foldLines(
      tables,
      [
        {
          at: "2026-12-06T00:00:00.000Z",
          facts: [
            {
              data: {
                interactionId: "ask-exp",
                request: {
                  expiresAt: "2026-12-06T00:05:00.000Z",
                  kind: "approval",
                  prompt: "Approve?",
                },
                subject: { callId: "call-1" },
              },
              type: "interaction.opened",
            },
          ],
        },
      ],
      0,
    );
    const openFacts: WaitFacts = {
      ...facts,
      ownOpenRequestIds: new Set(["ask-exp"]),
      tables,
    };
    expect(sessionWait(openFacts, expiresMs - 1_000, [])).toEqual({
      kind: "waiting",
      reasons: ["person"],
      wakeAt: expiresMs,
    });
    expect(
      sessionWait(openFacts, expiresMs - 10_000, [
        { ...nap, waiting: { wakeAt: expiresMs - 5_000 } },
      ]),
    ).toEqual({
      kind: "waiting",
      reasons: ["continuation", "person"],
      wakeAt: expiresMs - 5_000,
    });
    expect(
      sessionWait(openFacts, expiresMs - 10_000, [
        { ...nap, waiting: { wakeAt: expiresMs + 5_000 } },
      ]),
    ).toEqual({
      kind: "waiting",
      reasons: ["continuation", "person"],
      wakeAt: expiresMs,
    });
    expect(sessionWait(openFacts, expiresMs, [])).toEqual({ kind: "runnable" });
  });

  it("wakes detached ask continuations at their attached deadline even when excluded from ownOpenRequestIds", () => {
    const deadline = 8_000;
    const detachedAsk: ContinuationSummary = {
      callId: "det-ask-1",
      detached: true,
      kind: "builtin-durable",
      onSteer: "keep",
      version: 1,
      waiting: { askIds: ["ask-detached"], wakeAt: deadline },
    };
    const detachedFacts: WaitFacts = {
      ...facts,
      activeTurnId: undefined,
      ownOpenRequestIds: new Set(),
    };
    expect(sessionWait(detachedFacts, deadline - 1, [detachedAsk])).toEqual({ kind: "idle" });
    expect(sessionWait(detachedFacts, deadline, [detachedAsk])).toEqual({
      continuation: {
        callId: "det-ask-1",
        detached: true,
        kind: "builtin-durable",
        onSteer: "keep",
        version: 1,
      },
      kind: "runnable",
    });
    const foregroundAsk: ContinuationSummary = {
      callId: "fg-ask-1",
      kind: "builtin-durable",
      onSteer: "cancel",
      version: 1,
      waiting: { askIds: ["ask-fg"], wakeAt: deadline },
    };
    expect(sessionWait(facts, deadline - 1, [foregroundAsk])).toEqual({
      kind: "waiting",
      reasons: ["continuation"],
      wakeAt: deadline,
    });
    expect(sessionWait(facts, deadline, [foregroundAsk])).toEqual({
      continuation: {
        callId: "fg-ask-1",
        kind: "builtin-durable",
        onSteer: "cancel",
        version: 1,
      },
      kind: "runnable",
    });
  });

  it("schedules expiry for local detached approvals excluded from ownOpenRequestIds", () => {
    const tables = emptySessionView();
    const expiresMs = Date.parse("2026-12-06T00:05:00.000Z");
    foldLines(
      tables,
      [
        {
          at: "2026-12-06T00:00:00.000Z",
          facts: [
            {
              data: {
                interactionId: "detached-approval",
                request: {
                  expiresAt: "2026-12-06T00:05:00.000Z",
                  kind: "approval",
                  prompt: "Approve detached deploy?",
                },
                subject: { callId: "inner-call" },
              },
              type: "interaction.opened",
            },
          ],
        },
      ],
      0,
    );
    const detachedBatch: ContinuationSummary = {
      callId: "cm-detached",
      detached: true,
      kind: "code-mode",
      onSteer: "keep",
      version: 1,
      waiting: { hookTokens: ["batch:cm-detached"] },
    };
    const detachedFacts: WaitFacts = {
      ...facts,
      ownOpenRequestIds: new Set(),
      tables,
      taskCallIds: ["cm-detached"],
    };
    expect(sessionWait(detachedFacts, expiresMs - 1_000, [detachedBatch])).toEqual({
      kind: "waiting",
      reasons: ["tasks"],
      wakeAt: expiresMs,
    });
    expect(sessionWait(detachedFacts, expiresMs, [detachedBatch])).toEqual({
      kind: "runnable",
    });
  });
});
