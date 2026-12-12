import { describe, expect, it } from "vitest";

import { shellQuote } from "#sandbox/runtime/shell-quote.js";

describe("shellQuote", () => {
  it.each([
    ["", "''"],
    ["'", "''\\'''"],
    ["it's 'quoted'", "'it'\\''s '\\''quoted'\\'''"],
    [" leading space\tline\n$HOME * ? ; | \\ 🙂", "' leading space\tline\n$HOME * ? ; | \\ 🙂'"],
  ])("quotes %j as one literal shell argument", (value, expected) => {
    expect(shellQuote(value)).toBe(expected);
  });
});
