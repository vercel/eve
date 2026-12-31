import { describe, expect, it } from "vitest";

import type { ConversationState } from "#client/conversation-state.js";
import { emptySessionView, foldEvents } from "#protocol/session-projection/public-view.js";
import { stripAnsi } from "#shared/terminal-text.js";
import { createTheme } from "../terminal/theme.js";
import {
  buildAgentTree,
  filterAgentNodes,
  renderAgentBreadcrumb,
  renderAgentRailRows,
  ROOT_AGENT_ID,
} from "./agent-switcher.js";

const plain = createTheme({ color: false });

function emptyConversation(agents: ConversationState["agents"] = {}): ConversationState {
  return { view: emptySessionView(), messages: [], agents };
}

function workingConversation(
  agents: ConversationState["agents"] = {},
  messages: ConversationState["messages"] = [],
): ConversationState {
  const view = foldEvents(emptySessionView(), [
    {
      type: "turn.started",
      data: { turnId: "t1", deliveryId: "d1" },
      meta: { position: { line: 0, event: 0 } },
    } as never,
  ]);
  return { view, messages, agents };
}

function endedConversation(): ConversationState {
  const view = foldEvents(emptySessionView(), [
    {
      type: "session.ended",
      data: { outcome: "completed" },
      meta: { position: { line: 0, event: 0 } },
    } as never,
  ]);
  return { view, messages: [], agents: {} };
}

describe("agent-switcher", () => {
  it("keeps open persistent idle subagents, sorts working ahead of idle, and excludes ended sessions", () => {
    const grandChild = workingConversation();
    const child = workingConversation({
      child_2: {
        sessionId: "child_2",
        name: "checker",
        owner: { callId: "call_2" },
        observation: {
          status: "following",
          conversation: grandChild,
          position: 1,
          caughtUp: true,
        },
      },
    });
    const root = emptyConversation({
      idle_child: {
        sessionId: "child_idle",
        name: "unit-tests",
        owner: { callId: "call_4" },
        observation: {
          status: "following",
          conversation: emptyConversation(),
          position: 1,
          caughtUp: true,
        },
      },
      child_1: {
        sessionId: "child_1",
        name: "reviewer",
        owner: { callId: "call_1" },
        observation: {
          status: "following",
          conversation: child,
          position: 1,
          caughtUp: true,
        },
      },
      closed_child: {
        sessionId: "child_closed",
        name: "retired",
        owner: { callId: "call_5" },
        observation: {
          status: "following",
          conversation: endedConversation(),
          position: 1,
          caughtUp: true,
        },
      },
      ignored: {
        sessionId: "child_ignored",
        name: "hidden",
        owner: { callId: "call_3" },
        observation: { status: "not-followed", reason: "predicate" },
      },
    });

    const nodes = buildAgentTree(root, {
      canWriteChild: true,
      readOnlyIds: new Set(["child_2"]),
    });

    expect(nodes.map(({ id, name, depth, readOnly }) => ({ id, name, depth, readOnly }))).toEqual([
      { id: ROOT_AGENT_ID, name: "main", depth: 0, readOnly: false },
      { id: "child_1", name: "reviewer", depth: 1, readOnly: false },
      { id: "child_2", name: "checker", depth: 2, readOnly: true },
      { id: "child_idle", name: "unit-tests", depth: 1, readOnly: false },
    ]);
  });

  it("keeps the real child name and uses the first prompt as a subtitle", () => {
    const childWithPrompt = workingConversation({}, [
      { id: "m1", role: "user", parts: [{ type: "text", text: "Review PR #8452\nfor bugs" }] },
    ]);
    const root = emptyConversation({
      c1: {
        sessionId: "c1",
        name: "agent",
        owner: { callId: "call_1" },
        observation: {
          status: "following",
          conversation: childWithPrompt,
          position: 1,
          caughtUp: true,
        },
      },
      c2: {
        sessionId: "c2",
        name: "agent",
        owner: { callId: "call_2" },
        observation: {
          status: "following",
          conversation: workingConversation(),
          position: 0,
          caughtUp: true,
        },
      },
    });

    const nodes = buildAgentTree(root);
    expect(nodes.map(({ name, activity }) => ({ name, activity }))).toEqual([
      { name: "main", activity: undefined },
      { name: "agent", activity: "Review PR #8452 for bugs" },
      { name: "agent", activity: undefined },
    ]);
  });

  it("filters nodes case-insensitively and renders clean decluttered rows", () => {
    const nodes = buildAgentTree(
      emptyConversation({
        c1: {
          sessionId: "c1",
          name: "reviewer",
          owner: { callId: "call_1" },
          observation: {
            status: "following",
            conversation: workingConversation(),
            position: 0,
            caughtUp: true,
          },
        },
      }),
    );

    expect(filterAgentNodes(nodes, "REV").map((node) => node.name)).toEqual(["reviewer"]);

    const rows = renderAgentRailRows({
      nodes,
      selecting: true,
      selectedIndex: 1,
      query: "",
      width: 40,
      theme: plain,
    }).map(stripAnsi);

    expect(rows).toEqual([
      "── Agents ─── Enter focus · Esc back ──",
      "  main                             idle",
      "  └ reviewer                    working",
      "─".repeat(39),
    ]);
  });

  it("connects vertical tree branches across siblings and nested children", () => {
    const grandChild = workingConversation();
    const first = workingConversation({
      c2: {
        sessionId: "c2",
        name: "checker",
        owner: { callId: "call_2" },
        observation: { status: "following", conversation: grandChild, position: 1, caughtUp: true },
      },
    });
    const root = emptyConversation({
      c1: {
        sessionId: "c1",
        name: "reviewer",
        owner: { callId: "call_1" },
        observation: { status: "following", conversation: first, position: 1, caughtUp: true },
      },
      c3: {
        sessionId: "c3",
        name: "tester",
        owner: { callId: "call_3" },
        observation: {
          status: "following",
          conversation: workingConversation(),
          position: 1,
          caughtUp: true,
        },
      },
    });

    const rows = renderAgentRailRows({
      nodes: buildAgentTree(root),
      selecting: true,
      selectedIndex: 0,
      query: "",
      width: 40,
      theme: plain,
    }).map(stripAnsi);

    expect(rows.slice(1, -1)).toEqual([
      "  main                             idle",
      "  ├ reviewer                    working",
      "  │ └ checker                   working",
      "  └ tester                      working",
    ]);
  });

  it("renders a quiet breadcrumb bar for focused subagents", () => {
    const writable = stripAnsi(
      renderAgentBreadcrumb({
        rootName: "main",
        agentName: "reviewer",
        readOnly: false,
        width: 40,
        theme: plain,
      }),
    );
    expect(writable).toBe("  main › reviewer               Esc back");

    const readOnly = stripAnsi(
      renderAgentBreadcrumb({
        rootName: "main",
        agentName: "reviewer",
        readOnly: true,
        width: 48,
        theme: plain,
      }),
    );
    expect(readOnly).toBe("  main › reviewer · read-only           Esc back");
  });
});
