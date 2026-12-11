import { describe, expect, it } from "vitest";

import { shellQuote } from "#shared/shell-quote.js";

function posixUnquote(quoted: string): string {
  const token = /'([^']*)'|\\'/gy;
  let result = "";
  let index = 0;
  while (index < quoted.length) {
    token.lastIndex = index;
    const match = token.exec(quoted);
    if (!match) throw new Error(`Unexpected shell syntax at ${index} in ${quoted}`);
    result += match[1] ?? "'";
    index = token.lastIndex;
  }
  return result;
}

describe("shellQuote", () => {
  it.each([
    ["", "''"],
    ["plain", "'plain'"],
    ["it's", "'it'\\''s'"],
    ["'", "''\\'''"],
    ["''", "''\\'''\\'''"],
    ["-rf", "'-rf'"],
    ["a\\b", "'a\\b'"],
  ])("quotes %j as %s", (value, expected) => {
    expect(shellQuote(value)).toBe(expected);
  });

  it.each([
    "",
    "it's a 'test'",
    "$(rm -rf /) `id` ${HOME} $0",
    "; | & && || > < >> * ? [a] ~ ! # %",
    "line one\nline two\r\n\ttabbed",
    "naïve 😀 𝄞 €",
    "\\'\\\\'",
    "trailing space ",
    "-n",
  ])("round-trips %j through POSIX single-quote parsing", (value) => {
    const quoted = shellQuote(value);
    expect(quoted.startsWith("'")).toBe(true);
    expect(quoted.endsWith("'")).toBe(true);
    expect(posixUnquote(quoted)).toBe(value);
  });
});
