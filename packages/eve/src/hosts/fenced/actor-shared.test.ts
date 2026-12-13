import { describe, expect, it } from "vitest";

import type { SessionAuthContext } from "#context/keys.js";
import {
  coalesceIdlePrefix,
  deliveryIdsOf,
  MAX_COALESCED_IDLE_INPUTS,
} from "#hosts/fenced/actor-shared.js";
import type { PendingDelivery } from "#hosts/fenced/session-record.js";

const alice: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "user",
};

const pending = (deliveryId: string, message: string): PendingDelivery => ({
  auth: alice,
  deliveryId,
  deliveries: [{ deliveryId, parts: [] }],
  message,
  turnPolicy: "queue",
});

describe("coalesceIdlePrefix", () => {
  it("merges only the selected bounded prefix and keeps every delivery id", () => {
    const merged = coalesceIdlePrefix(
      [pending("one", "first"), pending("two", "second"), pending("three", "third")],
      2,
    );
    expect(merged?.deliveryId).toBe("one");
    expect(merged?.message).toBe("first\n\nsecond");
    expect(deliveryIdsOf(merged)).toEqual(["one", "two"]);
  });

  it("takes a single entry alone", () => {
    expect(coalesceIdlePrefix([pending("one", "first")], 1)).toBeUndefined();
    expect(coalesceIdlePrefix([pending("one", "first")], 0)).toBeUndefined();
    expect(coalesceIdlePrefix([], 3)).toBeUndefined();
  });

  it("clamps a selection longer than the queue", () => {
    const merged = coalesceIdlePrefix([pending("one", "first"), pending("two", "second")], 99);
    expect(deliveryIdsOf(merged)).toEqual(["one", "two"]);
  });

  it("stops before an entry whose primary id is missing or absent from deliveries", () => {
    expect(
      coalesceIdlePrefix(
        [pending("one", "first"), { ...pending("two", "second"), deliveries: undefined }],
        2,
      ),
    ).toBeUndefined();
    expect(
      coalesceIdlePrefix(
        [
          pending("one", "first"),
          { ...pending("two", "second"), deliveries: undefined, deliveryId: undefined },
        ],
        2,
      ),
    ).toBeUndefined();
  });

  it("bounds coalescing to MAX_COALESCED_IDLE_INPUTS and preserves merged clientContext without stale inputText", () => {
    const many = Array.from({ length: MAX_COALESCED_IDLE_INPUTS + 4 }, (_, i) =>
      pending(`d${i}`, `msg ${i}`),
    );
    expect(deliveryIdsOf(coalesceIdlePrefix(many, 99))).toHaveLength(MAX_COALESCED_IDLE_INPUTS);

    const merged = coalesceIdlePrefix(
      [
        { ...pending("one", "first"), clientContext: ["ctx-a"], inputText: "first" },
        { ...pending("two", "second"), clientContext: ["ctx-b"], inputText: "second" },
      ],
      2,
    );
    expect(merged?.clientContext).toEqual(["ctx-a", "ctx-b"]);
    expect(merged?.inputText).toBeUndefined();
  });
});
