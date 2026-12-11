import { describe, expect, it } from "vitest";

import { shellQuote } from "./shell-quote.js";

describe("shellQuote", () => {
  it.each([
    { name: "empty argument", value: "", quoted: "''" },
    { name: "consecutive single quotes", value: "a''b", quoted: "'a'\\'''\\''b'" },
    {
      name: "backslash and double quotes",
      value: String.raw`path\with"quotes"`,
      quoted: String.raw`'path\with"quotes"'`,
    },
    { name: "Unicode, spaces, and newlines", value: " 雪\n☃ ", quoted: "' 雪\n☃ '" },
    { name: "shell expansion characters", value: "$HOME * ?", quoted: "'$HOME * ?'" },
  ])("preserves $name as one literal argument", ({ value, quoted }) => {
    expect(shellQuote(value)).toBe(quoted);
  });
});
