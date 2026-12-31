import type { ConversationState } from "#client/conversation-state.js";
import { activeTurn, openInteractions } from "#protocol/session-projection/public-view.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import { clipVisible, stripAnsi, visibleLength } from "#shared/terminal-text.js";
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

const STATUS_PRIORITY: Readonly<Record<AgentNodeStatus, number>> = {
  approval: 0,
  working: 1,
  error: 2,
  idle: 3,
  done: 4,
};

function sanitizeLabel(raw: string, fallback: string): string {
  const cleaned = stripAnsi(raw).replace(/\s+/gu, " ").trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

export function buildAgentTree(
  root: ConversationState,
  options: {
    readonly rootName?: string;
    readonly nowMs?: number;
    readonly readOnlyIds?: ReadonlySet<string>;
    readonly closedIds?: ReadonlySet<string>;
    readonly canWriteChild?: boolean;
  } = {},
): AgentTreeNode[] {
  const nowMs = options.nowMs ?? Date.now();
  const canWriteChild = options.canWriteChild ?? false;
  const readOnlyIds = options.readOnlyIds;
  const closedIds = options.closedIds;
  const nodes: AgentTreeNode[] = [];
  const seen = new Set<string>();

  const rootStatus = nodeStatus(root, nowMs);
  nodes.push({
    id: ROOT_AGENT_ID,
    name: sanitizeLabel(options.rootName ?? "main", "main"),
    depth: 0,
    status: rootStatus.status,
    ...(rootStatus.elapsedMs !== undefined && { elapsedMs: rootStatus.elapsedMs }),
    conversation: root,
    readOnly: false,
  });

  const visit = (state: ConversationState, depth: number): void => {
    const parentTables = sessionTables(state.view);
    const liveChildren: AgentTreeNode[] = [];
    for (const agent of Object.values(state.agents)) {
      if (
        agent.observation.status === "not-followed" ||
        agent.observation.status === "unavailable" ||
        closedIds?.has(agent.sessionId) === true ||
        seen.has(agent.sessionId)
      ) {
        continue;
      }
      const parentTask = agent.taskId === undefined ? undefined : parentTables.tasks[agent.taskId];
      if (parentTask?.status === "ended") continue;
      const child = agent.observation.conversation;
      const childTables = sessionTables(child.view);
      if (childTables.session.status === "ended") continue;
      const childStatus = nodeStatus(child, nowMs);
      if (
        !agent.observation.caughtUp &&
        childStatus.status === "idle" &&
        child.messages.length === 0
      ) {
        continue;
      }
      seen.add(agent.sessionId);
      const activity = latestChildActivity(child) ?? firstUserPromptSummary(child);
      liveChildren.push({
        id: agent.sessionId,
        name: sanitizeLabel(agent.name, "agent"),
        depth,
        status: childStatus.status,
        ...(activity !== undefined && { activity }),
        ...(childStatus.elapsedMs !== undefined && { elapsedMs: childStatus.elapsedMs }),
        conversation: child,
        readOnly: !canWriteChild || readOnlyIds?.has(agent.sessionId) === true,
      });
    }
    liveChildren.sort((a, b) => STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status]);
    for (const childNode of liveChildren) {
      nodes.push(childNode);
      visit(childNode.conversation, depth + 1);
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
      const cleaned = stripAnsi(part.text).replace(/\s+/gu, " ").trim();
      if (cleaned.length === 0 || cleaned.startsWith("You are the subagent ")) continue;
      return truncate(cleaned, 44);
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
        return sanitizeLabel(part.name, "tool");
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
  if (activeTurn(state.view) !== undefined) return { status: "working" };
  const tables = sessionTables(state.view);
  const latestTurn =
    tables.session.latestTurnId === undefined
      ? undefined
      : tables.turns[tables.session.latestTurnId];
  if (tables.session.outcome === "failed" || latestTurn?.outcome === "failed") {
    return { status: "error" };
  }
  let hasRunningTask = false;
  let earliest: number | undefined;
  for (const task of Object.values(tables.tasks)) {
    if (task.status !== "running") continue;
    hasRunningTask = true;
    const started =
      typeof task.startedAt === "number"
        ? task.startedAt
        : typeof task.startedAt === "string"
          ? Date.parse(task.startedAt)
          : Number.NaN;
    if (Number.isFinite(started)) {
      earliest = earliest === undefined ? started : Math.min(earliest, started);
    }
  }
  if (hasRunningTask) {
    const elapsedMs = earliest === undefined ? undefined : Math.max(0, nowMs - earliest);
    return elapsedMs === undefined ? { status: "working" } : { status: "working", elapsedMs };
  }
  if (tables.session.status === "ended") {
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

export function clampAgentIndex(nodes: readonly AgentTreeNode[], index: number): number {
  if (nodes.length === 0) return 0;
  return Math.max(0, Math.min(index, nodes.length - 1));
}

export function formatRailHeader(
  title: string,
  rightHint: string,
  width: number,
  theme: Theme,
): string {
  const c = theme.colors;
  const dash = theme.glyph.dash;
  const safeWidth = Math.max(1, width - 1);
  const left = `${dash}${dash} ${title} `;
  const right = rightHint.length > 0 ? ` ${rightHint} ${dash}${dash}` : "";
  const fill = safeWidth - visibleLength(left) - visibleLength(right);
  if (fill >= 1) {
    return c.dim(`${left}${dash.repeat(fill)}${right}`);
  }
  return clipVisible(
    c.dim(`${left}${dash.repeat(Math.max(0, safeWidth - visibleLength(left)))}`),
    safeWidth,
  );
}

function treePrefixes(nodes: readonly AgentTreeNode[], unicode: boolean): string[] {
  const branch = unicode ? "├ " : "|-";
  const last = unicode ? "└ " : "`-";
  const pipe = unicode ? "│ " : "| ";
  const prefixes: string[] = [];

  for (let i = 0; i < nodes.length; i += 1) {
    const depth = nodes[i]!.depth;
    if (depth === 0) {
      prefixes.push("");
      continue;
    }
    const hasSiblingAt = (level: number): boolean => {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const nextDepth = nodes[j]!.depth;
        if (nextDepth < level) return false;
        if (nextDepth === level) return true;
      }
      return false;
    };
    let prefix = "";
    for (let level = 1; level < depth; level += 1) {
      prefix += hasSiblingAt(level) ? pipe : "  ";
    }
    prefix += hasSiblingAt(depth) ? branch : last;
    prefixes.push(prefix);
  }
  return prefixes;
}

export function renderAgentRailRows(input: {
  readonly nodes: readonly AgentTreeNode[];
  readonly activeAgentId?: string;
  readonly title?: string;
  readonly selecting: boolean;
  readonly selectedIndex?: number;
  readonly query?: string;
  readonly closeArmedId?: string;
  readonly showAgentsHint?: boolean;
  readonly width: number;
  readonly maxRows?: number;
  readonly theme: Theme;
}): string[] {
  const { nodes, selecting, closeArmedId, width, theme } = input;
  const activeAgentId = input.activeAgentId ?? ROOT_AGENT_ID;
  const railTitle = input.title ?? "Agents";
  const query = input.query ?? "";
  const c = theme.colors;
  const safeWidth = Math.max(1, width - 1);
  const limit = Math.max(1, input.maxRows ?? 8);
  const rule = c.dim(theme.glyph.dash.repeat(safeWidth));
  const topRail = selecting
    ? formatRailHeader(
        query.length > 0 ? `${railTitle} · ${query}` : railTitle,
        "Enter focus · Esc back",
        width,
        theme,
      )
    : formatRailHeader(
        railTitle,
        input.showAgentsHint === true ? `${theme.glyph.arrowDown} agents` : "",
        width,
        theme,
      );
  const out: string[] = [topRail];

  if (nodes.length === 0) {
    out.push(clipVisible(`  ${c.dim("No matching agents")}`, safeWidth), rule);
    return out;
  }

  const prefixes = treePrefixes(nodes, theme.unicode);
  const clamped = clampAgentIndex(nodes, input.selectedIndex ?? 0);
  const visibleCount = Math.min(limit, nodes.length);
  const top = selecting
    ? Math.max(0, Math.min(clamped - visibleCount + 1, nodes.length - visibleCount))
    : 0;

  for (let i = top; i < top + visibleCount; i += 1) {
    const node = nodes[i]!;
    const focused = selecting ? i === clamped : node.id === activeAgentId;
    const prefix = c.dim(prefixes[i]!);
    const title = truncate(node.name, Math.min(52, Math.max(12, safeWidth - 20)));
    const styledName = focused
      ? c.bold(title)
      : node.status === "approval"
        ? c.yellow(title)
        : c.dim(title);
    const detail = node.activity !== undefined ? c.dim(` ${theme.glyph.dot} ${node.activity}`) : "";
    const statusText =
      selecting && focused && closeArmedId === node.id
        ? c.yellow("Backspace again to close")
        : formatNodeStatus(node, theme, focused);
    const left = `  ${prefix}${styledName}${detail}`;
    const rightWidth = visibleLength(statusText);
    const gap = safeWidth - visibleLength(left) - rightWidth;
    if (gap >= 2) {
      out.push(clipVisible(`${left}${" ".repeat(gap)}${statusText}`, safeWidth));
    } else {
      const compactLeft = `  ${prefix}${styledName}`;
      const compactGap = safeWidth - visibleLength(compactLeft) - rightWidth;
      out.push(
        compactGap >= 2
          ? clipVisible(`${compactLeft}${" ".repeat(compactGap)}${statusText}`, safeWidth)
          : clipVisible(`${compactLeft}  ${statusText}`, safeWidth),
      );
    }
  }

  const hidden = nodes.length - (top + visibleCount);
  if (!selecting && hidden > 0) {
    out.push(clipVisible(`  ${c.dim(`${theme.glyph.ellipsis} +${hidden} more`)}`, safeWidth));
  }

  out.push(rule);
  return out;
}

function formatNodeStatus(node: AgentTreeNode, theme: Theme, emphasized = false): string {
  const c = theme.colors;
  const style = (text: string) => (emphasized ? c.bold(text) : c.dim(text));
  switch (node.status) {
    case "approval":
      return c.yellow("approval needed");
    case "working":
      return style(
        node.elapsedMs !== undefined && node.elapsedMs >= 1000
          ? `working ${formatTurnDuration(Math.floor(node.elapsedMs / 1000) * 1000)}`
          : "working",
      );
    case "done":
      return style("done");
    case "error":
      return c.red("error");
    case "idle":
      return style("idle");
  }
}

export function renderAgentBreadcrumb(input: {
  readonly rootName: string;
  readonly agentName: string;
  readonly readOnly: boolean;
  readonly working?: boolean;
  readonly width: number;
  readonly theme: Theme;
}): string {
  const { rootName, agentName, readOnly, working, width, theme } = input;
  const c = theme.colors;
  const left = `  ${c.dim(rootName)} ${c.dim(theme.glyph.pointer)} ${agentName}${readOnly ? c.dim(" · read-only") : ""}`;
  const right = c.dim(working === true && !readOnly ? "Esc cancel" : "Esc back");
  const gap = width - visibleLength(left) - visibleLength(right);
  if (gap >= 2) {
    return clipVisible(`${left}${" ".repeat(gap)}${right}`, width);
  }
  return clipVisible(left, width);
}
