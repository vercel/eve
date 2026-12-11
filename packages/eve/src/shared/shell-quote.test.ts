import { describe, expect, it } from "vitest";

import { shellQuote } from "#shared/shell-quote.js";

describe("shellQuote", () => {
  it.each([
    { name: "empty argument", input: "", quoted: "''" },
    {
      name: "adjacent and trailing apostrophes",
      input: "'a''b'",
      quoted: String.raw`''\''a'\'''\''b'\'''`,
    },
    {
      name: "whitespace and literal shell characters",
      input: ' €\t\n$HOME * \\ " ',
      quoted: "' €\t\n$HOME * \\ \" '",
    },
  ])("quotes $name as one shell word", ({ input, quoted }) => {
    expect(shellQuote(input)).toBe(quoted);
  });
});
