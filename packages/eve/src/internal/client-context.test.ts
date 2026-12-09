import { describe, expect, it } from "vitest";

import {
  attachClientContext,
  hasEphemeralClientContext,
  hasWakingTurnInput,
  omitClientContext,
  preserveClientContext,
  readClientContext,
} from "#internal/client-context.js";

describe("ephemeral client context", () => {
  it("treats clientContext-only inputs as non-waking", () => {
    const ephemeral = attachClientContext({}, ["background status"]);
    expect(hasEphemeralClientContext(ephemeral)).toBe(true);
    expect(hasWakingTurnInput(ephemeral)).toBe(false);
    expect(readClientContext(omitClientContext(ephemeral))).toBeUndefined();
  });

  it("identifies waking turn inputs independently of clientContext", () => {
    expect(hasWakingTurnInput(undefined)).toBe(false);
    expect(hasWakingTurnInput({})).toBe(false);
    expect(hasWakingTurnInput({ context: [] })).toBe(false);
    expect(hasWakingTurnInput({ message: "hi" })).toBe(true);
    expect(hasWakingTurnInput({ context: ["note"] })).toBe(true);
    expect(hasWakingTurnInput({ outputSchema: { type: "object" } })).toBe(true);
    expect(hasWakingTurnInput({ runtimeActionResults: [{}] })).toBe(true);
  });

  it("preserves source clientContext while replacing any stale target context", () => {
    const target = attachClientContext({ message: "hello" }, ["stale"]);
    const source = attachClientContext({}, ["fresh"]);
    const preserved = preserveClientContext(target, source);
    expect(preserved.message).toBe("hello");
    expect(readClientContext(preserved)).toEqual(["fresh"]);

    const cleared = preserveClientContext(target, {});
    expect(hasEphemeralClientContext(cleared)).toBe(false);
  });
});
