import { describe, expect, it } from "vitest";

import type { PendingDelivery } from "#hosts/fenced/session-record.js";
import { idleCoalesceCount, MAX_IDLE_COALESCE_INPUTS } from "./idle-coalescing.js";

const alice = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "user",
};
const bob = { attributes: {}, authenticator: "test", principalId: "bob", principalType: "user" };

const queued = (deliveryId: string, extra: Partial<PendingDelivery> = {}): PendingDelivery => ({
  auth: alice,
  deliveryId,
  deliveries: [{ deliveryId, parts: [] }],
  message: "msg",
  turnPolicy: "queue",
  ...extra,
});

const noTaken = new Set<string>();

describe("idleCoalesceCount", () => {
  it("counts a contiguous run for one known principal up to the bound", () => {
    expect(idleCoalesceCount([queued("a"), queued("b")], noTaken)).toBe(2);
    const many = Array.from({ length: 20 }, (_, index) => queued(`d${index}`));
    expect(idleCoalesceCount(many, noTaken)).toBe(MAX_IDLE_COALESCE_INPUTS);
  });

  it("stops at a different or anonymous principal", () => {
    expect(idleCoalesceCount([queued("a"), queued("b", { auth: bob })], noTaken)).toBe(1);
    expect(idleCoalesceCount([queued("a"), queued("b", { auth: null })], noTaken)).toBe(1);
  });

  it("stops at non-queue, answers, action results, callbacks, or channel-bound entries", () => {
    expect(idleCoalesceCount([queued("a"), queued("b", { turnPolicy: "steer" })], noTaken)).toBe(1);
    expect(
      idleCoalesceCount(
        [
          queued("a"),
          queued("b", {
            answers: [{ deliveryId: "a", interactionId: "i1", responseId: "r", text: "yes" }],
          }),
        ],
        noTaken,
      ),
    ).toBe(1);
    expect(
      idleCoalesceCount(
        [queued("a"), queued("b", { runtimeActionResults: [{ type: "x" } as never] })],
        noTaken,
      ),
    ).toBe(1);
    expect(
      idleCoalesceCount(
        [
          queued("a"),
          queued("b", {
            authorizationCallbacks: [
              {
                attemptId: "a",
                callback: { method: "GET", params: { code: "ok" } },
                connectionName: "github",
              },
            ],
          }),
        ],
        noTaken,
      ),
    ).toBe(1);
    expect(
      idleCoalesceCount(
        [queued("a"), queued("b", { channelMeta: { channelKey: "web" } })],
        noTaken,
      ),
    ).toBe(1);
  });

  it("stops at a taken entry", () => {
    expect(idleCoalesceCount([queued("a"), queued("b")], new Set(["b"]))).toBe(1);
  });
});
