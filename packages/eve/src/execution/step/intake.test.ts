import { describe, expect, it, vi } from "vitest";

import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import { settleRuntimeWork } from "#execution/step/intake.js";
import type { HarnessSession, HarnessStepInput } from "#harness/types.js";

describe("settleRuntimeWork", () => {
  it("records what a call's agent spent after nothing waits on the call any more", async () => {
    const publish = vi.fn(async () => {});
    const session = { state: undefined } as Partial<HarnessSession> as HarnessSession;
    const store = { publish, session: () => session } as Partial<SessionStore> as SessionStore;
    const runtime = {} as Partial<StepRuntime> as StepRuntime;
    const spent = { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 90, outputTokens: 9 };
    const input = {
      delegatedUsage: { "call-1": spent },
      message: "Next?",
    } as HarnessStepInput;

    const settled = await settleRuntimeWork(runtime, store, input);

    expect(publish).toHaveBeenCalledWith([
      { data: { kind: "delegated-late", usage: spent }, type: "usage.recorded" },
    ]);
    expect(settled).toEqual({ endsTurn: false, input: { message: "Next?" }, waited: false });
  });
});
