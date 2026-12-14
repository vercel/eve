import { describe, expect, it } from "vitest";

import {
  packSerializedContext,
  packSessionState,
  unpackSerializedContext,
  unpackSessionState,
} from "#execution/session/compact-state-leaves.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import { SESSION_PROJECTION_STATE_KEY, storedProjection } from "#harness/session-machine/view.js";
import { takeSessionUsageDelta } from "#harness/session-usage.js";
import { SESSION_STATE_KEYS } from "#kernel/session-state.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import { REACTIONS_STATE_KEY } from "#shared/continuation.js";
import type { DurableSessionState } from "#execution/durable-session-store.js";

function sampleSessionState(): DurableSessionState {
  const base = initialSessionProjection();
  const projection = {
    ...base,
    view: {
      ...base.view,
      usage: {
        ...base.view.usage,
        total: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 150, outputTokens: 30 },
      },
    },
  };
  return {
    continuationToken: "",
    hasProxyInputRequests: false,
    sessionId: "wrun_test",
    version: 2,
    snapshot: {
      session: {
        continuationToken: "",
        sessionId: "wrun_test",
        compaction: {
          estimateRatio: 0.2,
          lastKnownInputTokens: 500,
          lastKnownPromptMessageCount: 10,
          measurementsByModel: {
            "eve-mock/model": { inputTokens: 500, promptMessageCount: 10 },
          },
        },
        state: {
          [SESSION_PROJECTION_STATE_KEY]: projection,
          [SESSION_STATE_KEYS.reportedSessionUsage]: {
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            inputTokens: 100,
            outputTokens: 20,
          },
          "eve.other": { kept: true },
        },
      },
    },
  };
}

describe("compact-state-leaves", () => {
  it("packs and unpacks eve.reactions.latest while preserving identity when untouched", () => {
    const plain = { "eve.sessionId": "s1" };
    expect(packSerializedContext(plain)).toBe(plain);
    expect(unpackSerializedContext(plain)).toBe(plain);

    const ctx = {
      "eve.sessionId": "s1",
      [REACTIONS_STATE_KEY]: {
        at: "2026-12-11T00:00:00.000Z",
        latest: { "*": 10, "turn.started": 9 },
        slots: { a: { digest: "d", since: 1, value: 1 } },
      },
    };
    const packed = packSerializedContext(ctx);
    expect(typeof (packed[REACTIONS_STATE_KEY] as { latest: unknown }).latest).toBe("string");
    expect((packed[REACTIONS_STATE_KEY] as { slots: unknown }).slots).toBe(
      (ctx[REACTIONS_STATE_KEY] as { slots: unknown }).slots,
    );
    const unpacked = unpackSerializedContext(packed);
    expect(unpacked).toEqual(ctx);
  });

  it("packs and unpacks sessionState leaves and restores null-prototype view dictionaries", () => {
    const state = sampleSessionState();
    const packed = packSessionState(state);
    const packedSession = packed.snapshot.session;
    expect(typeof packedSession.compaction).toBe("string");
    expect(typeof packedSession.state?.[SESSION_PROJECTION_STATE_KEY]).toBe("string");
    expect(typeof packedSession.state?.[SESSION_STATE_KEYS.reportedSessionUsage]).toBe("string");
    expect(packedSession.state?.["eve.other"]).toBe(state.snapshot.session.state?.["eve.other"]);

    const projection = storedProjection(packedSession.state);
    expect(projection.view.session.status).toBe("new");
    expect(Object.getPrototypeOf(projection.view.turns)).toBe(null);
    expect(Object.getPrototypeOf(projection.view.usage.byKind)).toBe(null);
    expect(storedProjection(packedSession.state)).toBe(projection);

    const { delta } = takeSessionUsageDelta(packedSession);
    expect(delta).toMatchObject({
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputTokens: 50,
      outputTokens: 10,
    });

    const unpacked = unpackSessionState(packed);
    expect(unpacked).toEqual(state);
    expect(Object.getPrototypeOf(storedProjection(unpacked.snapshot.session.state).view.runs)).toBe(
      null,
    );
    expect(unpackSessionState(state)).toBe(state);
  });

  it("unpacks on entry and packs on exit inside withSessionStateDelta", async () => {
    const initial = packSessionState(sampleSessionState());
    const result = await withSessionStateDelta(
      { sessionState: initial },
      async ({ sessionState }) => {
        expect(typeof sessionState.snapshot.session.compaction).toBe("object");
        expect(typeof sessionState.snapshot.session.state?.[SESSION_PROJECTION_STATE_KEY]).toBe(
          "object",
        );
        return {
          sessionState: {
            ...sessionState,
            snapshot: {
              session: {
                ...sessionState.snapshot.session,
                compaction: {
                  ...sessionState.snapshot.session.compaction!,
                  lastKnownInputTokens: 750,
                },
              },
            },
          },
        };
      },
    );
    const next = (result.stateDelta.sessionState as { kind: "value"; value: DurableSessionState })
      .value;
    expect(typeof next.snapshot.session.compaction).toBe("string");
    expect(unpackSessionState(next).snapshot.session.compaction?.lastKnownInputTokens).toBe(750);
    expect(next.snapshot.session.state?.["eve.other"]).toBe(
      initial.snapshot.session.state?.["eve.other"],
    );
  });
});
