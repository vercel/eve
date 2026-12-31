import type { ConversationState } from "#client/conversation-state.js";
import { activeTurn, openInteractions } from "#protocol/session-projection/public-view.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import { clipVisible, stripTerminalControls, visibleLength } from "#shared/terminal-text.js";
import { formatTurnDuration } from "../session/format-metrics.js";
import type { Theme } from "../terminal/theme.js";
import { truncate } from "../transcript/tool-format.js";

export const ROOT_AGENT_ID = "root";

export type AgentNodeStatus = "working" | "approval" | "done" | "error" | "idle";

export interface AgentTreeNode {
  readonly id: string;
  readonly name: string;
  readonly activity?: string;
  readonly depth: number;
  readonly status: AgentNodeStatus;
  readonly elapsedMs?: number;
  readonly conversation: ConversationState;
  readonly readOnly: boolean;
}

export function buildAgentTree(
  root: ConversationState,
  options: {
    readonly rootName?: string;
    readonly nowMs?: number;
    readonly readOnlyIds?: ReadonlySet<string>;
    readonly canWriteChild?: boolean;
  } = {},
): AgentTreeNode[] {
  const nowMs = options.nowMs ?? Date.now();
  const canWriteChild = options.canWriteChild ?? false;
  const readOnlyIds = options.readOnlyIds;
  const nodes: AgentTreeNode[] = [];
  const seen = new Set<string>();
  let genericAgentIndex = 0;

  const rootStatus = nodeStatus(root, nowMs);
  const rootNode: AgentTreeNode = {
    id: ROOT_AGENT_ID,
    name: options.rootName ?? "main",
    depth: 0,
    status: rootStatus.status,
    conversation: root,
    readOnly: false,
  };
  nodes.push(
    rootStatus.elapsedMs !== undefined
      ? { ...rootNode, elapsedMs: rootStatus.elapsedMs }
      : rootNode,
  );

  const visit = (state: ConversationState, depth: number): void => {
    for (const agent of Object.values(state.agents)) {
      if (agent.observation.status === "not-followed") continue;
      if (seen.has(agent.sessionId)) continue;
      seen.add(agent.sessionId);
      const child = agent.observation.conversation;
      const childStatus = nodeStatus(child, nowMs);
      const readOnly = !canWriteChild || readOnlyIds?.has(agent.sessionId) === true;
      const promptSummary = firstUserPromptSummary(child);
      const generic = agent.name === "agent" || agent.name === "subagent";
      if (generic) genericAgentIndex += 1;
      const displayName = generic
        ? (promptSummary ?? `${agent.name} #${genericAgentIndex}`)
        : agent.name;
      const activity = latestChildActivity(child) ?? (generic ? undefined : promptSummary);
      const node: {
        id: string;
        name: string;
        activity?: string;
        depth: number;
        status: AgentNodeStatus;
        elapsedMs?: number;
        conversation: ConversationState;
        readOnly: boolean;
      } = {
        id: agent.sessionId,
        name: displayName,
        depth,
        status: childStatus.status,
        conversation: child,
        readOnly,
      };
      if (activity !== undefined) node.activity = activity;
      if (childStatus.elapsedMs !== undefined) node.elapsedMs = childStatus.elapsedMs;
      nodes.push(node);
      visit(child, depth + 1);
    }
  };

  visit(root, 1);
  return nodes;
}

function firstUserPromptSummary(state: ConversationState): string | undefined {
  for (const message of state.messages) {
    if (message.role !== "user") continue;
    for (const part of message.parts) {
      if (part.type !== "text") continue;
      const cleaned = stripTerminalControls(part.text).replace(/\s+/gu, " ").trim();
      if (cleaned.length > 0) return truncate(cleaned, 44);
    }
  }
  return undefined;
}

function latestChildActivity(state: ConversationState): string | undefined {
  for (let m = state.messages.length - 1; m >= 0; m -= 1) {
    const message = state.messages[m]!;
    if (message.role !== "assistant") continue;
    for (let p = message.parts.length - 1; p >= 0; p -= 1) {
      const part = message.parts[p]!;
      if (
        part.type === "tool" &&
        (part.state === "running" ||
          part.state === "requested" ||
          part.state === "streaming" ||
          part.state === "approval")
      ) {
        return stripTerminalControls(part.name);
      }
    }
  }
  return undefined;
}

function nodeStatus(
  state: ConversationState,
  nowMs: number,
): { readonly status: AgentNodeStatus; readonly elapsedMs?: number } {
  if (openInteractions(state.view).length > 0) return { status: "approval" };
  const open = activeTurn(state.view);
  if (open !== undefined) {
    return { status: "working" };
  }
  const tables = sessionTables(state.view);
  const latestTurnId = tables.session.latestTurnId;
  const latestTurn = latestTurnId === undefined ? undefined : tables.turns[latestTurnId];
  if (tables.session.outcome === "failed" || latestTurn?.outcome === "failed") {
    return { status: "error" };
  }
  const hasRunningTask = Object.values(tables.tasks).some((task) => task.status === "running");
  if (hasRunningTask) {
    let earliest: number | undefined;
    for (const task of Object.values(tables.tasks)) {
      if (task.status === "running" && typeof task.startedAt === "number") {
        earliest = earliest === undefined ? task.startedAt : Math.min(earliest, task.startedAt);
      }
    }
    const elapsedMs = earliest === undefined ? undefined : Math.max(0, nowMs - earliest);
    return elapsedMs === undefined ? { status: "working" } : { status: "working", elapsedMs };
  }
  if (tables.session.status === "ended" || latestTurn?.outcome === "completed") {
    return { status: "done" };
  }
  return { status: "idle" };
}

export function filterAgentNodes(
  nodes: readonly AgentTreeNode[],
  query: string,
): readonly AgentTreeNode[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return nodes;
  return nodes.filter(
    (node) =>
      node.name.toLowerCase().includes(needle) ||
      (node.activity?.toLowerCase().includes(needle) ?? false),
  );
}

export function renderAgentSwitcherRows(input: {
  readonly nodes: readonly AgentTreeNode[];
  readonly selectedIndex: number;
  readonly query: string;
  readonly width: number;
  readonly maxRows?: number;
  readonly theme: Theme;
}): string[] {
  const { nodes, selectedIndex, query, width, theme } = input;
  const c = theme.colors;
  const limit = Math.max(1, input.maxRows ?? 8);
  const out: string[] = [];

  if (query.length > 0) {
    out.push(clipVisible(`  ${c.dim("filter:")} ${query}`, width));
  }

  if (nodes.length === 0) {
    out.push(clipVisible(`  ${c.dim("No matching agents")}`, width));
    return out;
  }

  const clamped = Math.max(0, Math.min(selectedIndex, nodes.length - 1));
  const visibleCount = Math.min(limit, nodes.length);
  const top = Math.max(0, Math.min(clamped - visibleCount + 1, nodes.length - visibleCount));

  for (let i = top; i < top + visibleCount; i += 1) {
    const node = nodes[i]!;
    const selected = i === clamped;
    const pointer = selected ? theme.glyph.pointer : " ";
    const indent = node.depth === 0 ? "" : `${"  ".repeat(node.depth - 1)}${theme.glyph.corner} `;
    const nameText = `${indent}${node.name}`;
    const label = selected ? c.bold(nameText) : nameText;
    const detail = node.activity !== undefined ? c.dim(` ${theme.glyph.dot} ${node.activity}`) : "";
    const statusText = formatNodeStatus(node, theme);
    const left = `  ${pointer} ${label}${detail}`;
    const leftWidth = visibleLength(left);
    const rightWidth = visibleLength(statusText);
    const gap = width - leftWidth - rightWidth;
    if (gap >= 2) {
      out.push(clipVisible(`${left}${" ".repeat(gap)}${statusText}`, width));
    } else {
      const compactLeft = `  ${pointer} ${label}`;
      const compactGap = width - visibleLength(compactLeft) - rightWidth;
      if (compactGap >= 2) {
        out.push(clipVisible(`${compactLeft}${" ".repeat(compactGap)}${statusText}`, width));
      } else {
        out.push(clipVisible(`${compactLeft}  ${statusText}`, width));
      }
    }
  }

  return out;
}

function formatNodeStatus(node: AgentTreeNode, theme: Theme): string {
  const c = theme.colors;
  switch (node.status) {
    case "approval":
      return c.yellow("approval needed");
    case "working":
      return c.dim(
        node.elapsedMs !== undefined && node.elapsedMs >= 1000
          ? `working ${formatTurnDuration(Math.floor(node.elapsedMs / 1000) * 1000)}`
          : "working",
      );
    case "done":
      return c.dim("done");
    case "error":
      return c.red("error");
    case "idle":
      return c.dim("idle");
  }
}

export function renderAgentBreadcrumb(input: {
  readonly rootName: string;
  readonly agentName: string;
  readonly readOnly: boolean;
  readonly width: number;
  readonly theme: Theme;
}): string {
  const { rootName, agentName, readOnly, width, theme } = input;
  const c = theme.colors;
  const left = `  ${c.dim(rootName)} ${c.dim(theme.glyph.pointer)} ${agentName}${readOnly ? c.dim(" · read-only") : ""}`;
  const right = c.dim("Esc back");
  const gap = width - visibleLength(left) - visibleLength(right);
  if (gap >= 2) {
    return clipVisible(`${left}${" ".repeat(gap)}${right}`, width);
  }
  return clipVisible(left, width);
}
