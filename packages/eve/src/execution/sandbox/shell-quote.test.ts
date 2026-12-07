import { describe, expect, it } from "vitest";

import { shellQuote } from "#execution/sandbox/shell-quote.js";

describe("shellQuote", () => {
  it("keeps an empty argument as a shell word", () => {
    expect(shellQuote("")).toBe("''");
  });

  it("keeps whitespace and shell metacharacters inside single quotes", () => {
    const value = "notes/$draft [1]*\nnext line";

    expect(shellQuote(value)).toBe("'notes/$draft [1]*\nnext line'");
  });

  it("escapes every apostrophe, including at the ends of the argument", () => {
    expect(shellQuote("'draft's'")).toBe("''\\''draft'\\''s'\\'''");
  });
});
