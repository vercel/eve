import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  createBoardChannel,
  liveTyping,
  type BoardChannelState,
  type BoardEventContext,
} from "../extension/lib/board-channel.ts";
import { startBoard } from "./helpers.ts";

const settings = () => ({ profile: "helper" });

/** A board thread whose channel handlers run against the real board, recording each typing request. */
async function liveThread(t: TestContext, options: { typingStatus?: number } = {}) {
  const { as } = await startBoard();
  const sent: { lease?: number; status?: string }[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.includes("typing")) {
      sent.push(await request.clone().json());
      if (options.typingStatus !== undefined) {
        return new Response(JSON.stringify({ error: { code: "boom" } }), {
          headers: { "content-type": "application/json" },
          status: options.typingStatus,
        });
      }
    }
    return await inner(request);
  };
  const root = (await as("alice", "/messages", { channel: "work", text: "hi" })).message;
  const state: BoardChannelState = { channel: "work", threadId: root.id };
  const channel = (
    createBoardChannel(settings) as unknown as {
      adapter: {
        createAdapterContext(base: {
          state: BoardChannelState;
          session: unknown;
        }): BoardEventContext;
      };
    }
  ).adapter.createAdapterContext({ session: { id: "s-1" }, state });
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const part = (partId: string, kind: string | undefined, delta: string) => ({
    delta,
    partId,
    ...(kind !== undefined && { kind }),
  });
  return {
    advance: (ms: number) => void (now += ms),
    sent,
    started: (replyTurn = false) => liveTyping.turnStarted(channel, replyTurn),
    delta: (partId: string, kind: string | undefined, delta: string) =>
      liveTyping.delta(channel, part(partId, kind, delta), "r-1"),
    reasoningDone: (value: string) =>
      liveTyping.completed(channel, { kind: "reasoning", runId: "r-1", value }),
    tool: (capability: { hidden?: boolean; label?: string }) =>
      liveTyping.show(channel, {
        text: capability.hidden === true ? undefined : capability.label,
      }),
    settled: () => liveTyping.clear(channel),
  };
}

test("a turn shows Thinking..., the reasoning heading, a tool label, and Writing a reply...", async (t) => {
  const thread = await liveThread(t);

  await thread.started();
  await thread.delta("p-1", "reasoning", "**Plan**\n\nCheck the cache.");
  await thread.tool({ label: "Reading the cache" });
  await thread.delta("p-2", "text", "x".repeat(100));
  assert.equal(thread.sent.length, 3, "text under 280 characters changes nothing");
  await thread.delta("p-2", undefined, "x".repeat(200));

  assert.deepEqual(thread.sent, [
    { lease: 60, status: "Thinking..." },
    { lease: 60, status: "Plan" },
    { lease: 60, status: "Reading the cache" },
    { lease: 60, status: "Writing a reply..." },
  ]);
});

test("a hidden capability shows no label", async (t) => {
  const thread = await liveThread(t);

  await thread.started();
  await thread.tool({ hidden: true, label: "Secret step" });

  assert.deepEqual(thread.sent, [{ lease: 60, status: "Thinking..." }, { lease: 60 }]);
});

test("settling a turn clears the indicator within a second and the next turn starts fresh", async (t) => {
  const thread = await liveThread(t);

  await thread.started();
  await thread.settled();
  await thread.started();

  assert.deepEqual(thread.sent, [
    { lease: 60, status: "Thinking..." },
    { lease: 1 },
    { lease: 60, status: "Thinking..." },
  ]);
});

test("a turn that answers a reply shows no Thinking... but still shows its reasoning", async (t) => {
  const thread = await liveThread(t);

  await thread.started(true);
  assert.deepEqual(thread.sent, []);
  await thread.delta("p-1", "reasoning", "**Checking**\n\nLooking.");

  assert.deepEqual(thread.sent, [{ lease: 60, status: "Checking" }]);
});

test("an event 30 seconds after the last update renews the indicator with the current status", async (t) => {
  const thread = await liveThread(t);

  await thread.started();
  thread.advance(29_000);
  await thread.delta("p-1", "text", "hello");
  assert.equal(thread.sent.length, 1);
  thread.advance(1_000);
  await thread.delta("p-1", undefined, " there");

  assert.deepEqual(thread.sent, [
    { lease: 60, status: "Thinking..." },
    { lease: 60, status: "Thinking..." },
  ]);
});

test("a failing typing call is logged and never stops the handler", async (t) => {
  const thread = await liveThread(t, { typingStatus: 500 });
  const errors: string[] = [];
  t.mock.method(console, "error", (line: unknown) => void errors.push(String(line)));

  await thread.started();
  await thread.tool({ label: "Reading" });
  await thread.settled();

  assert.equal(thread.sent.length, 3);
  assert.equal(errors.filter((line) => line.includes("board.typing.error")).length, 3);
});
