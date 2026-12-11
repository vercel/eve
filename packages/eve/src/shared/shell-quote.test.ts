import { describe, expect, it } from "vitest";

import { shellQuote } from "#shared/shell-quote.js";

function posixUnquote(word: string): string {
  let out = "";
  let index = 0;
  while (index < word.length) {
    const char = word[index]!;
    if (char === "'") {
      const close = word.indexOf("'", index + 1);
      if (close === -1) throw new Error(`unterminated quote in ${word}`);
      out += word.slice(index + 1, close);
      index = close + 1;
    } else if (char === "\\" && index + 1 < word.length) {
      out += word[index + 1];
      index += 2;
    } else {
      throw new Error(`unquoted ${JSON.stringify(char)} in ${word}`);
    }
  }
  return out;
}

describe("shellQuote", () => {
  it.each([
    ["", "''"],
    ["plain", "'plain'"],
    ["it's", "'it'\\''s'"],
    ["'", "''\\'''"],
    ["''", "''\\'''\\'''"],
    ["'leading", "''\\''leading'"],
    ["trailing'", "'trailing'\\'''"],
    ["back\\slash", "'back\\slash'"],
  ])("quotes %j as %s", (value, expected) => {
    expect(shellQuote(value)).toBe(expected);
  });

  it.each([
    "",
    " ",
    "two words",
    "-n",
    "--flag=value",
    "$HOME",
    "${PATH}",
    "$(rm -rf /)",
    "`id`",
    "a;b&&c||d|e",
    "> out < in 2>&1",
    "*?[a-z]{1,2}~",
    "#comment",
    'double "quotes"',
    "it's a 'test'",
    "\\'",
    "line1\nline2\r\n",
    "\ttab",
    "naïve 漢字 😀 👩‍💻",
    "!history",
  ])("round-trips %j through POSIX single-quote parsing", (value) => {
    const quoted = shellQuote(value);
    expect(quoted.startsWith("'")).toBe(true);
    expect(quoted.endsWith("'")).toBe(true);
    expect(posixUnquote(quoted)).toBe(value);
  });

  it("leaves no shell metacharacter outside single quotes", () => {
    const quoted = shellQuote("a'$(b)'c");
    expect(quoted.replaceAll("\\'", "").replace(/'[^']*'/g, "")).toBe("");
  });
});
