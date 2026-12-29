import { describe, expect, it } from "vitest";

import {
  NO_CANCEL,
  planActorSlice,
  projectActorCheckpoint,
  type ActorDriveState,
} from "#hosts/fenced/actor-shared.js";
import {
  createInitialSessionRecord,
  type PendingDelivery,
  type SessionRecord,
} from "#hosts/fenced/session-record.js";
import type { HarnessSession } from "#harness/types.js";

const ALICE = {
  attributes: {},
  authenticator: "test",
  issuer: "https://idp.example",
  principalId: "alice",
  principalType: "user" as const,
};

function makeState(pendingInputs: readonly PendingDelivery[]): {
  readonly session: HarnessSession;
  readonly state: ActorDriveState;
} {
  const base = createInitialSessionRecord("s-coalesce", 1_000);
  const record: SessionRecord = {
    ...base,
    pendingInputs,
  };
  const session: HarnessSession = {
    compaction: base.compaction,
    continuationToken: "tok-coalesce",
    history: [],
    sessionId: record.sessionId,
    state: record.state,
  };
  const state: ActorDriveState = {
    fence: 1,
    knownInputs: new Set(),
    local: {
      cancelling: NO_CANCEL,
      claims: 1,
      controls: [],
      driving: 1,
      fence: 1,
      waiters: new Map(),
    },
    record,
    settledOf: new Map(),
    takenIds: new Set(),
    turnOf: new Map(),
  };
  return { session, state };
}

describe("actor-shared queued message coalescing", () => {
  it("merges userStatePatch, channelMeta, clientContext, and records all coalesced idempotencyKeys", () => {
    const first: PendingDelivery = {
      auth: ALICE,
      channelMeta: {
        channelKey: "slack",
        continuationToken: "slack:C1:T1",
        statePatch: { cursor: "1", thread: "T1" },
      },
      clientContext: ["ctx-1"],
      deliveries: [{ deliveryId: "d-1", parts: [{ kind: "text", text: "First" }] }],
      deliveryId: "d-1",
      idempotencyKey: "idem-1",
      inputText: "First",
      message: "First",
      userStatePatch: { a: 1, shared: "first" },
    };
    const second: PendingDelivery = {
      auth: ALICE,
      channelMeta: {
        channelKey: "slack",
        continuationToken: "slack:C1:T2",
        statePatch: { cursor: "2", latest: true },
      },
      clientContext: ["ctx-2"],
      deliveries: [{ deliveryId: "d-2", parts: [{ kind: "text", text: "Second" }] }],
      deliveryId: "d-2",
      idempotencyKey: "idem-2",
      inputText: "Second",
      message: "Second",
      userStatePatch: { b: 2, shared: "second" },
    };

    const { session, state } = makeState([first, second]);
    planActorSlice(state, session, 10);

    expect(state.taken?.message).toBe("First\n\nSecond");
    expect(state.taken?.inputText).toBe("First\n\nSecond");
    expect(state.taken?.clientContext).toEqual(["ctx-1", "ctx-2"]);
    expect(state.taken?.userStatePatch).toEqual({ a: 1, b: 2, shared: "second" });
    expect(state.taken?.channelMeta).toEqual({
      channelKey: "slack",
      continuationToken: "slack:C1:T2",
      statePatch: { cursor: "2", latest: true, thread: "T1" },
    });
    expect(state.taken?.deliveries?.map((entry) => entry.deliveryId)).toEqual(["d-1", "d-2"]);

    const checkpoint = projectActorCheckpoint(state.record, {
      hasControls: false,
      historyChunkIds: [],
      leaseMs: 30_000,
      now: 2_000,
      ownerId: "owner-1",
      runnable: false,
      snapshot: { serializedContext: {}, session },
      taken: state.taken,
    });
    expect(checkpoint.pendingInputs).toEqual([]);
    expect(checkpoint.deliveredIds).toEqual(
      expect.arrayContaining(["d-1", "d-2", "ik:idem-1", "ik:idem-2"]),
    );
  });

  it("stops coalescing when a later queued message targets a different channelKey or carries outputSchema", () => {
    const first: PendingDelivery = {
      auth: ALICE,
      channelMeta: { channelKey: "slack", statePatch: { a: 1 } },
      deliveries: [{ deliveryId: "d-1", parts: [{ kind: "text", text: "First" }] }],
      deliveryId: "d-1",
      idempotencyKey: "idem-1",
      message: "First",
    };
    const otherChannel: PendingDelivery = {
      auth: ALICE,
      channelMeta: { channelKey: "web", statePatch: { b: 2 } },
      deliveries: [{ deliveryId: "d-2", parts: [{ kind: "text", text: "Second" }] }],
      deliveryId: "d-2",
      idempotencyKey: "idem-2",
      message: "Second",
    };
    const structured: PendingDelivery = {
      auth: ALICE,
      deliveries: [{ deliveryId: "d-3", parts: [{ kind: "text", text: "Third" }] }],
      deliveryId: "d-3",
      message: "Third",
      outputSchema: { type: "object" },
    };

    const mismatch = makeState([first, otherChannel]);
    planActorSlice(mismatch.state, mismatch.session, 10);
    expect(mismatch.state.taken?.deliveryId).toBe("d-1");
    expect(mismatch.state.taken?.deliveries?.map((entry) => entry.deliveryId)).toEqual(["d-1"]);

    const withSchema = makeState([first, structured]);
    planActorSlice(withSchema.state, withSchema.session, 10);
    expect(withSchema.state.taken?.deliveryId).toBe("d-1");
    expect(withSchema.state.taken?.deliveries?.map((entry) => entry.deliveryId)).toEqual(["d-1"]);
  });

  it("composes deleted userState keys across coalesced deliveries without clobbering earlier deletions or resurrected keys", () => {
    const DELETED = "eve.runtime.deletedUserStateKeys";
    const msg = (
      id: string,
      userStatePatch: Readonly<Record<string, unknown>>,
    ): PendingDelivery => ({
      auth: ALICE,
      deliveries: [{ deliveryId: id, parts: [{ kind: "text", text: id }] }],
      deliveryId: id,
      message: id,
      userStatePatch,
    });

    const unionCase = makeState([
      msg("d-del-a", { [DELETED]: ["a"] }),
      msg("d-del-b", { [DELETED]: ["b"] }),
    ]);
    planActorSlice(unionCase.state, unionCase.session, 10);
    expect(unionCase.state.taken?.userStatePatch).toEqual({ [DELETED]: ["a", "b"] });

    const resurrectCase = makeState([
      msg("d-del-a", { [DELETED]: ["a"] }),
      msg("d-set-a", { a: 2 }),
    ]);
    planActorSlice(resurrectCase.state, resurrectCase.session, 10);
    expect(resurrectCase.state.taken?.userStatePatch).toEqual({ a: 2 });

    const overwriteWithDeleteCase = makeState([
      msg("d-set-a", { a: 1 }),
      msg("d-del-a", { [DELETED]: ["a"] }),
    ]);
    planActorSlice(overwriteWithDeleteCase.state, overwriteWithDeleteCase.session, 10);
    expect(overwriteWithDeleteCase.state.taken?.userStatePatch).toEqual({ [DELETED]: ["a"] });
  });
});
