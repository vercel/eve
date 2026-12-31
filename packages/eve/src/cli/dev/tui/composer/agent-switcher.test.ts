import { describe, expect, it } from "vitest";

import type { ConversationState } from "#client/conversation-state.js";
import { emptySessionView } from "#protocol/session-projection/public-view.js";
import { stripAnsi } from "#shared/terminal-text.js";
import { createTheme } from "../terminal/theme.js";
import {
  buildAgentTree,
  filterAgentNodes,
  renderAgentBreadcrumb,
  renderAgentSwitcherRows,
  ROOT_AGENT_ID,
} from "./agent-switcher.js";

const plain = createTheme({ color: false });

function emptyConversation(agents: ConversationState["agents"] = {}): ConversationState {
  return { view: emptySessionView(), messages: [], agents };
}

describe("agent-switcher", () => {
  it("builds a tree of root and nested observed subagents", () => {
    const grandChild = emptyConversation();
    const child = emptyConversation({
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
    ]);
  });

  it("keeps the real child name and uses the first prompt as a subtitle", () => {
    const childWithPrompt: ConversationState = {
      view: emptySessionView(),
      messages: [
        { id: "m1", role: "user", parts: [{ type: "text", text: "Review PR #8452\nfor bugs" }] },
      ],
      agents: {},
    };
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
          conversation: emptyConversation(),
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
            conversation: emptyConversation(),
            position: 0,
            caughtUp: true,
          },
        },
      }),
    );

    expect(filterAgentNodes(nodes, "REV").map((node) => node.name)).toEqual(["reviewer"]);

    const rows = renderAgentSwitcherRows({
      nodes,
      selectedIndex: 1,
      query: "",
      width: 40,
      theme: plain,
    }).map(stripAnsi);

    expect(rows).toEqual([
      "    main                            idle",
      "  › └ reviewer                      idle",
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
