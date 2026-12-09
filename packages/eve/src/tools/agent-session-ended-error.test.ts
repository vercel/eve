import { describe, expect, it, vi } from "vitest";

import { FatalError } from "#compiled/@workflow/errors/index.js";
import { AgentSessionEndedError } from "#public/tools/index.js";
import { NonRetryableError } from "#shared/run-errors.js";

const ended = 'Agent "reviewer" can no longer receive messages; its session ended.';

describe("AgentSessionEndedError", () => {
  it("narrows its own instances and stays fatal to Workflow", () => {
    const error = new AgentSessionEndedError(ended);

    expect(AgentSessionEndedError.is(error)).toBe(true);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("AgentSessionEndedError");
    expect(error.message).toBe(ended);
    expect(FatalError.is(error)).toBe(true);
  });

  it("narrows an instance from another copy of the module", async () => {
    vi.resetModules();
    const copy = await import("#tools/agent-session-ended-error.js");
    const error = new copy.AgentSessionEndedError(ended);

    expect(copy.AgentSessionEndedError).not.toBe(AgentSessionEndedError);
    expect(error).not.toBeInstanceOf(AgentSessionEndedError);
    expect(AgentSessionEndedError.is(error)).toBe(true);
  });

  it.each([
    ["a NonRetryableError", new NonRetryableError(ended)],
    ["a Workflow FatalError", new FatalError(ended)],
    ["an unrelated error", new Error(ended)],
    [
      "an error that only borrows the name",
      Object.assign(new Error(ended), { name: "AgentSessionEndedError" }),
    ],
    ["a non-error value", ended],
    ["null", null],
  ])("does not narrow %s", (_case, error) => {
    expect(AgentSessionEndedError.is(error)).toBe(false);
  });
});
