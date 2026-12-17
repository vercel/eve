import { describe, expect, it, vi } from "vitest";

import { withOriginHopLimit } from "#channel/origin-hop-limit.js";
import type { Runtime, SessionAuthContext, SessionCommand } from "#channel/types.js";
import { setLogRecordSubscriber, type LogRecord } from "#context/logging.js";
import { sessionOriginAttributes, SessionOriginHopLimitError } from "#shared/session-origin.js";

function createRuntime(): Runtime {
  return {
    createSession: vi.fn().mockResolvedValue({ sessionId: "sess_1" }),
    dispatchContinuation: vi.fn().mockResolvedValue({ sessionId: "sess_1", status: "accepted" }),
    dispatchSession: vi.fn().mockResolvedValue({ sessionId: "sess_1", status: "accepted" }),
    getEventStream: vi.fn(),
    getLineStream: vi.fn(),
    getStreamTailIndex: vi.fn(),
    resolveContinuation: vi.fn(),
  };
}

function auth(hops?: number, principalId = "agent-b"): SessionAuthContext {
  return {
    attributes:
      hops === undefined
        ? {}
        : sessionOriginAttributes({ principal: "person-1", kind: "person", hops }),
    authenticator: "board",
    principalId,
    principalType: "agent",
  };
}

const send = (caller: SessionAuthContext | null): SessionCommand => ({
  kind: "send",
  auth: caller,
  payload: { message: "wake" },
});

function wakeCalls(runtime: Runtime, caller: SessionAuthContext | null) {
  return {
    createSession: () =>
      runtime.createSession({ auth: caller, input: { message: "wake" } } as never),
    dispatchContinuation: () =>
      runtime.dispatchContinuation({ command: send(caller), continuationToken: "board:thread" }),
    successor: () =>
      runtime.dispatchContinuation({
        command: send(null),
        continuationToken: "board:thread",
        successor: { auth: caller, input: { message: "wake" } } as never,
      }),
    dispatchSession: () => runtime.dispatchSession({ command: send(caller), sessionId: "sess_1" }),
  };
}

async function captureLogs(run: () => Promise<unknown>): Promise<readonly LogRecord[]> {
  const records: LogRecord[] = [];
  setLogRecordSubscriber((record) => records.push(record));
  try {
    await run().catch(() => undefined);
  } finally {
    setLogRecordSubscriber(undefined);
  }
  return records;
}

const WAKES = ["createSession", "dispatchContinuation", "successor", "dispatchSession"] as const;

describe("withOriginHopLimit", () => {
  it.each(WAKES)("passes a %s wake one hop below the default limit unchanged", async (wake) => {
    const inner = createRuntime();
    const caller = auth(7, "someone-else");
    await wakeCalls(withOriginHopLimit(inner), caller)[wake]();
    const call: unknown[] = [
      ...vi.mocked(inner.createSession).mock.calls,
      ...vi.mocked(inner.dispatchContinuation).mock.calls,
      ...vi.mocked(inner.dispatchSession).mock.calls,
    ];
    expect(call).toHaveLength(1);
    expect(JSON.stringify(call[0])).toContain("someone-else");
  });

  it.each(WAKES)(
    "drops a %s wake at the default limit with one warning and no delegation",
    async (wake) => {
      const inner = createRuntime();
      const runtime = withOriginHopLimit(inner);
      await expect(wakeCalls(runtime, auth(8))[wake]()).rejects.toBeInstanceOf(
        SessionOriginHopLimitError,
      );
      const records = await captureLogs(() => wakeCalls(runtime, auth(8))[wake]());
      expect(inner.createSession).not.toHaveBeenCalled();
      expect(inner.dispatchContinuation).not.toHaveBeenCalled();
      expect(inner.dispatchSession).not.toHaveBeenCalled();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        level: "warn",
        namespace: "channel.runtime",
        message: "origin hop limit reached; wake dropped",
        fields: {
          maxOriginHops: 8,
          originHops: 8,
          originKind: "person",
          originPrincipal: "person-1",
          principalId: "agent-b",
        },
      });
    },
  );

  it("honors a lower and a higher limit", async () => {
    const lower = createRuntime();
    await expect(
      wakeCalls(withOriginHopLimit(lower, 2), auth(2)).dispatchSession(),
    ).rejects.toBeInstanceOf(SessionOriginHopLimitError);
    await wakeCalls(withOriginHopLimit(lower, 2), auth(1)).dispatchSession();
    expect(lower.dispatchSession).toHaveBeenCalledTimes(1);

    const higher = createRuntime();
    await wakeCalls(withOriginHopLimit(higher, 20), auth(8)).createSession();
    expect(higher.createSession).toHaveBeenCalledTimes(1);
    await expect(
      wakeCalls(withOriginHopLimit(higher, 20), auth(20)).createSession(),
    ).rejects.toBeInstanceOf(SessionOriginHopLimitError);
  });

  it("never drops control commands, even from an exhausted origin", async () => {
    const inner = createRuntime();
    const runtime = withOriginHopLimit(inner);
    const exhausted = auth(99);
    const controls: SessionCommand[] = [
      { kind: "cancel", auth: exhausted, deliveryId: "d1" },
      { kind: "clear", auth: exhausted, deliveryId: "d2" },
      { kind: "compact", auth: exhausted, deliveryId: "d3" },
      { kind: "reset", auth: exhausted, deliveryId: "d4" },
      { kind: "prewarm" },
    ];
    for (const command of controls) {
      await runtime.dispatchSession({ command, sessionId: "sess_1" });
      await runtime.dispatchContinuation({ command, continuationToken: "board:thread" });
    }
    expect(inner.dispatchSession).toHaveBeenCalledTimes(controls.length);
    expect(inner.dispatchContinuation).toHaveBeenCalledTimes(controls.length);
  });

  it("does not affect an auth without origin attributes", async () => {
    const inner = createRuntime();
    const runtime = withOriginHopLimit(inner, 1);
    await wakeCalls(runtime, auth()).dispatchSession();
    await wakeCalls(runtime, null).createSession();
    expect(inner.dispatchSession).toHaveBeenCalledTimes(1);
    expect(inner.createSession).toHaveBeenCalledTimes(1);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects maxOriginHops %s",
    (value) => {
      expect(() => withOriginHopLimit(createRuntime(), value)).toThrow(RangeError);
    },
  );
});
