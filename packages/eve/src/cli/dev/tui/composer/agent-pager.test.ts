import { describe, expect, it, vi } from "vitest";

import type { ConversationState } from "#client/conversation-state.js";
import { emptySessionView, foldEvents } from "#protocol/session-projection/public-view.js";
import { EMPTY_LINE, lineOf } from "../terminal/line-editor.js";
import { AgentPager } from "./agent-pager.js";
import { buildAgentTree, ROOT_AGENT_ID } from "./agent-switcher.js";

function workingConversation(): ConversationState {
  const view = foldEvents(emptySessionView(), [
    {
      type: "turn.started",
      data: { turnId: "t1", deliveryId: "d1" },
      meta: { position: { line: 0, event: 0 } },
    } as never,
  ]);
  return { view, messages: [], agents: {} };
}

function twoAgentTree() {
  const root: ConversationState = {
    view: emptySessionView(),
    messages: [],
    agents: {
      child_1: {
        sessionId: "child_1",
        name: "reviewer",
        owner: { callId: "call_1" },
        observation: {
          status: "following",
          conversation: workingConversation(),
          position: 1,
          caughtUp: true,
        },
      },
    },
  };
  return buildAgentTree(root, { rootName: "main", canWriteChild: true });
}

describe("AgentPager", () => {
  it("highlights the first subagent on open, preserves per-agent drafts, and switches on Enter", () => {
    const pager = new AgentPager();
    const onFocusChange = vi.fn();
    pager.onFocusChange(onFocusChange);
    pager.setAgentTree(twoAgentTree());

    expect(pager.openSwitcher()).toBe(true);
    expect(pager.displayedAgentId()).toBe("child_1");

    let switchedDraft = EMPTY_LINE;
    const onPaint = vi.fn();
    pager.handleSwitcherKey({ type: "enter" }, lineOf("root draft"), {
      onSwitch: (draft) => {
        switchedDraft = draft;
      },
      onCloseAgent: vi.fn(),
      onPaint,
    });

    expect(pager.switcherOpen).toBe(false);
    expect(pager.activeAgentId).toBe("child_1");
    expect(switchedDraft).toEqual(EMPTY_LINE);
    expect(onFocusChange).toHaveBeenCalledWith("child_1");

    const back = pager.switchTo(ROOT_AGENT_ID, lineOf("child draft"));
    expect(back).toEqual({ changed: true, draft: lineOf("root draft") });
    const forward = pager.switchTo("child_1", lineOf("root draft"));
    expect(forward).toEqual({ changed: true, draft: lineOf("child draft") });
  });

  it("arms and closes a writable child on double Backspace", () => {
    const pager = new AgentPager();
    pager.setAgentTree(twoAgentTree());
    pager.openSwitcher();

    const onCloseAgent = vi.fn();
    const onPaint = vi.fn();
    pager.handleSwitcherKey({ type: "backspace" }, EMPTY_LINE, {
      onSwitch: vi.fn(),
      onCloseAgent,
      onPaint,
    });
    expect(onCloseAgent).not.toHaveBeenCalled();

    pager.handleSwitcherKey({ type: "backspace" }, EMPTY_LINE, {
      onSwitch: vi.fn(),
      onCloseAgent,
      onPaint,
    });
    expect(onCloseAgent).toHaveBeenCalledExactlyOnceWith("child_1");
    expect(pager.switcherOpen).toBe(false);
  });

  it("closes the switcher on Up at row 0 without switching agents", () => {
    const pager = new AgentPager();
    pager.setAgentTree(twoAgentTree());
    pager.openSwitcher();

    const onSwitch = vi.fn();
    const onPaint = vi.fn();
    pager.handleSwitcherKey({ type: "up" }, EMPTY_LINE, {
      onSwitch,
      onCloseAgent: vi.fn(),
      onPaint,
    });
    expect(pager.switcherOpen).toBe(true);
    expect(pager.displayedAgentId()).toBe(ROOT_AGENT_ID);

    pager.handleSwitcherKey({ type: "up" }, EMPTY_LINE, {
      onSwitch,
      onCloseAgent: vi.fn(),
      onPaint,
    });
    expect(pager.switcherOpen).toBe(false);
    expect(onSwitch).not.toHaveBeenCalled();
  });

  it("opens focused on main when no live rail is visible", () => {
    const pager = new AgentPager();
    const rootOnly: ConversationState = {
      view: emptySessionView(),
      messages: [],
      agents: {},
    };
    pager.setAgentTree(buildAgentTree(rootOnly, { rootName: "main" }));

    expect(pager.openSwitcher()).toBe(true);
    expect(pager.switcherOpen).toBe(true);
    expect(pager.displayedAgentId()).toBe(ROOT_AGENT_ID);
  });
});
