import { describe, expect, it } from "vitest";

import { shellQuote } from "#execution/sandbox/shell-quote.js";

describe("shellQuote", () => {
  it("keeps an empty string as an argument", () => {
    expect(shellQuote("")).toBe("''");
  });

  it("keeps whitespace and shell metacharacters literal", () => {
    expect(shellQuote('two words\n$HOME/*.txt; "notes" \\')).toBe(
      "'two words\n$HOME/*.txt; \"notes\" \\'",
    );
  });

  it("escapes every apostrophe, including consecutive apostrophes", () => {
    expect(shellQuote("rock''n'roll")).toBe(String.raw`'rock'\'''\''n'\''roll'`);
  });
});
