import { describe, expect, it } from "vitest";

import { turnCapabilities } from "#context/session-schedule.js";

describe("turnCapabilities", () => {
  const attended = { requestInput: true };

  it("keeps the session's capabilities in a turn that a person or a static schedule starts", () => {
    expect(turnCapabilities(attended, undefined)).toBe(attended);
    expect(turnCapabilities(attended, { definition: "weekly-report" })).toBe(attended);
  });

  it("removes the input capability in a turn that a dynamic schedule occurrence starts", () => {
    expect(
      turnCapabilities(attended, { definition: "workflows", instance: "daily-summary" }),
    ).toEqual({ requestInput: false });
  });
});
