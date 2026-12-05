import { describe, expect, it } from "vitest";

import { handedOnBy } from "#execution/session/handed-on.js";

describe("handedOnBy", () => {
  it("returns empty when nothing was handed on (including structurally equal cloned payloads)", () => {
    const delivery = {
      payloads: [{ text: "hi" }],
      deliveryMetadata: [{ deliveryId: "d1", payloadIndex: 0 }],
    } as never;
    const clonedRemainder = {
      payloads: [{ text: "hi" }],
      deliveryMetadata: [{ deliveryId: "d1", payloadIndex: 0 }],
    } as never;
    expect(handedOnBy(delivery, delivery)).toEqual([]);
    expect(handedOnBy(delivery, clonedRemainder)).toEqual([]);
  });

  it("records whole and partial hand-ons", () => {
    const p0 = { text: "child-only" };
    const p1 = { text: "shared", extra: 1 };
    const p1Rest = { text: "remainder" };
    const delivery = {
      payloads: [p0, p1],
      deliveryMetadata: [
        { deliveryId: "d0", payloadIndex: 0 },
        { deliveryId: "d1", payloadIndex: 1 },
      ],
    } as never;
    const remainder = {
      payloads: [p1Rest],
      deliveryMetadata: [{ deliveryId: "d1", payloadIndex: 0 }],
    } as never;

    expect(handedOnBy(delivery, remainder)).toEqual([
      { deliveryId: "d0" },
      { deliveryId: "d1", rest: p1Rest },
    ]);
  });
});
