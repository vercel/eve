import { describe, expect, it } from "vitest";

import { shellQuote } from "#execution/sandbox/shell-quote.js";

describe("shellQuote", () => {
  it("represents an empty argument explicitly", () => {
    expect(shellQuote("")).toBe("''");
  });

  it("preserves whitespace and shell metacharacters inside a quoted argument", () => {
    expect(shellQuote('résumé $HOME/*.txt\n"draft"\\end')).toBe(
      "'résumé $HOME/*.txt\n\"draft\"\\end'",
    );
  });

  it("escapes every apostrophe, including one at the end", () => {
    expect(shellQuote("it's Alice's")).toBe("'it'\\''s Alice'\\''s'");
    expect(shellQuote("James'")).toBe("'James'\\'''");
  });
});
