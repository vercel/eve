import { describe, expect, it, vi } from "vitest";

import { WAIT_UNTIL_TIMEOUT_MS } from "#channel/background-work.js";
import type { ChannelBindingRecord } from "#hosts/fenced/session-record.js";
import {
  capAdapterWait,
  ChannelNotRegisteredError,
  createActorChannelHost,
  createRuntimeChannelRegistry,
} from "#hosts/runtime/channel-dispatch.js";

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
      /is not registered on this EveRuntime for session "s1"/,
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
});
