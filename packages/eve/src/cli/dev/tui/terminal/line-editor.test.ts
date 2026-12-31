import { describe, expect, it } from "vitest";

import {
  KillRing,
  PromptHistory,
  applyLineEditorKey,
  backspace,
  deleteForward,
  deleteWord,
  deleteWordBackward,
  insert,
  killToEnd,
  killToStart,
  layoutPromptInput,
  lineOf,
  moveEnd,
  moveHome,
  moveLeft,
  movePromptLine,
  moveRight,
  moveWordBackward,
  moveWordForward,
  visibleLine,
} from "./line-editor.js";

describe("line editing", () => {
  it("inserts at the caret and advances it", () => {
    let line = lineOf("helo");
    line = moveLeft(line);
    line = insert(line, "l");
    expect(line).toEqual({ text: "hello", cursor: 4 });
  });

  it("allows newlines only in multiline inputs", () => {
    const paste = { type: "text", value: "one\ntwo", framing: "bracketed-paste" } as const;
    expect(applyLineEditorKey(lineOf(""), paste, { multiline: true })).toEqual({
      text: "one\ntwo",
      cursor: 7,
    });
    expect(applyLineEditorKey(lineOf(""), paste)).toEqual({ text: "one two", cursor: 7 });
    expect(applyLineEditorKey(lineOf("a"), { type: "newline" }, { multiline: true })).toEqual({
      text: "a\n",
      cursor: 2,
    });
    expect(applyLineEditorKey(lineOf("a"), { type: "newline" })).toBeUndefined();
  });

  it("backspaces the character before the caret", () => {
    const line = backspace({ text: "abc", cursor: 2 });
    expect(line).toEqual({ text: "ac", cursor: 1 });
  });

  it("moves and deletes by grapheme instead of UTF-16 code unit", () => {
    const family = "👨‍👩‍👧‍👦";
    const text = `A${family}B`;
    const beforeB = 1 + family.length;

    expect(moveLeft({ text, cursor: beforeB })).toEqual({ text, cursor: 1 });
    expect(moveRight({ text, cursor: 1 })).toEqual({ text, cursor: beforeB });
    expect(backspace({ text, cursor: beforeB })).toEqual({ text: "AB", cursor: 1 });
    expect(deleteForward({ text, cursor: 1 })).toEqual({ text: "AB", cursor: 1 });

    const accented = "Ae\u0301B";
    expect(backspace({ text: accented, cursor: 3 })).toEqual({ text: "AB", cursor: 1 });
  });

  it("keeps the cursor on a grapheme boundary when insertion joins characters", () => {
    expect(insert({ text: "👨👩", cursor: 2 }, "\u200d")).toEqual({
      text: "👨‍👩",
      cursor: 5,
    });
  });

  it("backspace at the start is a no-op", () => {
    const line = { text: "abc", cursor: 0 };
    expect(backspace(line)).toBe(line);
  });

  it("forward-deletes the character at the caret", () => {
    expect(deleteForward({ text: "abc", cursor: 1 })).toEqual({ text: "ac", cursor: 1 });
    const atEnd = { text: "abc", cursor: 3 };
    expect(deleteForward(atEnd)).toBe(atEnd);
  });

  it("moves the caret left/right within bounds", () => {
    expect(moveLeft({ text: "ab", cursor: 0 })).toEqual({ text: "ab", cursor: 0 });
    expect(moveRight({ text: "ab", cursor: 2 })).toEqual({ text: "ab", cursor: 2 });
    expect(moveRight({ text: "ab", cursor: 1 })).toEqual({ text: "ab", cursor: 2 });
  });

  it("moves backward and forward by readline-style words", () => {
    const text = "one,  two_three 世界";
    expect(moveWordForward({ text, cursor: 0 })).toEqual({ text, cursor: 3 });
    expect(moveWordForward({ text, cursor: 3 })).toEqual({ text, cursor: 15 });
    expect(moveWordForward({ text, cursor: 15 })).toEqual({ text, cursor: text.length });
    expect(moveWordBackward({ text, cursor: text.length })).toEqual({ text, cursor: 16 });
    expect(moveWordBackward({ text, cursor: 16 })).toEqual({ text, cursor: 6 });
    expect(moveWordBackward({ text, cursor: 6 })).toEqual({ text, cursor: 0 });
  });

  it("moves by whole graphemes when words contain combining characters", () => {
    const text = "e\u0301lan vital";
    expect(moveWordForward({ text, cursor: 0 })).toEqual({ text, cursor: 5 });
    expect(moveWordBackward({ text, cursor: 5 })).toEqual({ text, cursor: 0 });
  });

  it("jumps home and end", () => {
    expect(moveHome({ text: "abc", cursor: 2 })).toEqual({ text: "abc", cursor: 0 });
    expect(moveEnd({ text: "abc", cursor: 0 })).toEqual({ text: "abc", cursor: 3 });
    expect(moveHome({ text: "\nsecond", cursor: 0 })).toEqual({ text: "\nsecond", cursor: 0 });
    expect(moveHome({ text: "one\ntwo", cursor: 6 })).toEqual({ text: "one\ntwo", cursor: 4 });
    expect(moveEnd({ text: "one\ntwo", cursor: 1 })).toEqual({ text: "one\ntwo", cursor: 3 });
  });

  it("kills to the end and to the start", () => {
    expect(killToEnd({ text: "hello world", cursor: 5 })).toEqual({ text: "hello", cursor: 5 });
    expect(killToStart({ text: "hello world", cursor: 6 })).toEqual({ text: "world", cursor: 0 });
    expect(killToEnd({ text: "one\ntwo", cursor: 0 })).toEqual({ text: "\ntwo", cursor: 0 });
    expect(killToEnd({ text: "one\ntwo", cursor: 3 })).toEqual({ text: "one\ntwo", cursor: 3 });
    expect(killToStart({ text: "one\ntwo", cursor: 7 })).toEqual({ text: "one\n", cursor: 4 });
    expect(killToStart({ text: "one\ntwo", cursor: 4 })).toEqual({ text: "one\ntwo", cursor: 4 });
  });

  it("deletes the previous readline-style word", () => {
    const text = "one,  two_three 世界";
    expect(deleteWordBackward({ text, cursor: text.length })).toEqual({
      text: "one,  two_three ",
      cursor: 16,
    });
    expect(deleteWordBackward({ text, cursor: 16 })).toEqual({ text: "one,  世界", cursor: 6 });
    expect(deleteWordBackward({ text: "e\u0301lan vital", cursor: 5 })).toEqual({
      text: " vital",
      cursor: 0,
    });
  });

  it("deletes the same span that Alt+Left traverses across lines", () => {
    expect(deleteWordBackward({ text: "one\ntwo", cursor: 7 })).toEqual({
      text: "one\n",
      cursor: 4,
    });
    expect(deleteWordBackward({ text: "one\ntwo", cursor: 4 })).toEqual({
      text: "two",
      cursor: 0,
    });
  });

  it("deletes the previous whitespace-delimited word", () => {
    expect(deleteWord({ text: "one two three", cursor: 13 })).toEqual({
      text: "one two ",
      cursor: 8,
    });
    expect(deleteWord({ text: "trailing   ", cursor: 11 })).toEqual({ text: "", cursor: 0 });
  });

  it("bounds delete-word to the current line", () => {
    expect(deleteWord({ text: "one\ntwo", cursor: 7 })).toEqual({ text: "one\n", cursor: 4 });
    expect(deleteWord({ text: "one\ntwo", cursor: 4 })).toEqual({ text: "one\ntwo", cursor: 4 });
  });

  it("stores kills and yanks them across editors", () => {
    const ring = new KillRing();
    expect(ring.apply({ text: "hello world", cursor: 5 }, { type: "ctrl-k" })).toEqual({
      text: "hello",
      cursor: 5,
    });
    expect(ring.apply(lineOf("say: "), { type: "ctrl-y" })).toEqual({
      text: "say:  world",
      cursor: 11,
    });
  });

  it("cycles older kills with Alt+Y immediately after a yank", () => {
    const ring = new KillRing();
    ring.apply(lineOf("one"), { type: "ctrl-u" });
    ring.apply(lineOf("two"), { type: "ctrl-u" });
    const yanked = ring.apply(lineOf(""), { type: "ctrl-y" })!;
    expect(yanked).toEqual({ text: "two", cursor: 3 });
    const previous = ring.apply(yanked, { type: "alt-y" })!;
    expect(previous).toEqual({ text: "one", cursor: 3 });
    expect(ring.apply(previous, { type: "alt-y" })).toEqual({ text: "two", cursor: 3 });
  });

  it("preserves suffixes joined to yanked text when cycling", () => {
    const ring = new KillRing();
    ring.apply(lineOf("x"), { type: "ctrl-u" });
    ring.apply(lineOf("👨‍"), { type: "ctrl-u" });
    const yanked = ring.apply({ text: "👩", cursor: 0 }, { type: "ctrl-y" })!;
    expect(yanked).toEqual({ text: "👨‍👩", cursor: "👨‍👩".length });
    expect(ring.apply(yanked, { type: "alt-y" })).toEqual({ text: "x👩", cursor: 1 });
  });

  it("preserves suffixes combined with yanked text when cycling", () => {
    const ring = new KillRing();
    ring.apply(lineOf("x"), { type: "ctrl-u" });
    ring.apply(lineOf("e"), { type: "ctrl-u" });
    const yanked = ring.apply({ text: "\u0301lan", cursor: 0 }, { type: "ctrl-y" })!;
    expect(yanked).toEqual({ text: "e\u0301lan", cursor: 2 });
    expect(ring.apply(yanked, { type: "alt-y" })).toEqual({ text: "x\u0301lan", cursor: 2 });
  });

  it("only yank-pops immediately after a yank", () => {
    const ring = new KillRing();
    ring.apply(lineOf("one"), { type: "ctrl-u" });
    ring.apply(lineOf("two"), { type: "ctrl-u" });
    const yanked = ring.apply(lineOf(""), { type: "ctrl-y" })!;
    const moved = ring.apply(yanked, { type: "left" })!;
    expect(ring.apply(moved, { type: "alt-y" })).toBe(moved);
  });

  it("interrupts yank-pop for controller-owned keys", () => {
    const ring = new KillRing();
    ring.apply(lineOf("one"), { type: "ctrl-u" });
    ring.apply(lineOf("two"), { type: "ctrl-u" });
    const yanked = ring.apply(lineOf(""), { type: "ctrl-y" })!;
    ring.interruptYank({ type: "ctrl-r" });
    expect(ring.apply(yanked, { type: "alt-y" })).toBe(yanked);
  });

  it("ignores empty kills and caps the ring", () => {
    const ring = new KillRing(1);
    expect(ring.apply(lineOf(""), { type: "ctrl-k" })).toEqual(lineOf(""));
    ring.apply(lineOf("one"), { type: "ctrl-u" });
    ring.apply(lineOf("two"), { type: "ctrl-u" });
    expect(ring.apply(lineOf(""), { type: "ctrl-y" })).toEqual({ text: "two", cursor: 3 });
  });

  it("yanks at the caret and preserves grapheme boundaries", () => {
    const ring = new KillRing();
    ring.apply(lineOf("👨‍👩‍👧‍👦"), { type: "ctrl-u" });

    expect(ring.apply({ text: "A👩B", cursor: 1 }, { type: "ctrl-y" })).toEqual({
      text: "A👨‍👩‍👧‍👦👩B",
      cursor: 1 + "👨‍👩‍👧‍👦".length,
    });
  });

  it("leaves yank keys untouched when no kill is available", () => {
    const ring = new KillRing();
    const line = { text: "abc", cursor: 1 };

    expect(ring.apply(line, { type: "ctrl-y" })).toBe(line);
    expect(ring.apply(line, { type: "alt-y" })).toBe(line);
  });

  it("clears killed text at credential boundaries", () => {
    const ring = new KillRing();
    ring.apply(lineOf("secret"), { type: "ctrl-u" });
    ring.clear();
    const line = lineOf("");
    expect(ring.apply(line, { type: "ctrl-y" })).toBe(line);
  });

  it("routes editing keys while leaving controller keys unhandled", () => {
    const line = { text: "abc", cursor: 1 };

    expect(applyLineEditorKey(line, { type: "text", value: "X", framing: "unframed" })).toEqual({
      text: "aXbc",
      cursor: 2,
    });
    expect(applyLineEditorKey(line, { type: "ctrl-e" })).toEqual({
      text: "abc",
      cursor: 3,
    });
    expect(applyLineEditorKey(line, { type: "ctrl-f" })).toEqual({
      text: "abc",
      cursor: 2,
    });
    expect(applyLineEditorKey(line, { type: "ctrl-b" })).toEqual({
      text: "abc",
      cursor: 0,
    });
    expect(applyLineEditorKey(lineOf("one two"), { type: "alt-b" })).toEqual({
      text: "one two",
      cursor: 4,
    });
    expect(applyLineEditorKey({ text: "one two", cursor: 0 }, { type: "alt-f" })).toEqual({
      text: "one two",
      cursor: 3,
    });
    expect(applyLineEditorKey(lineOf("one two"), { type: "alt-backspace" })).toEqual({
      text: "one ",
      cursor: 4,
    });
    expect(applyLineEditorKey(line, { type: "enter" })).toBeUndefined();
    expect(applyLineEditorKey(line, { type: "escape" })).toBeUndefined();
    expect(applyLineEditorKey(line, { type: "ctrl-y" })).toBeUndefined();
    expect(applyLineEditorKey(line, { type: "alt-y" })).toBeUndefined();
  });
});

describe("visibleLine", () => {
  it("shows the whole line when it fits, split at the caret", () => {
    expect(visibleLine({ text: "hello", cursor: 2 }, 80)).toEqual({
      before: "he",
      under: "l",
      after: "lo",
    });
  });

  it("keeps the grapheme under the caret intact", () => {
    expect(visibleLine({ text: "A👨‍👩‍👧‍👦B", cursor: 1 }, 80)).toEqual({
      before: "A",
      under: "👨‍👩‍👧‍👦",
      after: "B",
    });
  });

  it("windows a long line and keeps the caret visible", () => {
    const text = "0123456789abcdef";
    const { before, after } = visibleLine({ text, cursor: text.length }, 6, "…");
    const { under } = visibleLine({ text, cursor: text.length }, 6, "…");
    const visible = before + under + after;
    expect(visible.length).toBe(6);
    expect(after).toBe("");
    expect(visible.startsWith("…")).toBe(true);
  });

  it("marks a truncated tail when the caret is near the start", () => {
    const text = "0123456789abcdef";
    const { before, under, after } = visibleLine({ text, cursor: 0 }, 6, "…");
    expect(before).toBe("");
    expect((before + under + after).endsWith("…")).toBe(true);
  });
});

describe("PromptHistory", () => {
  it("cycles back through previous entries with up, then forward with down", () => {
    const history = new PromptHistory();
    history.add("first");
    history.add("second");

    history.begin("draft");
    expect(history.previous("draft")).toBe("second");
    expect(history.previous("second")).toBe("first");
    expect(history.previous("first")).toBeUndefined();

    expect(history.next()).toBe("second");
    expect(history.next()).toBe("draft");
    expect(history.next()).toBeUndefined();
  });

  it("ignores blank entries and consecutive duplicates", () => {
    const history = new PromptHistory();
    history.add("   ");
    history.add("hello");
    history.add("hello");

    history.begin("");
    expect(history.previous("")).toBe("hello");
    expect(history.previous("hello")).toBeUndefined();
  });
});

describe("layoutPromptInput", () => {
  it("keeps a short single line as one row with the caret in place", () => {
    const layout = layoutPromptInput({ text: "hello", cursor: 2 });
    expect(layout.rows).toEqual([{ text: "hello", start: 0 }]);
    expect({ caretRow: layout.caretRow, caretOffset: layout.caretOffset }).toEqual({
      caretRow: 0,
      caretOffset: 2,
    });
  });

  it("breaks on embedded newlines, one row per logical line", () => {
    const layout = layoutPromptInput({ text: "ab\ncd", cursor: 4 });
    expect(layout.rows).toEqual([
      { text: "ab", start: 0 },
      { text: "cd", start: 3 },
    ]);
    expect({ caretRow: layout.caretRow, caretOffset: layout.caretOffset }).toEqual({
      caretRow: 1,
      caretOffset: 1,
    });
  });

  it("places the caret at the end of a line when it sits on the newline", () => {
    const layout = layoutPromptInput({ text: "ab\ncd", cursor: 2 });
    expect({ caretRow: layout.caretRow, caretOffset: layout.caretOffset }).toEqual({
      caretRow: 0,
      caretOffset: 2,
    });
  });

  it("keeps blank lines as their own row", () => {
    const layout = layoutPromptInput({ text: "a\n\nb", cursor: 3 });
    expect(layout.rows).toEqual([
      { text: "a", start: 0 },
      { text: "", start: 2 },
      { text: "b", start: 3 },
    ]);
    expect(layout.caretRow).toBe(2);
  });

  it("does not wrap a long line when maxWidth is omitted", () => {
    const layout = layoutPromptInput({ text: "abcdefgh", cursor: 5 });
    expect(layout.rows).toEqual([{ text: "abcdefgh", start: 0 }]);
    expect({ caretRow: layout.caretRow, caretOffset: layout.caretOffset }).toEqual({
      caretRow: 0,
      caretOffset: 5,
    });
  });

  it.each([
    {
      name: "wraps long lines at word boundaries",
      state: { text: "hello world again", cursor: 17 },
      maxWidth: 10,
      rows: [
        { text: "hello ", start: 0 },
        { text: "world ", start: 6 },
        { text: "again", start: 12 },
      ],
      caret: { caretRow: 2, caretOffset: 5 },
    },
    {
      name: "places the caret at the start of the continuation row at a wrap boundary",
      state: { text: "hello world", cursor: 6 },
      maxWidth: 10,
      rows: [
        { text: "hello ", start: 0 },
        { text: "world", start: 6 },
      ],
      caret: { caretRow: 1, caretOffset: 0 },
    },
    {
      name: "keeps a break space after a full-width word on the current row",
      state: { text: "abcdefghijkl mnopqrstuvwx", cursor: 13 },
      maxWidth: 12,
      rows: [
        { text: "abcdefghijkl ", start: 0 },
        { text: "mnopqrstuvwx", start: 13 },
      ],
      caret: { caretRow: 1, caretOffset: 0 },
    },
    {
      name: "opens a continuation row for a trailing space after a full-width word",
      state: { text: "abcdefghijkl ", cursor: 13 },
      maxWidth: 12,
      rows: [
        { text: "abcdefghijkl ", start: 0 },
        { text: "", start: 13 },
      ],
      caret: { caretRow: 1, caretOffset: 0 },
    },
    {
      name: "hard-wraps oversized ASCII tokens",
      state: { text: "abcdefghijk", cursor: 11 },
      maxWidth: 5,
      rows: [
        { text: "abcde", start: 0 },
        { text: "fghij", start: 5 },
        { text: "k", start: 10 },
      ],
      caret: { caretRow: 2, caretOffset: 1 },
    },
    {
      name: "hard-wraps wide graphemes without splitting them",
      state: { text: "界界界", cursor: 3 },
      maxWidth: 5,
      rows: [
        { text: "界界", start: 0 },
        { text: "界", start: 2 },
      ],
      caret: { caretRow: 1, caretOffset: 1 },
    },
    {
      name: "advances past a single grapheme wider than maxWidth",
      state: { text: "界a", cursor: 2 },
      maxWidth: 1,
      rows: [
        { text: "界", start: 0 },
        { text: "a", start: 1 },
      ],
      caret: { caretRow: 1, caretOffset: 1 },
    },
  ])("$name", ({ state, maxWidth, rows, caret }) => {
    const layout = layoutPromptInput(state, maxWidth);
    expect(layout.rows).toEqual(rows);
    expect({ caretRow: layout.caretRow, caretOffset: layout.caretOffset }).toEqual(caret);
  });

  it("moves between rows by terminal column without splitting graphemes", () => {
    expect(movePromptLine({ text: "界x\nab", cursor: 5 }, "up")).toEqual({
      text: "界x\nab",
      cursor: 1,
    });
    expect(movePromptLine({ text: "e\u0301x\nab", cursor: 6 }, "up")).toEqual({
      text: "e\u0301x\nab",
      cursor: 3,
    });
  });

  it("moves vertically across soft-wrapped rows and clamps onto shorter wrapped rows", () => {
    const text = "hi everyone";
    const up = movePromptLine({ text, cursor: 9 }, "up", 10);
    expect(up).toEqual({ text, cursor: 2 });
    expect(layoutPromptInput(up!, 10)).toMatchObject({ caretRow: 0, caretOffset: 2 });
    expect(movePromptLine(up!, "up", 10)).toBeUndefined();

    const down = movePromptLine(up!, "down", 10);
    expect(down).toEqual({ text, cursor: 5 });
    expect(layoutPromptInput(down!, 10)).toMatchObject({ caretRow: 1, caretOffset: 2 });
  });
});
