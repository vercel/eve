import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HookNotFoundError } from "@workflow/errors";

import { callAdapterEventHandler, type ChannelAdapterContext } from "#channel/adapter.js";
import { ContextContainer } from "#context/container.js";
import { ContinuationTokenKey, SessionIdKey } from "#context/keys.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import { relayedInteractionEvents } from "#execution/hitl/interaction-relay.js";
import { SUBAGENT_ADAPTER } from "#hosts/workflow/subagents/adapter.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { initialSessionProjection } from "#protocol/session-projection.js";

vi.mock("#execution/hosts.js", () => ({ resumeRoutedHook: vi.fn() }));
vi.mock("#execution/hitl/interaction-relay.js", () => ({ relayedInteractionEvents: vi.fn() }));

const resumeRoutedHookMock = vi.mocked(resumeRoutedHook);
const relayedMock = vi.mocked(relayedInteractionEvents);

function adapterContext(): ChannelAdapterContext {
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, "child-session");
  ctx.set(ContinuationTokenKey, "child-tok");
  return {
    ctx,
    session: { auth: { current: null, initiator: null }, id: "child-session" },
    state: {
      callId: "call-1",
      parentContinuationToken: "parent-tok",
      parentSessionId: "parent-session",
      subagentName: "research",
    },
    view: initialSessionProjection().view,
  };
}

describe("SUBAGENT_ADAPTER forwarding", () => {
  beforeEach(() => {
    resumeRoutedHookMock.mockReset();
    relayedMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  for (const type of ["interaction.settled", "response.settled"] as const) {
    it(`ignores a gone parent hook when forwarding ${type}`, async () => {
      relayedMock.mockReturnValue([{ type } as never]);
      resumeRoutedHookMock.mockRejectedValue(new HookNotFoundError("parent-tok"));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});

      const handler = SUBAGENT_ADAPTER[type] as (
        event: SessionEvent,
        ctx: ChannelAdapterContext,
      ) => Promise<void>;
      await expect(handler({ type } as SessionEvent, adapterContext())).resolves.toBeUndefined();
      await callAdapterEventHandler(SUBAGENT_ADAPTER, { type } as SessionEvent, adapterContext());

      expect(resumeRoutedHookMock).toHaveBeenCalledWith("parent-tok", expect.anything());
      expect(errorSpy).not.toHaveBeenCalled();
    });
  }

  it("still rethrows unexpected delivery errors", async () => {
    relayedMock.mockReturnValue([{ type: "response.settled" } as never]);
    resumeRoutedHookMock.mockRejectedValue(new Error("upstream 503"));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const handler = SUBAGENT_ADAPTER["response.settled"] as (
      event: SessionEvent,
      ctx: ChannelAdapterContext,
    ) => Promise<void>;
    await expect(
      handler({ type: "response.settled" } as SessionEvent, adapterContext()),
    ).rejects.toThrow("upstream 503");
  });
});
