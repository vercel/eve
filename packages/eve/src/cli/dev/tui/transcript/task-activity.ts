import type { Block, TaskKind } from "./block-types.js";
import { agentTaskLabel, isSelfModificationAgent } from "./tool-presentation.js";
import type { Theme } from "../terminal/theme.js";
import { formatTurnDuration } from "../session/format-metrics.js";
import { renderTransientDrawer } from "../modals/flow-drawer.js";
import { truncate } from "./tool-format.js";
import { clipVisible, visibleLength } from "#shared/terminal-text.js";

export type { TaskKind } from "./block-types.js";

export interface TaskEntry {
  readonly callId: string;
  readonly kind: TaskKind;
  readonly name: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly label: string | undefined;
  readonly startedAtMs: number;
  readonly purpose?: string;
  readonly children?: readonly TaskEntry[];
  readonly omittedTasks?: number;
  readonly omittedAttention?: boolean;
  step?: string;
  finishing?: boolean;
  readonly childTools: Map<string, Block>;
}

const maxPanelRows = 15;

export function waitingLabel(entries: readonly TaskEntry[]): string {
  if (entries.length === 1 && isSelfModificationAgent(entries[0]!.toolName)) {
    return "Modifying your agent";
  }
  const names = entries.map(taskLabel);
  if (names.length === 1) return `Waiting for ${names[0]!}`;
  if (names.length === 2) return `Waiting for ${names[0]!} and ${names[1]!}`;
  return `Waiting for ${String(names.length)} tasks`;
}

export function signInLabel(names: readonly string[]): string {
  const unique = [...new Set(names)];
  if (unique.length === 1) return `Waiting for sign-in to ${unique[0]!}`;
  if (unique.length === 2) return `Waiting for sign-in to ${unique[0]!} and ${unique[1]!}`;
  return `Waiting for ${String(unique.length)} sign-ins`;
}

function currentActivity(entry: TaskEntry): { text: string; attention: boolean } {
  if (entry.finishing === true) return { text: "Finishing", attention: false };
  const tools = [...entry.childTools.values()];
  const awaiting = tools.findLast((tool) => tool.status === "approval");
  if (awaiting !== undefined) {
    return { text: `Needs your approval: ${awaiting.title ?? "tool"}`, attention: true };
  }
  const running = tools.findLast((tool) => tool.status === "running");
  if (running !== undefined) return { text: running.title ?? "Working", attention: false };
  const latest = tools.at(-1);
  if (latest?.title !== undefined) return { text: latest.title, attention: false };
  if (entry.step !== undefined) return { text: entry.step, attention: false };
  return { text: "", attention: false };
}

function taskLabel(entry: TaskEntry): string {
  if (entry.kind !== "agent") return entry.name;
  return agentTaskLabel(entry.name);
}

function panelEntries(
  entries: readonly TaskEntry[],
): Array<{ entry: TaskEntry; path: TaskEntry[] }> {
  const rows: Array<{ entry: TaskEntry; path: TaskEntry[] }> = [];
  const visit = (tasks: readonly TaskEntry[], path: TaskEntry[]): void => {
    for (const entry of tasks) {
      rows.push({ entry, path });
      visit(entry.children ?? [], [...path, entry]);
    }
  };
  visit(entries, []);
  return rows;
}

export function renderCompactTaskStrip(
  entries: readonly TaskEntry[],
  options: {
    readonly width: number;
    readonly theme: Theme;
    readonly nowMs?: number;
    readonly showAgentsHint?: boolean;
    readonly maxTasks?: number;
  },
): string[] {
  if (entries.length === 0) return [];
  const { width, theme } = options;
  const nowMs = options.nowMs ?? Date.now();
  const c = theme.colors;
  const tasks = panelEntries(entries);
  const attention = tasks.filter(({ entry }) => currentActivity(entry).attention);
  const ordered = [...attention, ...tasks.filter((task) => !attention.includes(task))];
  const limit = Math.max(1, options.maxTasks ?? 6);
  const shown = ordered.slice(0, limit);
  const rows: string[] = [];

  for (const { entry } of shown) {
    const activity = currentActivity(entry);
    const glyph = activity.attention
      ? c.yellow(theme.glyph.warning)
      : c.dim(theme.glyph.connection);
    const generic =
      entry.name === "agent" ||
      entry.name.startsWith("agent:") ||
      entry.name === "subagent" ||
      entry.name.startsWith("subagent:");
    const title =
      generic && entry.purpose !== undefined && entry.purpose.length > 0
        ? truncate(entry.purpose, 44)
        : entry.name;
    const detailText =
      activity.text.length > 0 ? activity.text : generic ? "" : (entry.purpose ?? "");
    const detail =
      detailText.length > 0
        ? activity.attention
          ? ` ${c.dim(theme.glyph.dot)} ${c.yellow(detailText)}`
          : c.dim(` ${theme.glyph.dot} ${detailText}`)
        : "";
    const elapsed =
      entry.startedAtMs > 0
        ? c.dim(
            formatTurnDuration(Math.max(0, Math.floor((nowMs - entry.startedAtMs) / 1000) * 1000)),
          )
        : "";
    const left = `  ${glyph} ${activity.attention ? title : c.dim(title)}${detail}`;
    const gap = elapsed.length > 0 ? width - visibleLength(left) - visibleLength(elapsed) : -1;
    if (gap >= 2) {
      rows.push(clipVisible(`${left}${" ".repeat(gap)}${elapsed}`, width));
    } else if (elapsed.length > 0) {
      const compactLeft = `  ${glyph} ${activity.attention ? title : c.dim(title)}`;
      const compactGap = width - visibleLength(compactLeft) - visibleLength(elapsed);
      rows.push(
        compactGap >= 2
          ? clipVisible(`${compactLeft}${" ".repeat(compactGap)}${elapsed}`, width)
          : clipVisible(compactLeft, width),
      );
    } else {
      rows.push(clipVisible(left, width));
    }
  }

  const hidden = ordered.length - shown.length;
  if (hidden > 0 || options.showAgentsHint === true) {
    const left = hidden > 0 ? `  ${c.dim(`${theme.glyph.ellipsis} +${hidden} more`)}` : "";
    const hint = options.showAgentsHint === true ? c.dim(`${theme.glyph.arrowDown} agents`) : "";
    if (hint.length > 0) {
      const gap = width - visibleLength(left) - visibleLength(hint);
      rows.push(
        gap >= 2
          ? clipVisible(`${left}${" ".repeat(gap)}${hint}`, width)
          : clipVisible(left || `  ${hint}`, width),
      );
    } else if (left.length > 0) {
      rows.push(clipVisible(left, width));
    }
  }

  rows.push("");
  return rows;
}

export function renderTaskPanelRows(
  entries: readonly TaskEntry[],
  options: {
    readonly width: number;
    readonly theme: Theme;
    readonly nowMs: number;
    readonly activity?: string;
    readonly turnElapsedMs?: number;
    readonly maxRows?: number;
  },
): string[] {
  if (entries.length === 0) return [];
  const { width, theme, nowMs } = options;
  const c = theme.colors;
  const tasks = panelEntries(entries);
  const omitted = tasks.reduce((count, { entry }) => count + (entry.omittedTasks ?? 0), 0);
  const omittedAttention = tasks.some(({ entry }) => entry.omittedAttention);
  const total = tasks.length + omitted;
  const budget = Math.max(2, Math.min(maxPanelRows, options.maxRows ?? maxPanelRows));
  const padded = budget >= 5;
  const contentBudget = Math.max(0, budget - (padded ? 4 : 2));
  const overflow = omitted > 0 || tasks.length * 2 > contentBudget;
  const capacity = Math.max(0, Math.floor((contentBudget - (overflow ? 1 : 0)) / 2));
  const attention = tasks.filter(({ entry }) => currentActivity(entry).attention);
  const selected = new Set(
    [...attention, ...tasks.filter((task) => !attention.includes(task))].slice(0, capacity),
  );
  const shown = tasks.filter((task) => selected.has(task));
  const groups: string[][] = [];
  for (const { entry, path } of shown) {
    const nested = path.length > 0;
    if (!nested || groups.length === 0) groups.push([]);
    const rows = groups.at(-1)!;
    const lead = `  ${nested ? `${theme.glyph.corner} ` : ""}`;
    const parentShown = shown.some((task) => task.entry === path.at(-1));
    const owners = parentShown ? path.slice(1) : path;
    const ownership =
      owners.length > 0
        ? `${owners.map(taskLabel).join(` ${theme.glyph.arrow} `)} ${theme.glyph.arrow} `
        : "";
    const elapsed = formatTurnDuration(nowMs - entry.startedAtMs);
    rows.push(
      clipVisible(`${lead}${c.bold(`${ownership}${taskLabel(entry)}`)} ${c.dim(elapsed)}`, width),
    );
    const activity = currentActivity(entry);
    const detailLead = `    ${nested ? "  " : ""}${c.dim(theme.glyph.elbow)} `;
    const text = truncate(activity.text, Math.max(0, width - visibleLength(detailLead)));
    const color = activity.attention ? c.yellow : c.dim;
    if (text.length > 0) rows.push(clipVisible(`${detailLead}${color(text)}`, width));
  }
  const hidden = total - shown.length;
  const dense = groups.flat();
  const spaced = groups.flatMap((group, index) => (index === 0 ? group : ["", ...group]));
  const rows = spaced.length + (hidden > 0 ? 1 : 0) <= contentBudget ? spaced : dense;
  if (hidden > 0 && rows.length < contentBudget) {
    const summary = `${theme.glyph.ellipsis} ${omitted > 0 ? "at least " : ""}${hidden} more working${omittedAttention ? " · Approval needed" : ""}`;
    rows.push(clipVisible(`  ${omittedAttention ? c.yellow(summary) : c.dim(summary)}`, width));
  }
  return renderTransientDrawer(
    rows,
    [],
    theme,
    width,
    `${options.activity ?? "Working"} ${theme.glyph.dot} ${total}${omitted > 0 ? "+" : ""} ${total === 1 ? "task" : "tasks"}${options.turnElapsedMs === undefined ? "" : ` ${theme.glyph.dot} ${formatTurnDuration(options.turnElapsedMs)}`}`,
    !padded,
    "left",
  ).rows;
}
