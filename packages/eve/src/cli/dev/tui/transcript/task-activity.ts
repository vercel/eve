import type { Block, TaskKind } from "./block-types.js";
import { agentTaskLabel, isSelfModificationAgent } from "./tool-presentation.js";
import type { Theme } from "../terminal/theme.js";
import { formatTurnDuration } from "../session/format-metrics.js";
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

function flattenTasks(entries: readonly TaskEntry[]): TaskEntry[] {
  const rows: TaskEntry[] = [];
  const visit = (tasks: readonly TaskEntry[]): void => {
    for (const entry of tasks) {
      rows.push(entry);
      if (entry.children !== undefined) visit(entry.children);
    }
  };
  visit(entries);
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
  const tasks = flattenTasks(entries);
  const attention = tasks.filter((entry) => currentActivity(entry).attention);
  const ordered = [...attention, ...tasks.filter((entry) => !attention.includes(entry))];
  const limit = Math.max(1, options.maxTasks ?? 6);
  const shown = ordered.slice(0, limit);
  const rows: string[] = [];

  for (const entry of shown) {
    const activity = currentActivity(entry);
    const glyph = activity.attention
      ? c.yellow(theme.glyph.warning)
      : c.dim(theme.glyph.connection);
    const title = truncate(entry.name, Math.min(60, Math.max(12, width - 16)));
    const detailText =
      activity.text.length > 0
        ? activity.text
        : entry.purpose !== undefined && entry.purpose.length > 0
          ? truncate(entry.purpose, 44)
          : "";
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

  const rule = c.dim(theme.glyph.dash.repeat(Math.max(1, width)));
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

  return [rule, ...rows, rule, ""];
}
