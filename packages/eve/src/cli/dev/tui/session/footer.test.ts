import { describe, expect, it } from "vitest";

import { stripAnsi } from "#shared/terminal-text.js";
import { createTheme } from "../terminal/theme.js";
import { promptInputRows } from "./footer.js";

const plain = createTheme({ color: false });

describe("promptInputRows", () => {
  it("wraps long single-line input onto multiple rows instead of shifting text left", () => {
    const text = "hello world this is a long prompt";
    const rows = promptInputRows({
      text,
      cursor: text.length,
      width: 15,
      theme: plain,
      caretVisible: false,
      ghost: "",
      maxRows: 6,
    });

    expect(rows.map((row) => stripAnsi(row))).toEqual([
      "❯ hello world ",
      "  this is a ",
      "  long prompt ",
      "",
    ]);
    expect(rows.join("\n")).not.toContain("…");
  });

  it("scrolls vertically with gutter ellipses when wrapped lines exceed maxRows", () => {
    const text = "one two three four five six";
    const rows = promptInputRows({
      text,
      cursor: text.length,
      width: 11,
      theme: plain,
      caretVisible: false,
      ghost: "",
      maxRows: 2,
    });

    expect(rows.map((row) => stripAnsi(row))).toEqual(["… four ", "  five six ", ""]);
  });
});
