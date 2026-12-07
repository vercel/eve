import { describe, expect, it } from "vitest";

import { shellQuote } from "#execution/sandbox/shell-quote.js";

describe("shellQuote", () => {
  it("represents an empty argument as a quoted word", () => {
    expect(shellQuote("")).toBe("''");
  });

  it("keeps whitespace and shell metacharacters inside the quoted word", () => {
    expect(shellQuote("résumé files\t$HOME/*.txt\nnext\\line")).toBe(
      "'résumé files\t$HOME/*.txt\nnext\\line'",
    );
  });

  it("escapes every apostrophe, including at both ends", () => {
    expect(shellQuote("'don't'")).toBe("''\\''don'\\''t'\\'''");
  });
});
