import { isHookConflictError } from "#hosts/workflow/runtime/hook-ownership.js";
import { describe, expect, it, vi } from "vitest";

import type { SessionCommand } from "#channel/types.js";
import { createSessionInbox, type SessionInboxPayload } from "#execution/session-inbox/inbox.js";
import { batchedDeliveries } from "#testing/session-host/in-process-host.js";
import { createActorMailbox, createActorTimers } from "./actor.js";

const cross = async <T>(value: T): Promise<T> => structuredClone(value);

const send = (text: string): SessionCommand => ({ kind: "send", payload: { message: text } });

describe("the actor mailbox", () => {
  it("delivers to the session that holds an address, in order", async () => {
    const registry = createActorMailbox({ cross });
    const inbox = createSessionInbox(registry.transportFor<SessionInboxPayload>("session-alice"));
    await expect(registry.deliver("alice", send("before"))).resolves.toBeUndefined();

    await inbox.claimSessionHook("alice");
    expect(registry.holder("alice")).toBe("session-alice");
    await expect(registry.deliver("alice", send("first"))).resolves.toEqual({
      kind: "delivered",
      owner: "session-alice",
    });
    await registry.deliver("alice", send("second"));

    await expect(inbox.next()).resolves.toEqual(send("first"));
    await expect(inbox.next()).resolves.toEqual(send("second"));
    await inbox.dispose();
    expect(registry.holder("alice")).toBeUndefined();
  });

  it("refuses an address another session holds", async () => {
    const registry = createActorMailbox({ cross });
    const alice = createSessionInbox(registry.transportFor<SessionInboxPayload>("session-alice"));
    const bob = createSessionInbox(registry.transportFor<SessionInboxPayload>("session-bob"));
    await alice.claimSessionHook("shared");
    const conflict = await bob.claimSessionHook("shared").catch((error: unknown) => error);
    expect(isHookConflictError(conflict)).toBe(true);
    expect(conflict).toMatchObject({ conflictingRunId: "session-alice", token: "shared" });
    await alice.dispose();
    await bob.dispose();
  });

  it("hands each delivery over at once by default", async () => {
    const registry = createActorMailbox({ cross });
    const inbox = createSessionInbox(registry.transportFor<SessionInboxPayload>("session-alice"));
    await inbox.claimSessionHook("alice");
    const next = inbox.next();
    await registry.deliver("alice", send("first"));
    await expect(next).resolves.toEqual(send("first"));
    await inbox.dispose();
  });

  it("holds batched deliveries until the next macrotask, then hands them over in order", async () => {
    const registry = createActorMailbox({ cross, deliveries: batchedDeliveries() });
    const inbox = createSessionInbox(registry.transportFor<SessionInboxPayload>("session-alice"));
    await inbox.claimSessionHooks(["alice", "alice-commands"]);
    const compact: SessionCommand = { deliveryId: "compact-1", kind: "compact" };
    const clear: SessionCommand = { deliveryId: "clear-1", kind: "clear" };

    await registry.deliver("alice-commands", compact);
    await registry.deliver("alice-commands", clear);
    await registry.deliver("alice", send("Bob asks again."));
    expect(inbox.hasPending()).toBe(false);

    await registry.heard();
    expect(inbox.drain()).toEqual([compact, clear, send("Bob asks again.")]);
    await inbox.dispose();
  });

  it("ends every reader when the registry closes", async () => {
    const registry = createActorMailbox({ cross });
    const inbox = createSessionInbox(registry.transportFor<SessionInboxPayload>("session-alice"));
    await inbox.claimSessionHook("alice");
    const next = inbox.next();
    registry.closeAll();
    await expect(next).resolves.toBeUndefined();
  });
});

describe("actor timers", () => {
  it("clears scheduled until timers when their AbortSignal aborts", async () => {
    vi.useFakeTimers();
    try {
      const timers = createActorTimers();
      const abort = new AbortController();
      let resolved = false;
      void timers.until(Date.now() + 60_000, abort.signal).then(() => {
        resolved = true;
      });
      expect(vi.getTimerCount()).toBe(1);

      abort.abort();
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(resolved).toBe(false);

      const active = new AbortController();
      let fired = false;
      void timers.until(Date.now() + 5_000, active.signal).then(() => {
        fired = true;
      });
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fired).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      timers.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
