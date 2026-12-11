import { describe, expect, it } from "vitest";

import { shellQuote } from "#sandbox/runtime/shell-quote.js";

function parsePosixWord(word: string): string {
  let value = "";
  let index = 0;
  while (index < word.length) {
    if (word[index] === "'") {
      const end = word.indexOf("'", index + 1);
      if (end === -1) throw new Error(`Unterminated single quote in ${JSON.stringify(word)}`);
      value += word.slice(index + 1, end);
      index = end + 1;
    } else if (word[index] === "\\" && word[index + 1] === "'") {
      value += "'";
      index += 2;
    } else {
      throw new Error(`Unquoted ${JSON.stringify(word[index])} in ${JSON.stringify(word)}`);
    }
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
    ["a b", "'a b'"],
  ])("quotes %j as %s", (value, expected) => {
    expect(shellQuote(value)).toBe(expected);
  });

  it.each([
    "",
    "'",
    "'''",
    "'leading",
    "trailing'",
    "$HOME ${PATH} $(id) `id`",
    'double "quotes" and \\backslashes\\',
    "; | & && || > < >> 2>&1 * ? [a-z] ~ ! # %",
    "line one\nline two\r\n\ttabbed",
    "-n --flag=value",
    "héllo 😀 \u200b",
  ])("keeps %j inside single-quoted segments that parse back to the input", (value) => {
    expect(parsePosixWord(shellQuote(value))).toBe(value);
  });
});
