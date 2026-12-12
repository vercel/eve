import { describe, expect, it } from "vitest";

import { shellQuote } from "#shared/shell-quote.js";

function parsePosixWord(word: string): string {
  let result = "";
  let index = 0;
  while (index < word.length) {
    if (word[index] === "'") {
      const close = word.indexOf("'", index + 1);
      if (close === -1) {
        throw new Error(`unterminated single quote in ${word}`);
      }
      result += word.slice(index + 1, close);
      index = close + 1;
    } else if (word.startsWith("\\'", index)) {
      result += "'";
      index += 2;
    } else {
      throw new Error(`unquoted character ${word[index]} in ${word}`);
    }
  }
  return result;
}

describe("shellQuote", () => {
  it("quotes the empty string as an explicit empty argument", () => {
    expect(shellQuote("")).toBe("''");
  });

  it("wraps plain values in single quotes", () => {
    expect(shellQuote("hello world")).toBe("'hello world'");
  });

  it("escapes embedded single quotes", () => {
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote("'")).toBe("''\\'''");
    expect(shellQuote("''")).toBe("''\\'''\\'''");
  });

  it("keeps a leading dash inside the quoted word", () => {
    expect(shellQuote("-rf")).toBe("'-rf'");
  });

  it.each([
    "",
    "'",
    "''",
    "'leading",
    "trailing'",
    "a'b'c",
    "$(rm -rf /)",
    "`whoami`",
    "$HOME ${PATH}",
    "* ? [a-z] ~",
    "!history",
    "a\\b\\\\c",
    'double "quotes"',
    "semi; colon && pipe | redirect > out < in",
    "line1\nline2\r\n\ttab",
    "日本語 😀 é",
    " leading and trailing spaces ",
  ])("round-trips %j through POSIX single-quote parsing", (value) => {
    const quoted = shellQuote(value);
    expect(parsePosixWord(quoted)).toBe(value);
    expect(quoted.startsWith("'")).toBe(true);
    expect(quoted.endsWith("'")).toBe(true);
  });

  it("rejects quoting output that would leave metacharacters unquoted", () => {
    expect(() => parsePosixWord("'a'$(b)")).toThrow("unquoted character");
    expect(parsePosixWord(shellQuote("a'$(b)'`c`"))).toBe("a'$(b)'`c`");
  });
});
