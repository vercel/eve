import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { Conversation } from "#client/conversation.js";
import { stampTestEvent } from "#testing/events.js";

import { TerminalRenderer } from "./terminal-renderer.js";
import { conversationView, tuiSessionData } from "./transcript/conversation-view.js";
import { MockScreen, MockUserInput } from "#testing/tui/mock-terminal.js";

let screen: MockScreen;
let input: MockUserInput;
let renderer: TerminalRenderer;

beforeEach(() => {
  screen = new MockScreen({ columns: 80, rows: 24 });
  input = new MockUserInput();
  renderer = new TerminalRenderer({
    input,
    output: screen,
    captureForeignOutput: false,
    unicode: true,
  });
});

afterEach(() => {
  vi.useRealTimers();
  renderer.shutdown();
});

function finishStartup(): void {
  renderer.finishStartupDraft();
  renderer.renderAgentHeader({
    name: "alice-agent",
    serverUrl: "http://eve-test.invalid",
    localDevelopment: true,
  });
  renderer.setStartupPhase(undefined);
}

it("goes from the startup screen to the chat composer without a prompt-less frame", async () => {
  renderer.beginStartupDraft({ title: "eve" });
  renderer.setStartupPhase("connecting");
  const startupFrames = screen.frames().length;

  finishStartup();
  renderer.readInput({ title: "alice-agent" }).catch(() => undefined);

  const frames = screen.frames().slice(startupFrames);
  expect(frames).toHaveLength(1);
  expect(frames[0]).toContain("alice-agent");
  expect(frames[0]).toMatch(/^❯/mu);
  expect(frames[0]).not.toContain("Ready");
  expect(frames[0]).not.toContain("Reading saved connection…");
});

it("paints what the runner left once the tick ends without opening the composer", async () => {
  renderer.beginStartupDraft({ title: "eve" });
  const startupFrames = screen.frames().length;

  finishStartup();
  expect(screen.frames()).toHaveLength(startupFrames);

  await Promise.resolve();
  expect(screen.frames()).toHaveLength(startupFrames + 1);
  expect(screen.snapshot()).toContain("alice-agent");
});

it("coalesces rapid mid-turn streaming updates to 33ms frames and flushes the final text", () => {
  vi.useFakeTimers();
  renderer.renderNotice("ready");
  const conversation = new Conversation();
  let line = 0;
  const push = (event: Parameters<typeof stampTestEvent>[0]) => {
    conversation.observe(stampTestEvent(event, line++));
  };
  const render = (working: boolean) => {
    const snapshot = {
      ...conversation.state,
      error: undefined,
      events: [],
      session: undefined,
      status: working ? ("busy" as const) : ("idle" as const),
    };
    renderer.renderConversation(conversationView(snapshot, tuiSessionData(snapshot)));
  };

  push({
    data: { cause: { deliveryId: "d1" }, follows: null, turnId: "t1" },
    type: "turn.started",
  });
  push({ data: { owner: { turnId: "t1" }, runId: "r1" }, type: "model.requested" });
  push({ data: { attempt: 0, modelId: "mock/fast", runId: "r1" }, type: "model.started" });
  push({
    data: { delta: "tok0 ", kind: "text", partId: "p1" },
    scope: { runId: "r1", turnId: "t1" },
    type: "content.delta",
  });
  render(true);
  const afterStart = screen.frames().length;
  expect(screen.snapshot()).toContain("tok0");

  for (let i = 1; i <= 20; i += 1) {
    push({
      data: { delta: `tok${i} `, kind: "text", partId: "p1" },
      scope: { runId: "r1", turnId: "t1" },
      type: "content.delta",
    });
    render(true);
  }
  expect(screen.frames().length).toBe(afterStart);

  vi.advanceTimersByTime(33);
  expect(screen.frames().length).toBe(afterStart + 1);
  expect(screen.snapshot()).toContain("tok20");

  push({
    data: { outcome: "completed", turnId: "t1" },
    scope: { turnId: "t1" },
    type: "turn.settled",
  });
  render(false);
  expect(screen.frames().length).toBe(afterStart + 2);

  renderer.setStreamReconnecting(true);
  expect(screen.snapshot()).toContain("Reconnecting to session stream…");
  renderer.setStreamReconnecting(false);
  expect(screen.snapshot()).not.toContain("Reconnecting to session stream…");
});
