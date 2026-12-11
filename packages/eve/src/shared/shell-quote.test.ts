import { describe, expect, it } from "vitest";

import { shellQuote as runtimeShellQuote } from "#sandbox/runtime/shell-quote.js";
import { shellQuote } from "#shared/shell-quote.js";

function unquotePosixWord(word: string): string {
  let value = "";
  let i = 0;
  while (i < word.length) {
    if (word[i] === "'") {
      const close = word.indexOf("'", i + 1);
      if (close === -1) throw new Error(`Unterminated single quote in ${word}`);
      value += word.slice(i + 1, close);
      i = close + 1;
    } else if (word[i] === "\\" && i + 1 < word.length) {
      value += word[i + 1];
      i += 2;
    } else {
      throw new Error(`Unquoted character ${JSON.stringify(word[i])} in ${word}`);
    }
  }
  return value;
}

const SINGLE_QUOTED_WORD = /^'(?:[^']|'\\'')*'$/;

describe("shellQuote", () => {
  it.each([
    ["", "''"],
    ["plain", "'plain'"],
    ["it's", "'it'\\''s'"],
    ["'", "''\\'''"],
    ["''", "''\\'''\\'''"],
    ["'leading", "''\\''leading'"],
    ["trailing'", "'trailing'\\'''"],
    ["with space", "'with space'"],
  ])("quotes %j as %s", (value, expected) => {
    expect(shellQuote(value)).toBe(expected);
  });

  it.each([
    "$HOME",
    "${PATH}",
    "`id`",
    "$(rm -rf /)",
    "a;b|c&d",
    "<in >out 2>&1",
    "*?[a-z]",
    "back\\slash",
    'double "quotes"',
    "!history",
    "~user",
    "#comment",
    "-rf",
    "--",
    "line1\nline2",
    "tab\tcarriage\r",
    "nul-free unicode é€😀 漢字",
    " ",
  ])("wraps %j in a single literal word that round-trips", (value) => {
    const quoted = shellQuote(value);
    expect(quoted).toMatch(SINGLE_QUOTED_WORD);
    expect(unquotePosixWord(quoted)).toBe(value);
  });

  it("round-trips strings built from shell metacharacters and quotes", () => {
    const alphabet = ["'", '"', "\\", "$", "`", " ", "\n", "a", "😀", "!"];
    for (const a of alphabet) {
      for (const b of alphabet) {
        for (const c of alphabet) {
          const value = `${a}${b}${c}`;
          expect(unquotePosixWord(shellQuote(value))).toBe(value);
        }
      }
    }
  });

  it("is re-exported unchanged from the sandbox runtime", () => {
    expect(runtimeShellQuote).toBe(shellQuote);
  });
});
