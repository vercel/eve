import { describe, expect, it } from "vitest";

import { shellQuote } from "#execution/sandbox/shell-quote.js";

describe("shellQuote", () => {
  it("represents an empty argument instead of omitting it", () => {
    expect(shellQuote("")).toBe("''");
  });

  it("preserves whitespace, newline, and glob characters in one literal argument", () => {
    expect(shellQuote("draft notes\n*.txt")).toBe("'draft notes\n*.txt'");
  });

  it("escapes each apostrophe in a literal argument", () => {
    expect(shellQuote("it's Pat's file")).toBe("'it'\\''s Pat'\\''s file'");
  });
});
