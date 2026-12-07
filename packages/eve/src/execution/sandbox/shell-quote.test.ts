import { describe, expect, it } from "vitest";

import { shellQuote } from "#execution/sandbox/shell-quote.js";

describe("shellQuote", () => {
  it("represents an empty argument", () => {
    expect(shellQuote("")).toBe("''");
  });

  it("quotes whitespace and shell metacharacters literally", () => {
    expect(shellQuote("line 1\nline 2\t$HOME\\*.txt")).toBe("'line 1\nline 2\t$HOME\\*.txt'");
  });

  it("escapes every apostrophe, including adjacent and trailing ones", () => {
    expect(shellQuote("a''b'")).toBe("'a'\\'''\\''b'\\'''");
  });
});
