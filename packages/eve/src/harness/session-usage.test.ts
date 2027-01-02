import { describe, expect, it } from "vitest";
import { delegatedUsageFact } from "#harness/facts.js";
import { lateTaskSpend } from "#harness/session-machine/runs.js";
import { recordDelegatedUsage } from "#harness/session-machine/transitions.js";
import { sessionView } from "#harness/session-machine/commit.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { advanceProjection as advance, saveProjection } from "#kernel/projection.js";
import { SESSION_STATE_KEYS } from "#kernel/session-state.js";
import { usageSince } from "#shared/token-usage-math.js";
import {
  markUsageReported,
  NO_USAGE,
  sessionUsage,
  takeSessionUsageDelta,
  turnUsage,
} from "#harness/session-usage.js";
import type { HarnessSession } from "#harness/types.js";
import { acceptSessionBudget, withSessionUsage } from "#testing/session-usage.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";

function makeSession(): HarnessSession {
  return {
    compaction: {},
    continuationToken: "ct_test",
    history: [],
    sessionId: "alice",
  };
}
const spent = (inputTokens: number, outputTokens = 0) => ({
  ...NO_USAGE,
  inputTokens,
  outputTokens,
});

describe("what a session spent", () => {
  it("reads committed usage rather than maintaining a second counter", () => {
    expect(sessionUsage(makeSession())).toEqual(NO_USAGE);
    expect(sessionUsage(withSessionUsage(makeSession(), { inputTokens: 7 }))).toEqual(spent(7));
  });

  it("attributes own models and summaries to the turn, but not delegated spend", () => {
    const view = emptySessionView();
    const usage = (inputTokens: number) => ({ ...spent(inputTokens), costUsd: 0.01 });
    const facts: SessionEvent[] = [
      { data: {}, type: "session.started" },
      { data: { deliveryId: "d_1" }, type: "delivery.admitted" },
      {
        data: { cause: { deliveryId: "d_1" }, follows: null, turnId: "t_1" },
        type: "turn.started",
      },
      { data: { owner: { turnId: "t_1" }, runId: "r_1" }, type: "model.requested" },
      {
        data: { kind: "model", owner: { runId: "r_1" }, usage: usage(10) },
        type: "usage.recorded",
      },
      {
        data: {
          callId: "c_1",
          capability: { kind: "agent", name: "helper" },
          owner: { runId: "r_1" },
        },
        type: "call.requested",
      },
      {
        data: { kind: "model", owner: { callId: "c_1" }, usage: usage(500) },
        type: "usage.recorded",
      },
      { data: { changeId: "x_1", kind: "compaction", turnId: "t_1" }, type: "context.started" },
      { data: { owner: { changeId: "x_1" }, runId: "r_2" }, type: "model.requested" },
      { data: { kind: "model", owner: { runId: "r_2" }, usage: usage(5) }, type: "usage.recorded" },
    ];
    foldLine(view, { at: "2026-01-01T00:00:00.000Z", facts }, 0);
    expect(turnUsage(view, "t_1")).toEqual({ ...spent(15), costUsd: 0.02 });
    expect(view.usage.total.inputTokens).toBe(515);
  });
});

describe("usage windows", () => {
  it("retains its anchor after pruning, and neither replay nor a child's acceptance renews it", () => {
    const session = acceptSessionBudget(withSessionUsage(makeSession(), spent(35)));
    let projection = storedProjection(structuredClone(session.state));
    const anchor = projection.usageWindow;
    const interactionId = anchor!.interactionId;
    const facts: SessionEvent[] = [
      { type: "interaction.settled", data: { interactionId, outcome: "accepted" } },
      {
        type: "interaction.opened",
        data: {
          interactionId: "child-budget",
          subject: { turnId: "turn_0" },
          origin: { sessionId: "child", interactionId: "child-budget" },
          request: { kind: "budget", prompt: "Continue?" },
        },
      },
      { type: "interaction.settled", data: { interactionId: "child-budget", outcome: "accepted" } },
    ];
    projection = advance(projection, { at: "later", facts }, projection.view.position, facts);
    expect(projection.view.interactions[interactionId]).toBeUndefined();
    expect(projection.usageWindow).toEqual(anchor);
    expect(projection.usageWindow).toMatchObject({ index: 1, start: spent(35) });
    const accepted: SessionEvent = {
      type: "interaction.settled",
      data: { interactionId: "own", outcome: "accepted" },
    };
    const own: SessionEvent[] = [
      {
        type: "interaction.opened",
        data: {
          interactionId: "own",
          subject: { turnId: "turn_0" },
          request: { kind: "budget", prompt: "Continue?" },
        },
      },
      accepted,
      accepted,
    ];
    const position = projection.view.position;
    const line = { at: "later", facts: own };
    projection = advance(projection, line, position, own);
    expect(projection.usageWindow?.index).toBe(2);
    expect(advance(projection, line, position, own).usageWindow?.index).toBe(2);
  });

  it("anchors approval at the live committed total without changing lifetime usage or reporting", () => {
    const first = takeSessionUsageDelta(withSessionUsage(makeSession(), spent(10)));
    const reset = structuredClone(acceptSessionBudget(withSessionUsage(first.session, spent(35))));
    const window = storedProjection(reset.state).usageWindow!;
    expect(usageSince(spent(35), window.start)).toEqual({ ...spent(0), costUsd: undefined });
    expect(window.index).toBe(1);
    const later = withSessionUsage(reset, spent(45));
    expect(sessionUsage(later)).toEqual(spent(45));
    expect(
      usageSince(sessionUsage(later), storedProjection(later.state).usageWindow?.start),
    ).toEqual({ ...spent(10), costUsd: undefined });
    expect(takeSessionUsageDelta(later).delta.inputTokens).toBe(35);
  });

  it("starts distinct cost-only windows even when token counts never change", () => {
    const session = withSessionUsage(makeSession(), { costUsd: 0.25 });
    const reset = acceptSessionBudget(session);
    const later = withSessionUsage(reset, { costUsd: 0.5 });
    expect(
      usageSince(sessionUsage(later), storedProjection(later.state).usageWindow?.start),
    ).toMatchObject({ inputTokens: 0, costUsd: 0.25 });
    const second = acceptSessionBudget(later);
    const window = storedProjection(second.state).usageWindow!;
    expect(window.index).toBe(2);
    expect(usageSince(sessionUsage(second), window.start).costUsd).toBe(0);
    expect(sessionUsage(second).costUsd).toBe(0.5);
  });
});

describe("usage a child reports", () => {
  it("reports only new spend and distinguishes unknown cost from a reported cost", () => {
    const first = takeSessionUsageDelta(withSessionUsage(makeSession(), spent(10)));
    expect(first.delta).toEqual({ ...spent(10), costUsd: undefined });
    const later = withSessionUsage(first.session, { costUsd: 0.5, inputTokens: 30 });
    expect(takeSessionUsageDelta(later).delta).toEqual({ ...spent(20), costUsd: 0.5 });
  });

  it("does not claim compaction spend outside its turns twice", () => {
    const compacted = markUsageReported(withSessionUsage(makeSession(), spent(40)), spent(40));
    expect(takeSessionUsageDelta(withSessionUsage(compacted, spent(55))).delta.inputTokens).toBe(
      15,
    );
  });

  it("tracks per-model deltas across direct runs, compaction, and nested grandchildren without double counting", () => {
    let session = makeSession();
    let projection = storedProjection(session.state);
    const applyFacts = (facts: SessionEvent[]) => {
      projection = advance(
        projection,
        { at: "2026-01-01T00:00:00.000Z", facts },
        projection.view.position,
        facts,
      );
      session = saveProjection(session, projection);
    };

    applyFacts([
      { data: {}, type: "session.started" },
      { data: { deliveryId: "d_1" }, type: "delivery.admitted" },
      {
        data: { cause: { deliveryId: "d_1" }, follows: null, turnId: "t_1" },
        type: "turn.started",
      },
      { data: { owner: { turnId: "t_1" }, runId: "r_1" }, type: "model.requested" },
      {
        data: { attempt: 1, modelId: "deepseek/deepseek-v4.1-flash", runId: "r_1" },
        type: "model.started",
      },
      {
        data: {
          kind: "model",
          owner: { runId: "r_1" },
          usage: { ...spent(500, 100), costUsd: 0.0005 },
        },
        type: "usage.recorded",
      },
      { data: { changeId: "x_1", kind: "compaction", turnId: "t_1" }, type: "context.started" },
      { data: { owner: { changeId: "x_1" }, runId: "r_2" }, type: "model.requested" },
      {
        data: { attempt: 1, modelId: "anthropic/claude-haiku-4.5", runId: "r_2" },
        type: "model.started",
      },
      {
        data: {
          kind: "model",
          owner: { runId: "r_2" },
          usage: { ...spent(200, 50), costUsd: 0.0002 },
        },
        type: "usage.recorded",
      },
    ]);

    const turn1 = takeSessionUsageDelta(session);
    expect(turn1.delta).toMatchObject({ costUsd: 0.0007, inputTokens: 700, outputTokens: 150 });
    expect(turn1.delta.byModel).toEqual({
      "anthropic/claude-haiku-4.5": { ...spent(200, 50), costUsd: 0.0002 },
      "deepseek/deepseek-v4.1-flash": { ...spent(500, 100), costUsd: 0.0005 },
    });
    expect("byModel" in sessionUsage(session)).toBe(false);

    session = turn1.session;
    applyFacts([
      {
        data: {
          byModel: {
            "deepseek/deepseek-v4-pro": { ...spent(700, 150), costUsd: 0.0009 },
          },
          kind: "model",
          owner: { callId: "gc_1" },
          usage: { ...spent(700, 150), costUsd: 0.0009 },
        },
        type: "usage.recorded",
      },
    ]);

    const turn2 = takeSessionUsageDelta(session);
    expect(turn2.delta).toMatchObject({
      costUsd: expect.closeTo(0.0009, 10),
      inputTokens: 700,
      outputTokens: 150,
    });
    expect(turn2.delta.byModel).toEqual({
      "deepseek/deepseek-v4-pro": { ...spent(700, 150), costUsd: 0.0009 },
    });

    const turn3 = takeSessionUsageDelta(turn2.session);
    expect(turn3.delta).toMatchObject({ costUsd: 0, inputTokens: 0, outputTokens: 0 });
    expect(turn3.delta.byModel).toBeUndefined();
  });

  it("attributes the first known run after a flat main checkpoint, subtracts only reported compaction, and preserves legacy-plus-known totals", () => {
    let session = makeSession();
    let projection = storedProjection(session.state);
    const applyFacts = (facts: readonly SessionEvent[]) => {
      projection = advance(
        projection,
        { at: "2026-01-01T00:00:00.000Z", facts },
        projection.view.position,
        facts,
      );
      session = saveProjection(session, projection);
    };

    const oldUsage = { ...spent(400, 80), costUsd: 0.0004 };
    applyFacts([
      { data: { deliveryId: "d_1" }, type: "delivery.admitted" },
      {
        data: { cause: { deliveryId: "d_1" }, follows: null, turnId: "turn_1" },
        type: "turn.started",
      },
      {
        data: { kind: "model", owner: { callId: "legacy_pre_upgrade" }, usage: oldUsage },
        type: "usage.recorded",
      },
    ]);
    expect(projection.view.usage.total).toEqual(oldUsage);
    expect(projection.view.usage.byModel).toBeUndefined();
    session = {
      ...session,
      state: {
        ...session.state,
        [SESSION_STATE_KEYS.reportedSessionUsage]: oldUsage,
      },
    };

    const newRunUsage = { ...spent(200, 40), costUsd: 0.0002 };
    applyFacts([
      { data: { owner: { turnId: "turn_1" }, runId: "r_new" }, type: "model.requested" },
      { data: { attempt: 1, modelId: "model/new", runId: "r_new" }, type: "model.started" },
      {
        data: { kind: "model", owner: { runId: "r_new" }, usage: newRunUsage },
        type: "usage.recorded",
      },
    ]);
    expect(projection.view.usage.byModel).toEqual({ "model/new": newRunUsage });

    const bridged = takeSessionUsageDelta(session);
    expect(bridged.delta).toEqual({
      byModel: {
        "model/new": {
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: expect.closeTo(0.0002, 10),
          inputTokens: 200,
          outputTokens: 40,
        },
      },
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: expect.closeTo(0.0002, 10),
      inputTokens: 200,
      outputTokens: 40,
    });
    expect(takeSessionUsageDelta(bridged.session).delta).toMatchObject({
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(takeSessionUsageDelta(bridged.session).delta.byModel).toBeUndefined();

    session = bridged.session;
    const compactUsage = { ...spent(100, 20), costUsd: 0.0001 };
    applyFacts([
      { data: { owner: { turnId: "turn_1" }, runId: "r_compact" }, type: "model.requested" },
      { data: { attempt: 1, modelId: "model/compact", runId: "r_compact" }, type: "model.started" },
      {
        data: { kind: "model", owner: { runId: "r_compact" }, usage: compactUsage },
        type: "usage.recorded",
      },
    ]);
    expect(projection.view.usage.byModel).toEqual({
      "model/compact": compactUsage,
      "model/new": newRunUsage,
    });
    session = markUsageReported(session, compactUsage, "model/compact");

    applyFacts([
      {
        data: {
          kind: "model",
          owner: { callId: "legacy_call" },
          usage: { ...spent(50, 10), costUsd: 0.00005 },
        },
        type: "usage.recorded",
      },
      {
        data: {
          byModel: { "model/new": { ...spent(150, 30), costUsd: 0.00015 } },
          kind: "model",
          owner: { callId: "known_call" },
          usage: { ...spent(150, 30), costUsd: 0.00015 },
        },
        type: "usage.recorded",
      },
    ]);
    const afterCompact = takeSessionUsageDelta(session);
    expect(afterCompact.delta).toMatchObject({
      costUsd: expect.closeTo(0.0002, 10),
      inputTokens: 200,
      outputTokens: 40,
    });
    expect(afterCompact.delta.byModel).toEqual({
      "model/new": { ...spent(150, 30), costUsd: expect.closeTo(0.00015, 10) },
    });
  });

  it("emits one authoritative usage.recorded fact with optional byModel and guards against inflation or prototype pollution", () => {
    const flash = { ...spent(500, 100), costUsd: 0.0005 };
    const pro = { ...spent(700, 150), costUsd: 0.0009 };
    const total = { ...spent(1200, 250), costUsd: 0.0014 };
    const byModel = {
      "deepseek/deepseek-v4-pro": pro,
      "deepseek/deepseek-v4.1-flash": flash,
    };

    const callEvent = delegatedUsageFact("call_1", { ...total, byModel });
    expect(callEvent).toEqual({
      data: {
        byModel,
        kind: "model",
        owner: { callId: "call_1" },
        usage: total,
      },
      type: "usage.recorded",
    });

    const mixedTotal = { ...spent(1500, 250), costUsd: 0.0017 };
    const mixedEvent = delegatedUsageFact("call_2", { ...mixedTotal, byModel });
    expect(mixedEvent).toEqual({
      data: {
        byModel,
        kind: "model",
        owner: { callId: "call_2" },
        usage: mixedTotal,
      },
      type: "usage.recorded",
    });

    const excessiveEvent = delegatedUsageFact("call_excess", { ...flash, byModel });
    expect(excessiveEvent).toEqual({
      data: {
        kind: "model",
        owner: { callId: "call_excess" },
        usage: flash,
      },
      type: "usage.recorded",
    });

    const floatByModel = {
      "model/a": { ...spent(200, 20), costUsd: 0.0001 + 0.0003 },
      "model/b": { ...spent(100, 10), costUsd: 0.0002 },
    };
    const floatEvent = delegatedUsageFact("call_float", {
      ...spent(300, 30),
      byModel: floatByModel,
      costUsd: 0.0006,
    });
    expect(floatEvent).toEqual({
      data: {
        byModel: floatByModel,
        kind: "model",
        owner: { callId: "call_float" },
        usage: { ...spent(300, 30), costUsd: 0.0006 },
      },
      type: "usage.recorded",
    });

    const polluted = JSON.parse(
      '{"__proto__":{"inputTokens":100,"outputTokens":10,"cacheReadTokens":0,"cacheWriteTokens":0}}',
    );
    const pollutedEvent = delegatedUsageFact("call_polluted", { ...flash, byModel: polluted });
    expect(pollutedEvent).toEqual({
      data: { kind: "model", owner: { callId: "call_polluted" }, usage: flash },
      type: "usage.recorded",
    });

    const unattributed = delegatedUsageFact("call_3", total);
    expect(unattributed).toEqual({
      data: { kind: "model", owner: { callId: "call_3" }, usage: total },
      type: "usage.recorded",
    });

    const view = sessionView(storedProjection(undefined), undefined);
    const attributedTotal = { ...total, byModel };
    const lateTransition = lateTaskSpend(view, attributedTotal);
    expect(lateTransition.events).toEqual([
      {
        data: { byModel, kind: "delegated-late", usage: total },
        type: "usage.recorded",
      },
    ]);

    const delegatedTransition = recordDelegatedUsage(view, "call_4", attributedTotal);
    expect(delegatedTransition.events).toEqual([
      {
        data: { byModel, kind: "model", owner: { callId: "call_4" }, usage: total },
        type: "usage.recorded",
      },
    ]);
  });
});
