import type { ConversationState } from "#client/conversation-state.js";
import { activeTurn, openInteractions } from "#protocol/session-projection/public-view.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import { clipVisible, visibleLength } from "#shared/terminal-text.js";
import { formatTurnDuration } from "../session/format-metrics.js";
import type { Theme } from "../terminal/theme.js";

export const ROOT_AGENT_ID = "root";

export type AgentNodeStatus = "working" | "approval" | "done" | "error" | "idle";

export interface AgentTreeNode {
  readonly id: string;
  readonly name: string;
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
      const node: AgentTreeNode = {
        id: agent.sessionId,
        name: agent.name,
        depth,
        status: childStatus.status,
        conversation: child,
        readOnly,
      };
      if (childStatus.elapsedMs !== undefined) {
        nodes.push({ ...node, elapsedMs: childStatus.elapsedMs });
      } else {
        nodes.push(node);
      }
      visit(child, depth + 1);
    }
  };

  visit(root, 1);
  return nodes;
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
  return nodes.filter((node) => node.name.toLowerCase().includes(needle));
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
    const statusText = formatNodeStatus(node, theme);
    const left = `  ${pointer} ${label}`;
    const leftWidth = visibleLength(left);
    const rightWidth = visibleLength(statusText);
    const gap = width - leftWidth - rightWidth;
    if (gap >= 2) {
      out.push(clipVisible(`${left}${" ".repeat(gap)}${statusText}`, width));
    } else {
      out.push(clipVisible(`${left}  ${statusText}`, width));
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
