import { describe, expect, it } from "vitest";

import { shellQuote } from "#execution/sandbox/shell-quote.js";

describe("shellQuote", () => {
  it("quotes an empty string as one argument", () => {
    expect(shellQuote("")).toBe("''");
  });

  it("keeps spaces and newlines inside one quoted argument", () => {
    expect(shellQuote("notes folder\nreport.txt")).toBe("'notes folder\nreport.txt'");
  });

  it("escapes each apostrophe without dropping surrounding characters", () => {
    expect(shellQuote("Sam's 'notes'")).toBe(String.raw`'Sam'\''s '\''notes'\'''`);
  });
});
