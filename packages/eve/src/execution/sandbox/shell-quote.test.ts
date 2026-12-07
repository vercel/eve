import { describe, expect, it } from "vitest";

import { shellQuote } from "#execution/sandbox/shell-quote.js";

describe("shellQuote", () => {
  it("represents an empty argument rather than omitting it", () => {
    expect(shellQuote("")).toBe("''");
  });

  it("preserves whitespace, double quotes, and glob characters in one literal argument", () => {
    expect(shellQuote(' report\t"draft"\n*.txt ')).toBe("' report\t\"draft\"\n*.txt '");
  });

  it("escapes every apostrophe, including leading and consecutive ones", () => {
    expect(shellQuote("'a''")).toBe(String.raw`''\''a'\'''\'''`);
  });
});
