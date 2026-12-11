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
    expect(word[index]).toBe("'");
    const close = word.indexOf("'", index + 1);
    expect(close).toBeGreaterThan(index);
    value += word.slice(index + 1, close);
    index = close + 1;
  }
  return value;
}

describe("shellQuote", () => {
  it.each([
    ["empty string", "", "''"],
    ["plain word", "abc", "'abc'"],
    ["single quote", "it's", "'it'\\''s'"],
    ["only a single quote", "'", "''\\'''"],
    ["consecutive single quotes", "''", "''\\'''\\'''"],
    ["leading and trailing quotes", "'x'", "''\\''x'\\'''"],
    ["whitespace", " a\tb\nc ", "' a\tb\nc '"],
  ])("quotes %s", (_name, input, expected) => {
    expect(shellQuote(input)).toBe(expected);
  });

  it.each([
    "$HOME",
    "${PATH}",
    "$(rm -rf /)",
    "`id`",
    "a;b|c&d",
    "<in >out 2>&1",
    "*?[a-z]",
    "!! ~ # %",
    "back\\slash\\",
    '"double"',
    "-n",
    "--flag=value",
    "日本語 😀 é",
    "trailing newline\n",
    "\r\n\t",
    "mixed 'quotes' and \"quotes\" and $vars",
  ])("keeps %j literal inside one shell word", (input) => {
    const quoted = shellQuote(input);
    expect(quoted.startsWith("'")).toBe(true);
    expect(quoted.endsWith("'")).toBe(true);
    expect(parseSingleQuotedWord(quoted)).toBe(input);
  });

  it("escapes every single quote in long repeated input", () => {
    const input = "'a".repeat(1000);
    const quoted = shellQuote(input);
    expect(quoted.match(/'\\''/g)).toHaveLength(1000);
    expect(parseSingleQuotedWord(quoted)).toBe(input);
  });
});
