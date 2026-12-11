import { describe, expect, it } from "vitest";

import { shellQuote } from "./shell-quote.js";

describe("shellQuote", () => {
  it.each([
    ["empty argument", "", "''"],
    ["spaces and tabs", " leading\tand trailing ", "' leading\tand trailing '"],
    ["consecutive apostrophes", "a''b", "'a'\\'''\\''b'"],
    ["a lone apostrophe", "'", "''\\'''"],
    ["shell metacharacters", '$HOME "*"; | &', `'$HOME "*"; | &'`],
    ["newlines, backslashes and Unicode", "line 1\nC:\\café", "'line 1\nC:\\café'"],
  ])("quotes %s as one literal argument", (_name, input, expected) => {
    expect(shellQuote(input)).toBe(expected);
  });
});
