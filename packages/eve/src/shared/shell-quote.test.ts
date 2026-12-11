import { describe, expect, it } from "vitest";

import { shellQuote } from "#shared/shell-quote.js";

function parseSingleQuotedWord(word: string): string {
  let value = "";
  let index = 0;
  while (index < word.length) {
    if (word.startsWith("\\'", index)) {
      value += "'";
      index += 2;
      continue;
    }
    if (word[index] !== "'") {
      throw new Error(`Unquoted character ${JSON.stringify(word[index])} at ${index} in ${word}`);
    }
    const close = word.indexOf("'", index + 1);
    if (close === -1) {
      throw new Error(`Unterminated quote in ${word}`);
    }
    value += word.slice(index + 1, close);
    index = close + 1;
  }
  return value;
}

describe("shellQuote", () => {
  it.each([
    ["", "''"],
    ["plain", "'plain'"],
    ["it's", "'it'\\''s'"],
    ["'", "''\\'''"],
    ["''", "''\\'''\\'''"],
    ["a\\b", "'a\\b'"],
  ])("quotes %j as %s", (value, expected) => {
    expect(shellQuote(value)).toBe(expected);
  });

  it.each([
    "",
    " ",
    "-n",
    "--flag=value",
    "$HOME",
    "${PATH}",
    "$(rm -rf /)",
    "`id`",
    "a;b&&c||d|e",
    "*?[a-z]",
    "~/file",
    "#comment",
    "line 1\nline 2\r\n",
    "tab\there",
    "\\'",
    "'\"'\"'",
    "caf\u00E9 \u20AC \u{1F600}",
    "nul\u0000byte",
  ])("round-trips %j as one literal single-quoted word", (value) => {
    const quoted = shellQuote(value);
    expect(quoted.startsWith("'")).toBe(true);
    expect(quoted.endsWith("'")).toBe(true);
    expect(parseSingleQuotedWord(quoted)).toBe(value);
  });
});
