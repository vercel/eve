import { describe, expect, it } from "vitest";

import { turnCapabilities } from "#context/session-schedule.js";

describe("turnCapabilities", () => {
  const attended = { requestInput: true };

  it("keeps the session's capabilities in a turn that a person or a static schedule starts", () => {
    expect(turnCapabilities(attended, undefined)).toEqual(attended);
    expect(turnCapabilities(attended, { definition: "weekly-report" })).toEqual(attended);
  });

  it("keeps a session that can't ask a person unable to ask in every turn", () => {
    expect(turnCapabilities({ requestInput: false }, undefined)).toEqual({ requestInput: false });
    expect(turnCapabilities(undefined, undefined)).toEqual({ requestInput: false });
  });

  it("removes the input capability in a turn that a dynamic schedule occurrence starts", () => {
    expect(
      turnCapabilities(attended, { definition: "workflows", instance: "daily-summary" }),
    ).toEqual({ requestInput: false });
  });
});
