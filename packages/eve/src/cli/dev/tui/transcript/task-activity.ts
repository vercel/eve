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
    readonly showAgentsHint?: boolean;
  },
): string[] {
  if (entries.length === 0) return [];
  const { width, theme } = options;
  const c = theme.colors;
  const tasks = panelEntries(entries);
  const attention = tasks.filter(({ entry }) => currentActivity(entry).attention);
  const ordered = [...attention, ...tasks.filter((task) => !attention.includes(task))];
  const chips: string[] = [];
  for (const { entry } of ordered) {
    const label = entry.name;
    chips.push(
      currentActivity(entry).attention ? c.yellow(`${theme.glyph.warning} ${label}`) : c.dim(label),
    );
  }
  const sep = c.dim(` ${theme.glyph.dot} `);
  const hint = options.showAgentsHint === true ? c.dim(`${theme.glyph.arrowDown} agents`) : "";
  const hintWidth = hint.length > 0 ? visibleLength(hint) + 2 : 0;
  const leftBudget = Math.max(1, width - 2 - hintWidth);

  let left = "";
  let shown = 0;
  for (const chip of chips) {
    const candidate = left.length === 0 ? chip : `${left}${sep}${chip}`;
    if (shown > 0 && visibleLength(candidate) > leftBudget) break;
    left = candidate;
    shown += 1;
  }
  const hidden = chips.length - shown;
  if (hidden > 0) {
    const more = c.dim(`+${hidden}`);
    if (visibleLength(`${left}${sep}${more}`) <= leftBudget) {
      left = `${left}${sep}${more}`;
    }
  }

  const body = `  ${left}`;
  if (hint.length > 0) {
    const gap = width - visibleLength(body) - visibleLength(hint);
    if (gap >= 2) {
      return [clipVisible(`${body}${" ".repeat(gap)}${hint}`, width), ""];
    }
  }
  return [clipVisible(body, width), ""];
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
