import { describe, expect, it, vi } from "vitest";

import { WAIT_UNTIL_TIMEOUT_MS } from "#channel/background-work.js";
import { defineChannel } from "#definitions/authoring/channel.js";
import type { ChannelBindingRecord } from "#hosts/fenced/session-record.js";
import {
  capAdapterWait,
  ChannelNotRegisteredError,
  createActorChannelHost,
  createRuntimeChannelRegistry,
} from "#hosts/runtime/channel-dispatch.js";
import { emptySessionView, foldLines } from "#protocol/session-projection/fold.js";
import { sessionTables, snapshotOf } from "#protocol/session-projection/session-view.js";
import type { CallRow } from "#protocol/session-projection/tables.js";

const binding: ChannelBindingRecord = {
  auth: null,
  channelKey: "deleted-channel",
  dispatchedSeq: -1,
  state: {},
};

describe("channel dispatch reliability", () => {
  it("reports a missing channel as ChannelNotRegisteredError", () => {
    const registry = createRuntimeChannelRegistry({});
    expect(() => registry.require("deleted-channel", "s1")).toThrow(ChannelNotRegisteredError);
    expect(() => registry.require("deleted-channel", "s1")).toThrow(
      /is not registered on this agent for session "s1"/,
    );
  });

  it("retires an unresolvable binding on recover so pruning can proceed", async () => {
    const host = createActorChannelHost(createRuntimeChannelRegistry({}));
    const result = await host.recover({
      binding,
      drive: {},
      ended: false,
      nextLineSeq: 5,
      readLines: [] as never,
      sessionId: "s1",
    });
    expect(result).toEqual({ ...binding, dispatchedSeq: 4, retired: true });
  });

  it("retires an unresolvable binding on dispatchCommitted", async () => {
    const host = createActorChannelHost(createRuntimeChannelRegistry({}));
    const result = await host.dispatchCommitted({
      beforeView: {} as never,
      binding,
      drive: {},
      ended: false,
      items: [] as never,
      sessionId: "s1",
      sliceEnd: true,
      throughSeq: 9,
    });
    expect(result).toEqual({ ...binding, dispatchedSeq: 9, retired: true });
  });

  it("drops progress delivery for an unresolvable binding instead of throwing", async () => {
    const host = createActorChannelHost(createRuntimeChannelRegistry({}));
    await expect(
      host.dispatchProgress({
        binding,
        drive: {},
        event: {} as never,
        nextLineSeq: 1,
        sessionId: "s1",
        view: {} as never,
      }),
    ).resolves.toBeUndefined();
  });

  it("rejects a hung adapter handler after WAIT_UNTIL_TIMEOUT_MS", async () => {
    vi.useFakeTimers();
    try {
      const hung = capAdapterWait(new Promise<never>(() => {}));
      const outcome = expect(hung).rejects.toThrow(/did not settle within/);
      await vi.advanceTimersByTimeAsync(WAIT_UNTIL_TIMEOUT_MS);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
  });

  it("folds dispatch batches on a shallow view copy without mutating beforeView or breaking snapshot row cache", async () => {
    const at = "2026-10-09T00:00:00.000Z";
    const beforeView = emptySessionView();
    foldLines(
      beforeView,
      [
        {
          at,
          facts: [
            { data: {}, type: "session.started" },
            {
              data: { cause: { policy: "test" }, follows: null, turnId: "turn_0" },
              scope: { turnId: "turn_0" },
              type: "turn.started",
            },
            {
              data: {
                callId: "call_1",
                capability: { kind: "tool", name: "lookup" },
                input: { query: "weather" },
                owner: { turnId: "turn_0" },
              },
              scope: { turnId: "turn_0" },
              type: "call.requested",
            },
            {
              data: { callId: "call_1", outcome: "completed", output: { temp: 72 } },
              scope: { turnId: "turn_0" },
              type: "call.settled",
            },
          ],
        },
      ],
      0,
    );
    const cachedBeforeCall = sessionTables(snapshotOf(beforeView)).calls.call_1;
    const rawBeforeCall = beforeView.calls.call_1;
    const observedCalls: (CallRow | undefined)[] = [];

    const channel = defineChannel({
      events: {
        "call.requested": async (_event, ctx) => {
          observedCalls.push(sessionTables(ctx.view).calls.call_1);
        },
      },
      routes: [],
    });
    const host = createActorChannelHost(createRuntimeChannelRegistry({ test: channel }));

    await host.dispatchCommitted({
      beforeView,
      binding: { ...binding, channelKey: "test", dispatchedSeq: 0 },
      drive: {},
      ended: false,
      items: [
        {
          kind: "line",
          line: {
            at,
            facts: [
              {
                data: {
                  callId: "call_2",
                  capability: { kind: "tool", name: "search" },
                  input: { query: "news" },
                  owner: { turnId: "turn_0" },
                },
                scope: { turnId: "turn_0" },
                type: "call.requested",
              },
            ],
          },
          seq: 1,
        },
      ],
      sessionId: "s1",
      sliceEnd: true,
      throughSeq: 1,
    });

    expect(beforeView.calls.call_2).toBeUndefined();
    expect(beforeView.calls.call_1).toBe(rawBeforeCall);
    expect(beforeView.calls.call_1?.output).toEqual({ temp: 72 });
    expect(observedCalls).toHaveLength(1);
    expect(observedCalls[0]).toBe(cachedBeforeCall);
  });
});
