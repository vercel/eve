import { beforeEach, describe, expect, it, vi } from "vitest";

import { toolStubPlaybackWorkflow, type StubRequest } from "./workflow.js";

const {
  claimHookOwnershipMock,
  createHookMock,
  disposeHookMock,
  failStubSessionStepMock,
  publishStubFailureStepMock,
  publishStubResultStepMock,
} = vi.hoisted(() => ({
  claimHookOwnershipMock: vi.fn(),
  createHookMock: vi.fn(),
  disposeHookMock: vi.fn(),
  failStubSessionStepMock: vi.fn(),
  publishStubFailureStepMock: vi.fn(),
  publishStubResultStepMock: vi.fn(),
}));

vi.mock("#compiled/@workflow/core/index.js", () => ({
  createHook: (...args: unknown[]) => createHookMock(...args),
}));

vi.mock("#hosts/workflow/runtime/hook-ownership.js", () => ({
  claimHookOwnership: (...args: unknown[]) => claimHookOwnershipMock(...args),
  disposeHook: (...args: unknown[]) => disposeHookMock(...args),
}));

vi.mock("#hosts/workflow/tool-stubs/steps.js", () => ({
  failStubSessionStep: (...args: unknown[]) => failStubSessionStepMock(...args),
  publishStubFailureStep: (...args: unknown[]) => publishStubFailureStepMock(...args),
  publishStubResultStep: (...args: unknown[]) => publishStubResultStepMock(...args),
}));

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createBufferedHook(requests: readonly StubRequest[], holdOpen?: Promise<void>) {
  return {
    token: "stub-token",
    dispose: vi.fn(),
    async *[Symbol.asyncIterator]() {
      for (const request of requests) yield request;
      if (holdOpen !== undefined) await holdOpen;
    },
  };
}

describe("toolStubPlaybackWorkflow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    claimHookOwnershipMock.mockResolvedValue(undefined);
    disposeHookMock.mockResolvedValue(undefined);
    failStubSessionStepMock.mockResolvedValue(undefined);
    publishStubFailureStepMock.mockResolvedValue(undefined);
    publishStubResultStepMock.mockResolvedValue(undefined);
  });

  it("dispatches buffered concurrent stub calls in parallel without blocking on earlier publishes", async () => {
    const firstPublish = deferred();
    const secondPublish = deferred();
    const releaseHook = deferred();
    const published: Array<{ callId: string; position?: number; matchedRuleId?: string }> = [];

    publishStubResultStepMock.mockImplementation((input) => {
      published.push({
        callId: input.callId,
        position: input.result.kind === "stub" ? input.result.position : undefined,
        matchedRuleId: input.matchedRuleId,
      });
      return published.length === 1 ? firstPublish.promise : secondPublish.promise;
    });

    const hook = createBufferedHook(
      [
        { kind: "call", call: { callId: "c1", tool: "fanout", input: {} } },
        { kind: "call", call: { callId: "c2", tool: "fanout", input: {} } },
      ],
      releaseHook.promise,
    );
    createHookMock.mockReturnValue(hook);

    const run = toolStubPlaybackWorkflow({
      sessionId: "sess_1",
      token: "stub-token",
      rules: [{ id: "fanout", tool: "fanout", outcomes: [{ response: 0 }, { response: 1 }] }],
    });

    await vi.waitFor(() => {
      expect(published).toHaveLength(2);
    });
    expect(published).toEqual([
      { callId: "c1", position: 0, matchedRuleId: "fanout" },
      { callId: "c2", position: 1, matchedRuleId: undefined },
    ]);

    firstPublish.resolve();
    secondPublish.resolve();
    releaseHook.resolve();
    await run;
    expect(disposeHookMock).toHaveBeenCalledWith(hook);
  });

  it("fails the session when a concurrent publish step rejects", async () => {
    const hold = deferred();
    publishStubResultStepMock.mockRejectedValueOnce(new Error("stream write failed"));
    const hook = createBufferedHook(
      [{ kind: "call", call: { callId: "c1", tool: "fanout", input: {} } }],
      hold.promise,
    );
    createHookMock.mockReturnValue(hook);

    await toolStubPlaybackWorkflow({
      sessionId: "sess_2",
      token: "stub-token",
      rules: [{ id: "fanout", tool: "fanout", outcome: { response: 0 } }],
    });

    expect(publishStubFailureStepMock).toHaveBeenCalledWith({
      sessionId: "sess_2",
      error: "Tool stub playback failed.",
    });
    expect(failStubSessionStepMock).toHaveBeenCalledWith("sess_2");
    expect(disposeHookMock).toHaveBeenCalledWith(hook);
  });
});
