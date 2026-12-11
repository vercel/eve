import { describe, expect, it } from "vitest";

import { shellQuote } from "#shared/shell-quote.js";

describe("shellQuote", () => {
  it.each([
    ["empty argument", "", "''"],
    ["spaces, tabs, and newlines", " a\tb\nc ", "' a\tb\nc '"],
    ["Unicode", "café 界 🌱", "'café 界 🌱'"],
    ["literal shell metacharacters", "$HOME * ? [x] ; | & < >", "'$HOME * ? [x] ; | & < >'"],
    ["backslashes and double quotes", 'a\\b"c', "'a\\b\"c'"],
    ["leading, adjacent, and trailing apostrophes", "'a''b'", "''\\''a'\\'''\\''b'\\'''"],
  ])("quotes %s as one POSIX shell word", (_name, value, expected) => {
    expect(shellQuote(value)).toBe(expected);
  });
});
