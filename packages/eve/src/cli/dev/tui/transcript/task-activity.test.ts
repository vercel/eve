import { describe, expect, it } from "vitest";
import { stripAnsi, visibleLength } from "#shared/terminal-text.js";
import { renderCompactTaskStrip, type TaskEntry } from "./task-activity.js";
import { createTheme } from "../terminal/theme.js";

const theme = createTheme({ color: false, unicode: true });
const task = (name: string, children: readonly TaskEntry[] = []): TaskEntry => ({
  callId: name,
  kind: "agent",
  name,
  toolName: name,
  input: {},
  label: undefined,
  purpose: "Find Alice's notes",
  startedAtMs: 0,
  childTools: new Map(),
  children,
});

describe("renderCompactTaskStrip", () => {
  it("renders a borderless 1-line-per-task live list with attention first and agents hint", () => {
    const approval = task("reviewer");
    approval.childTools.set("approve", {
      kind: "tool",
      title: "bash",
      status: "approval",
      live: false,
    });
    const generic = { ...task("agent"), purpose: "Review PR #8452" };
    const rows = renderCompactTaskStrip([generic, approval], {
      width: 64,
      theme,
      nowMs: 12_000,
      showAgentsHint: true,
    }).map(stripAnsi);

    expect(rows).toEqual([
      "─".repeat(64),
      "  ⚠ reviewer · Needs your approval: bash",
      "  ● agent · Review PR #8452",
      "                                                        ↓ agents",
      "─".repeat(64),
      "",
    ]);
  });

  it("caps overflow tasks and clips to narrow widths", () => {
    expect(renderCompactTaskStrip([], { width: 40, theme })).toEqual([]);
    const rows = renderCompactTaskStrip([task("one"), task("two"), task("three")], {
      width: 24,
      theme,
      maxTasks: 2,
      showAgentsHint: true,
    }).map(stripAnsi);

    expect(rows.every((row) => visibleLength(row) <= 24)).toBe(true);
    expect(rows.join("\n")).toContain("+1 more");
  });
});
