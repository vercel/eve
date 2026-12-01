import { describe, expect, it } from "vitest";

import { deliveriesReadBy, openAfter, openedBy } from "#execution/session/open-turn.js";

describe("open-turn", () => {
  it("opens on a first delivery and clears when absent", () => {
    expect(openedBy(undefined)).toBeUndefined();
    const delivery = {
      payloads: [{ text: "hello" }],
      deliveryMetadata: [{ deliveryId: "del-1", payloadIndex: 0 }],
    } as never;
    const open = openedBy(delivery);
    expect(open).toEqual({ at: "step", input: { delivery } });
    expect(deliveriesReadBy(open)).toEqual(["del-1"]);
  });

  it("maps continue and paused results to the next OpenTurn and clears on terminal actions", () => {
    expect(openAfter({ action: "continue" } as never)).toEqual({ at: "step" });
    expect(
      openAfter({
        action: "paused",
        on: "interaction",
        attemptIds: ["att-1"],
        requestIds: ["req-1"],
        extra: "ignored",
      } as never),
    ).toEqual({
      at: "pause",
      pause: { on: "interaction", attemptIds: ["att-1"], requestIds: ["req-1"] },
    });
    expect(openAfter({ action: "completed" } as never)).toBeUndefined();
  });

  it("extracts delivery IDs from cancel controls", () => {
    expect(
      deliveriesReadBy({
        at: "cancel",
        report: true,
        control: { deliveryId: "ctrl-1", kind: "cancel" } as never,
      }),
    ).toEqual(["ctrl-1"]);
  });
});
