import { describe, expect, it } from "vitest";

import type { PromptOption } from "./prompt-ui.js";
import {
  filterOptions,
  initialSelectState,
  orderedSelection,
  reduceSelect,
  reduceSelectForKey,
  selectIntentForKey,
  searchActionQuery,
  selectValueAtCursor,
  type SelectContext,
  type SelectState,
} from "./select-state.js";

const OPTIONS: PromptOption<string>[] = [
  { value: "anthropic/claude", label: "Claude", hint: "Anthropic" },
  { value: "openai/gpt", label: "GPT", hint: "OpenAI" },
  { value: "google/gemini", label: "Gemini", hint: "Google" },
];

const initial: SelectState = { filter: "", cursor: 0, selected: new Set() };

function context(overrides: Partial<SelectContext> = {}): SelectContext {
  return { options: OPTIONS, ...overrides };
}

describe("filterOptions", () => {
  it("returns every option for an empty filter", () => {
    expect(filterOptions(OPTIONS, "")).toHaveLength(3);
    expect(filterOptions(OPTIONS, "   ")).toHaveLength(3);
  });

  it("matches case-insensitively against label, value, and hint", () => {
    expect(filterOptions(OPTIONS, "CLAUDE").map((o) => o.value)).toEqual(["anthropic/claude"]);
    expect(filterOptions(OPTIONS, "openai").map((o) => o.value)).toEqual(["openai/gpt"]);
    expect(filterOptions(OPTIONS, "google").map((o) => o.value)).toEqual(["google/gemini"]);
  });

  it("matches focus-only hints", () => {
    const options: PromptOption<string>[] = [
      {
        value: "web",
        label: "Web Chat",
        completed: true,
        focusHint: "Already installed",
      },
    ];
    expect(filterOptions(options, "installed")).toEqual(options);
  });

  it("matches hidden keywords without filtering out trailing actions", () => {
    const option = { value: "blooio", label: "Blooio", keywords: ["iMessage", "SMS"] };
    const done = { value: "done", label: "Done", trailingAction: true, keywords: ["iMessage"] };
    expect(filterOptions([option, done], " IMESSAGE ")).toEqual([option, done]);
    expect(filterOptions([option, done], "sms")).toEqual([option, done]);
    expect(filterOptions([option, done], "email")).toEqual([done]);
  });

  it("returns nothing when no option matches", () => {
    const done = { value: "done", label: "Done", trailingAction: true };
    expect(filterOptions([...OPTIONS, done], "zzz")).toEqual([done]);
  });

  it("appends the search action after local matches", () => {
    const visible = filterOptions(
      [
        { value: "veto", label: "veto" },
        { value: "done", label: "Done", trailingAction: true },
      ],
      "v",
      { label: (query) => `Search for '${query}'` },
    );

    expect(visible.map((option) => option.label)).toEqual(["veto", "Search for 'v'", "Done"]);
    expect(searchActionQuery(visible[1]?.value ?? "")).toBe("v");
  });

  it("keeps featured options out of filtering: an empty query still returns the full list", () => {
    const options: PromptOption<string>[] = [
      { value: "anthropic/claude", label: "Claude", featured: true },
      { value: "openai/gpt", label: "GPT" },
      { value: "google/gemini", label: "Gemini" },
    ];
    expect(filterOptions(options, "")).toHaveLength(3);
    expect(filterOptions(options, "g").map((o) => o.value)).toEqual([
      "openai/gpt",
      "google/gemini",
    ]);
  });

  it("matches queries containing spaces", () => {
    const options: PromptOption<string>[] = [
      { value: "a", label: "Claude Sonnet 5" },
      { value: "b", label: "Claude Opus 4.8" },
    ];
    expect(filterOptions(options, "claude s").map((o) => o.value)).toEqual(["a"]);
  });
});

describe("reduceSelect", () => {
  it("appends typed characters and re-homes the cursor", () => {
    const next = reduceSelect({ ...initial, cursor: 2 }, { type: "char", char: "g" }, context());
    expect(next.filter).toBe("g");
    expect(next.cursor).toBe(0);
  });

  it("keeps marked values while the query changes", () => {
    const marked: SelectState = { filter: "", cursor: 0, selected: new Set(["openai/gpt"]) };
    expect([...reduceSelect(marked, { type: "char", char: "x" }, context()).selected]).toEqual([
      "openai/gpt",
    ]);
  });

  it("backspaces one grapheme and ignores an empty filter", () => {
    expect(reduceSelect(initial, { type: "backspace" }, context())).toBe(initial);
    const state = { filter: "😀", cursor: 0, selected: new Set<string>() };
    expect(reduceSelect(state, { type: "backspace" }, context()).filter).toBe("");
  });

  it("deletes to the previous readline-style word boundary", () => {
    expect(reduceSelect(initial, { type: "delete-word-backward" }, context())).toBe(initial);
    const state = { filter: "one,  two_three 世界", cursor: 2, selected: new Set<string>() };
    const next = reduceSelect(state, { type: "delete-word-backward" }, context());
    expect(next.filter).toBe("one,  two_three ");
    expect(next.cursor).toBe(0);
  });

  it("wraps the cursor across the visible list", () => {
    expect(reduceSelect(initial, { type: "up" }, context()).cursor).toBe(2);
    expect(reduceSelect({ ...initial, cursor: 2 }, { type: "down" }, context()).cursor).toBe(0);
  });

  it("skips disabled entries while navigating", () => {
    const ctx = context({
      options: [
        { value: "a", label: "A" },
        { value: "b", label: "B", disabled: true },
        { value: "c", label: "C" },
      ],
    });
    expect(reduceSelect({ ...initial, cursor: 0 }, { type: "down" }, ctx).cursor).toBe(2);
    expect(reduceSelect({ ...initial, cursor: 0 }, { type: "up" }, ctx).cursor).toBe(2);
  });

  it("lets the cursor focus completed entries", () => {
    const ctx = context({
      options: [
        { value: "installed", label: "Installed", completed: true },
        { value: "available", label: "Available" },
      ],
    });
    expect(reduceSelect({ ...initial, cursor: 1 }, { type: "up" }, ctx).cursor).toBe(0);
  });

  it("does not move the cursor when nothing is visible", () => {
    const state = { ...initial, filter: "zzz" };
    expect(reduceSelect(state, { type: "down" }, context())).toBe(state);
  });

  it("toggles the highlighted entry into and out of the marked set", () => {
    const marked = reduceSelect({ ...initial, cursor: 1 }, { type: "toggle" }, context());
    expect([...marked.selected]).toEqual(["openai/gpt"]);
    expect([...reduceSelect(marked, { type: "toggle" }, context()).selected]).toEqual([]);
  });

  it("does not toggle a disabled entry", () => {
    const ctx = context({ options: [{ value: "a", label: "A", disabled: true }] });
    expect(reduceSelect(initial, { type: "toggle" }, ctx).selected.size).toBe(0);
  });

  it("does not toggle a completed entry", () => {
    const ctx = context({
      options: [{ value: "installed", label: "Installed", completed: true }],
    });
    expect(reduceSelect(initial, { type: "toggle" }, ctx).selected.size).toBe(0);
  });

  it("skips locked entries while navigating", () => {
    const ctx = context({
      options: [
        { value: "a", label: "A" },
        { value: "b", label: "B", locked: true },
        { value: "c", label: "C" },
      ],
    });
    expect(reduceSelect({ ...initial, cursor: 0 }, { type: "down" }, ctx).cursor).toBe(2);
    expect(reduceSelect({ ...initial, cursor: 0 }, { type: "up" }, ctx).cursor).toBe(2);
  });

  it("does not unmark a locked entry", () => {
    const ctx = context({ options: [{ value: "a", label: "A", locked: true }] });
    const seeded: SelectState = { filter: "", cursor: 0, selected: new Set(["a"]) };
    expect([...reduceSelect(seeded, { type: "toggle" }, ctx).selected]).toEqual(["a"]);
  });

  it("includes the Submit row in the navigation cycle when enabled", () => {
    const ctx = context({ submitRow: true });
    expect(reduceSelect({ ...initial, cursor: 2 }, { type: "down" }, ctx).cursor).toBe(3);
    expect(reduceSelect({ ...initial, cursor: 3 }, { type: "down" }, ctx).cursor).toBe(0);
    expect(reduceSelect({ ...initial, cursor: 0 }, { type: "up" }, ctx).cursor).toBe(3);
  });

  it("ignores toggle on the Submit row", () => {
    const ctx = context({ submitRow: true });
    const state: SelectState = { filter: "", cursor: 3, selected: new Set(["openai/gpt"]) };
    expect([...reduceSelect(state, { type: "toggle" }, ctx).selected]).toEqual(["openai/gpt"]);
  });

  it("re-homes onto the Submit row when a filter hides every option", () => {
    const next = reduceSelect(initial, { type: "char", char: "z" }, context({ submitRow: true }));
    expect(next.cursor).toBe(0);
    expect(selectValueAtCursor(filterOptions(OPTIONS, next.filter), next.cursor)).toBeUndefined();
  });
});

describe("initialSelectState", () => {
  it("homes the cursor on a matching default", () => {
    expect(initialSelectState({ options: OPTIONS, defaultValue: "google/gemini" })).toEqual({
      filter: "",
      cursor: 2,
      selected: new Set(),
    });
  });

  it("falls back to the first selectable entry without a default", () => {
    const state = initialSelectState({
      options: [
        { value: "a", label: "A", disabled: true },
        { value: "b", label: "B" },
      ],
    });
    expect(state.cursor).toBe(1);
  });

  it("seeds the marked set from initialValues", () => {
    expect([
      ...initialSelectState({ options: OPTIONS, initialValues: ["openai/gpt"] }).selected,
    ]).toEqual(["openai/gpt"]);
  });

  it("seeds locked options as selected and skips them with the cursor", () => {
    const state = initialSelectState({
      options: [
        { value: "a", label: "A" },
        { value: "b", label: "B", locked: true },
      ],
    });
    expect([...state.selected]).toEqual(["b"]);
    expect(state.cursor).toBe(0);
  });

  it("homes onto the Submit row when every option is disabled", () => {
    const state = initialSelectState({
      options: [
        { value: "a", label: "A", disabled: true },
        { value: "b", label: "B", disabled: true },
      ],
      submitRow: true,
    });
    expect(state.cursor).toBe(2);
  });

  it("merges locked options with initialValues", () => {
    const state = initialSelectState({
      options: [
        { value: "a", label: "A" },
        { value: "b", label: "B", locked: true },
      ],
      initialValues: ["a"],
    });
    expect([...state.selected].sort()).toEqual(["a", "b"]);
  });
});

describe("selectValueAtCursor / orderedSelection", () => {
  it("reads the highlighted value, or undefined when it is not actionable", () => {
    expect(selectValueAtCursor(OPTIONS, 1)).toBe("openai/gpt");
    expect(selectValueAtCursor([{ value: "a", label: "A", disabled: true }], 0)).toBeUndefined();
    expect(selectValueAtCursor([{ value: "a", label: "A", locked: true }], 0)).toBeUndefined();
    expect(selectValueAtCursor([{ value: "a", label: "A", completed: true }], 0)).toBeUndefined();
  });

  it("orders the marked set to match the option list", () => {
    expect(orderedSelection(OPTIONS, new Set(["google/gemini", "anthropic/claude"]))).toEqual([
      "anthropic/claude",
      "google/gemini",
    ]);
  });
});

describe("selectIntentForKey", () => {
  it("shares cancellation, navigation, repaint, and submit semantics", () => {
    expect(selectIntentForKey({ type: "escape" })).toEqual({ kind: "cancel" });
    expect(selectIntentForKey({ type: "ctrl-c" })).toEqual({ kind: "cancel" });
    expect(selectIntentForKey({ type: "up" })).toEqual({ kind: "move", direction: "up" });
    expect(selectIntentForKey({ type: "down" })).toEqual({ kind: "move", direction: "down" });
    expect(selectIntentForKey({ type: "ctrl-p" })).toEqual({ kind: "move", direction: "up" });
    expect(selectIntentForKey({ type: "ctrl-n" })).toEqual({ kind: "move", direction: "down" });
    expect(
      selectIntentForKey(
        { type: "text", value: "k", framing: "unframed" },
        { textNavigation: true },
      ),
    ).toEqual({ kind: "move", direction: "up" });
    expect(
      selectIntentForKey(
        { type: "text", value: "j", framing: "unframed" },
        { textNavigation: true },
      ),
    ).toEqual({ kind: "move", direction: "down" });
    expect(selectIntentForKey({ type: "ctrl-r" })).toEqual({ kind: "repaint" });
    expect(selectIntentForKey({ type: "enter" })).toEqual({ kind: "submit" });
  });

  it("leaves text-editing keys to the active selection surface", () => {
    expect(selectIntentForKey({ type: "text", value: "a", framing: "unframed" })).toBeUndefined();
    expect(selectIntentForKey({ type: "backspace" })).toBeUndefined();
  });

  it("submits single selects and ignores completed rows", () => {
    const options = [
      { value: "done", label: "Done", completed: true },
      { value: "web", label: "Web Chat" },
    ];
    const completed = initialSelectState({ options });
    expect(
      reduceSelectForKey({
        key: { type: "enter" },
        kind: "single",
        options,
        select: completed,
      }),
    ).toEqual({ kind: "ignore" });

    expect(
      reduceSelectForKey({
        key: { type: "enter" },
        kind: "single",
        options,
        select: { ...completed, cursor: 1 },
      }),
    ).toEqual({ kind: "submit", values: ["web"] });
  });

  it("requires a marked value before submitting a required multi-select", () => {
    const options = [{ value: "web", label: "Web Chat" }];
    const select = initialSelectState({ options, submitRow: true });
    expect(
      reduceSelectForKey({
        key: { type: "enter" },
        kind: "multi",
        options,
        select: { ...select, cursor: 1 },
        required: true,
      }),
    ).toEqual({ kind: "error", message: "Select at least one option, then submit." });
  });

  it("uses j/k navigation only for non-searchable selections", () => {
    const options = [
      { value: "first", label: "First" },
      { value: "second", label: "Second" },
    ];
    const initial = initialSelectState({ options });
    const moved = reduceSelectForKey({
      key: { type: "text", value: "j", framing: "unframed" },
      kind: "single",
      options,
      select: initial,
    });
    expect(moved).toMatchObject({ kind: "update", select: { cursor: 1 } });
    if (moved.kind !== "update") return;
    expect(
      reduceSelectForKey({
        key: { type: "text", value: "k", framing: "unframed" },
        kind: "single",
        options,
        select: moved.select,
      }),
    ).toMatchObject({ kind: "update", select: { cursor: 0 } });

    expect(
      reduceSelectForKey({
        key: { type: "text", value: "j", framing: "unframed" },
        kind: "search",
        options,
        select: initial,
      }),
    ).toMatchObject({ kind: "update", select: { filter: "j" } });
  });

  it("uses Enter to toggle a planner checklist", () => {
    const options = [{ value: "web", label: "Web Chat" }];
    const toggled = reduceSelectForKey({
      key: { type: "enter" },
      kind: "searchable-multi",
      options,
      select: initialSelectState({ options }),
      required: false,
      plannerNavigation: true,
    });
    expect(toggled).toMatchObject({ kind: "update", select: { selected: new Set(["web"]) } });
  });

  it("also uses Space to toggle a planner checklist", () => {
    const options = [{ value: "web", label: "Web Chat" }];
    const toggled = reduceSelectForKey({
      key: { type: "text", value: " ", framing: "unframed" },
      kind: "searchable-multi",
      options,
      select: initialSelectState({ options }),
      required: false,
      plannerNavigation: true,
    });
    expect(toggled).toMatchObject({ kind: "update", select: { selected: new Set(["web"]) } });
  });

  it("applies filter text and submits the visible match", () => {
    const options = [
      { value: "web", label: "Web Chat" },
      { value: "slack", label: "Slack" },
    ];
    const initial = initialSelectState({ options });
    const filtered = reduceSelectForKey({
      key: { type: "text", value: "s", framing: "unframed" },
      kind: "search",
      options,
      select: initial,
    });
    expect(filtered.kind).toBe("update");
    if (filtered.kind !== "update") return;
    expect(filtered.select.filter).toBe("s");
    expect(
      reduceSelectForKey({
        key: { type: "enter" },
        kind: "search",
        options,
        select: filtered.select,
      }),
    ).toEqual({ kind: "submit", values: ["slack"] });
  });

  it("deletes the previous word from searchable filters", () => {
    const options = [{ value: "claude", label: "Claude Sonnet" }];
    const searched = initialSelectState({ options, filter: "claude sonnet" });

    expect(
      reduceSelectForKey({
        key: { type: "alt-backspace" },
        kind: "search",
        options,
        select: searched,
      }),
    ).toMatchObject({ kind: "update", select: { filter: "claude " } });
    expect(
      reduceSelectForKey({
        key: { type: "alt-backspace" },
        kind: "single",
        options,
        select: searched,
      }),
    ).toEqual({ kind: "ignore" });
  });

  it("clears a searchable filter with escape before cancelling the panel", () => {
    const options = [
      { value: "recent", label: "recent-agent" },
      { value: "older", label: "older-agent" },
    ];
    const searched = initialSelectState({ options, filter: "older" });

    expect(
      reduceSelectForKey({
        key: { type: "escape" },
        kind: "search",
        options,
        select: searched,
      }),
    ).toMatchObject({ kind: "update", select: { filter: "", cursor: 0 } });
    expect(
      reduceSelectForKey({
        key: { type: "escape" },
        kind: "search",
        options,
        select: initialSelectState({ options }),
      }),
    ).toEqual({ kind: "cancel" });
  });

  it("applies bracketed-paste text to searchable fields", () => {
    const options = [
      { value: "new-york", label: "New York" },
      { value: "boston", label: "Boston" },
    ];
    const result = reduceSelectForKey({
      key: { type: "text", value: "Boston", framing: "bracketed-paste" },
      kind: "search",
      options,
      select: initialSelectState({ options }),
    });

    expect(result.kind).toBe("update");
    if (result.kind !== "update") return;
    expect(result.select.filter).toBe("Boston");
  });

  it("does not turn pasted j/k into navigation", () => {
    const options = [
      { value: "first", label: "First" },
      { value: "second", label: "Second" },
    ];

    expect(
      reduceSelectForKey({
        key: { type: "text", value: "j", framing: "bracketed-paste" },
        kind: "single",
        options,
        select: initialSelectState({ options }),
      }),
    ).toEqual({ kind: "ignore" });
  });

  it("does not turn a pasted space into a multi-select toggle", () => {
    const options = [{ value: "web", label: "Web Chat" }];
    const select = initialSelectState({ options, submitRow: true });

    expect(
      reduceSelectForKey({
        key: { type: "text", value: " ", framing: "bracketed-paste" },
        kind: "multi",
        options,
        select,
        required: false,
      }),
    ).toEqual({ kind: "ignore" });
  });
});
