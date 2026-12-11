import { describe, expect, it } from "vitest";

import { shellQuote } from "#shared/shell-quote.js";

function parsePosixWord(word: string): string {
  let result = "";
  let i = 0;
  while (i < word.length) {
    const char = word[i];
    if (char === "'") {
      const end = word.indexOf("'", i + 1);
      if (end === -1) throw new Error(`Unterminated single quote in ${JSON.stringify(word)}`);
      result += word.slice(i + 1, end);
      i = end + 1;
    } else if (char === "\\" && i + 1 < word.length) {
      result += word[i + 1];
      i += 2;
    } else {
      throw new Error(`Unquoted ${JSON.stringify(char)} in ${JSON.stringify(word)}`);
    }
  }
  return result;
}

describe("shellQuote", () => {
  it("quotes the empty string as an empty argument", () => {
    expect(shellQuote("")).toBe("''");
    expect(parsePosixWord(shellQuote(""))).toBe("");
  });

  it("wraps plain values in single quotes", () => {
    expect(shellQuote("hello")).toBe("'hello'");
  });

  it("escapes a single quote by closing and reopening the quoted string", () => {
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });

  it("escapes consecutive, leading, and trailing single quotes", () => {
    expect(shellQuote("'")).toBe("''\\'''");
    expect(shellQuote("''")).toBe("''\\'''\\'''");
    expect(shellQuote("'a'")).toBe("''\\''a'\\'''");
  });

  it.each([
    "",
    " ",
    "two words",
    "it's",
    "'''",
    "$HOME",
    "${PATH}",
    "$(rm -rf /)",
    "`whoami`",
    'say "hi"',
    "back\\slash",
    "trailing\\",
    "a;b|c&d>e<f",
    "glob * ? [a-z] {x,y} ~",
    "!history",
    "#comment",
    "-n",
    "--flag=value",
    "line1\nline2",
    "tab\there",
    "cr\r\n",
    "héllo 😀 €",
    "\u0000nul",
    "x".repeat(10_000),
  ])("round-trips %j through POSIX single-quote parsing", (value) => {
    const quoted = shellQuote(value);
    expect(quoted.startsWith("'")).toBe(true);
    expect(quoted.endsWith("'")).toBe(true);
    expect(parsePosixWord(quoted)).toBe(value);
  });

  it.each(["a'$(id)'`b`", "'", "x''y", "no quotes"])(
    "leaves only escaped quotes outside single-quoted segments for %j",
    (value) => {
      const quoted = shellQuote(value);
      expect(quoted.slice(1, -1).split("'\\''")).toEqual(value.split("'"));
    },
  );
});
