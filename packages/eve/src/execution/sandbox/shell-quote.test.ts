import { describe, expect, it } from "vitest";

import { shellQuote } from "#execution/sandbox/shell-quote.js";

describe("shellQuote", () => {
  it("represents the empty string as one argument", () => {
    expect(shellQuote("")).toBe("''");
  });

  it("preserves whitespace and shell metacharacters as literal text", () => {
    expect(shellQuote("two words\n$HOME * \\path")).toBe("'two words\n$HOME * \\path'");
  });

  it("escapes every apostrophe, including adjacent and trailing apostrophes", () => {
    expect(shellQuote("a''b'")).toBe("'a'\\'''\\''b'\\'''");
  });
});
