import { describe, expect, it } from "vitest";

import {
  PERSON_DENIED_MESSAGE,
  resolveApprovalOutcome,
  TOOL_EXECUTION_DENIED_MESSAGE,
  unavailableToolMessage,
} from "#harness/approval-outcome.js";

describe("resolveApprovalOutcome", () => {
  it.each(["cancel", "deny"])("keeps the note sent with a %s as the denial reason", (optionId) => {
    expect(
      resolveApprovalOutcome({
        optionId,
        text: "  only the three-pack, with a $50 minimum ",
      }),
    ).toEqual({
      approved: false,
      reason: `${PERSON_DENIED_MESSAGE} The person who denied it wrote: "only the three-pack, with a $50 minimum"`,
      status: "denied",
    });
  });

  it.each([undefined, "", "   "])("says a person denied it when the note is %j", (text) => {
    expect(resolveApprovalOutcome({ optionId: "cancel", text })).toEqual({
      approved: false,
      reason: "The person asked to approve this call declined it, so it did not run.",
      status: "denied",
    });
  });

  it("tells a person's denial apart from a denial no person made", () => {
    expect(resolveApprovalOutcome({ optionId: "deny" }).reason).not.toBe(
      TOOL_EXECUTION_DENIED_MESSAGE,
    );
  });
});

describe("unavailableToolMessage", () => {
  it("points at eve__search only for an agent that has it", () => {
    expect(unavailableToolMessage("deploy", true)).toBe(
      'The tool "deploy" is no longer available, so the call didn\'t run. If the task still needs it, find an available tool with eve__search and make a new call.',
    );
    expect(unavailableToolMessage("deploy", false)).toBe(
      'The tool "deploy" is no longer available, so the call didn\'t run. If the task still needs it, make a new call with an available tool.',
    );
  });
});
