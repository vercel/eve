import { describe, expect, it } from "vitest";
import { ContextContainer } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import { clearLive, forgetSessionLive, readLive, writeLive } from "#definitions/cached-slot.js";

const SLOT = { digest: "example", live: true as const, since: 0, value: null };

function sessionContext(id: string): ContextContainer {
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, id);
  return ctx;
}

describe("live definition state", () => {
  it("refuses to cache live code without a session owner", () => {
    const ctx = new ContextContainer();
    expect(() => writeLive(ctx, "tool:example", SLOT, () => "Alice")).toThrow(
      "Reaction state requires a session ID",
    );
  });

  it("does not evict active sessions when readLive or clearLive touches unknown sessions", () => {
    const active = sessionContext("active-session-live-test");
    const live = { name: "lookup" };
    writeLive(active, "tool:example", SLOT, live);
    try {
      for (let index = 0; index < 1_100; index += 1) {
        const absent = sessionContext(`absent-session-${index}`);
        expect(readLive(absent, "tool:example", SLOT)).toBeUndefined();
        clearLive(absent, "tool:example");
      }
      expect(readLive(active, "tool:example", SLOT)).toEqual({ live });
    } finally {
      forgetSessionLive("active-session-live-test");
    }
  });
});
