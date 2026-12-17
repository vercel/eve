import { describe, expect, it } from "vitest";

import type { SessionAuthContext } from "#shared/session-types.js";
import {
  DEFAULT_ORIGIN_MAX_HOPS,
  originHopLimitReached,
  readSessionOrigin,
  sessionOriginAttributes,
} from "#shared/session-origin.js";

function authWith(
  attributes: SessionAuthContext["attributes"],
  principalId = "agent-b",
): SessionAuthContext {
  return { attributes, authenticator: "board", principalId, principalType: "agent" };
}

describe("session origin", () => {
  it("round-trips through the writer and reader", () => {
    const origin = { principal: "person-1", kind: "person", hops: 3 } as const;
    expect(sessionOriginAttributes(origin)).toEqual({
      origin_principal: "person-1",
      origin_principal_kind: "person",
      origin_hops: "3",
    });
    expect(readSessionOrigin(authWith(sessionOriginAttributes(origin)))).toEqual(origin);
  });

  it("keeps the origin distinct from the current caller", () => {
    const auth = authWith(
      sessionOriginAttributes({ principal: "person-1", kind: "person", hops: 1 }),
      "agent-b",
    );
    expect(readSessionOrigin(auth)?.principal).toBe("person-1");
    expect(auth.principalId).toBe("agent-b");
  });

  it("returns null without an origin principal", () => {
    expect(readSessionOrigin(null)).toBeNull();
    expect(readSessionOrigin(authWith({}))).toBeNull();
    expect(readSessionOrigin(authWith({ origin_principal: "" }))).toBeNull();
    expect(readSessionOrigin(authWith({ origin_principal: ["a", "b"] }))).toBeNull();
  });

  it("reads an unrecognized kind as unknown", () => {
    expect(
      readSessionOrigin(
        authWith({ origin_principal: "p", origin_principal_kind: "robot", origin_hops: "2" }),
      ),
    ).toEqual({ principal: "p", kind: "unknown", hops: 2 });
  });

  it("fails closed on an origin principal with no hop count", () => {
    const auth = authWith({ origin_principal: "p", origin_principal_kind: "agent" });
    expect(readSessionOrigin(auth)?.hops).toBe(Number.POSITIVE_INFINITY);
    expect(originHopLimitReached(auth)).toBe(true);
  });

  it.each(["-1", "1.5", "NaN", "abc", "", "1e3", " 2", "99999999999999999999"])(
    "fails closed on the invalid hop count %j",
    (hops) => {
      const auth = authWith({ origin_principal: "p", origin_hops: hops });
      expect(readSessionOrigin(auth)?.hops).toBe(Number.POSITIVE_INFINITY);
      expect(originHopLimitReached(auth)).toBe(true);
    },
  );

  it("fails closed on an array hop count even without an origin principal", () => {
    const auth = authWith({ origin_hops: ["1"] });
    expect(readSessionOrigin(auth)).toBeNull();
    expect(originHopLimitReached(auth)).toBe(true);
  });

  it("rejects invalid origins in the writer", () => {
    for (const hops of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => sessionOriginAttributes({ principal: "p", kind: "agent", hops })).toThrow(
        RangeError,
      );
    }
    expect(() => sessionOriginAttributes({ principal: "", kind: "agent", hops: 0 })).toThrow(
      RangeError,
    );
  });

  it("applies the limit at the default and at an override", () => {
    const at = (hops: number) =>
      authWith(sessionOriginAttributes({ principal: "p", kind: "agent", hops }));
    expect(originHopLimitReached(at(DEFAULT_ORIGIN_MAX_HOPS - 1))).toBe(false);
    expect(originHopLimitReached(at(DEFAULT_ORIGIN_MAX_HOPS))).toBe(true);
    expect(originHopLimitReached(at(2), 3)).toBe(false);
    expect(originHopLimitReached(at(3), 3)).toBe(true);
    expect(originHopLimitReached(at(9), 20)).toBe(false);
  });

  it("does not affect an auth without origin attributes", () => {
    expect(originHopLimitReached(authWith({}))).toBe(false);
    expect(originHopLimitReached(authWith({}), 0)).toBe(false);
    expect(originHopLimitReached(null)).toBe(false);
  });
});
