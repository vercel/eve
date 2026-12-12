import { describe, expect, it } from "vitest";

import { shellQuote } from "./shell-quote.js";

describe("shellQuote", () => {
  it.each([
    ["", "''"],
    ["'", "''\\'''"],
    ["a''b", "'a'\\'''\\''b'"],
    [" line\tbreak\nnext ", "' line\tbreak\nnext '"],
    ['$HOME/*.txt; café "😀" \\', "'$HOME/*.txt; café \"😀\" \\'"],
  ])("quotes %j as one literal shell word", (input, expected) => {
    expect(shellQuote(input)).toBe(expected);
  });
});
