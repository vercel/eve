import { describe, expect, it } from "vitest";

import { shellQuote as sharedShellQuote } from "#shared/shell-quote.js";
import { shellQuote } from "#sandbox/runtime/shell-quote.js";

const UNQUOTED_SAFE = /^[A-Za-z0-9_\-.,/:=@%+]$/u;

function parsePosixWord(word: string): string {
  let value = "";
  let index = 0;
  while (index < word.length) {
    const char = word[index]!;
    if (char === "'") {
      const close = word.indexOf("'", index + 1);
      if (close === -1) {
        throw new Error(`Unterminated single quote in ${JSON.stringify(word)}`);
      }
      value += word.slice(index + 1, close);
      index = close + 1;
    } else if (char === "\\" && index + 1 < word.length) {
      value += word[index + 1];
      index += 2;
    } else if (UNQUOTED_SAFE.test(char)) {
      value += char;
      index += 1;
    } else {
      throw new Error(
        `Unquoted shell metacharacter ${JSON.stringify(char)} in ${JSON.stringify(word)}`,
      );
    }
  }
  return value;
}

describe("shellQuote", () => {
  it("re-exports the shared implementation", () => {
    expect(shellQuote).toBe(sharedShellQuote);
  });

  it("quotes the empty string as an empty argument", () => {
    expect(shellQuote("")).toBe("''");
  });

  it("wraps plain values in single quotes", () => {
    expect(shellQuote("abc")).toBe("'abc'");
  });

  it("escapes embedded single quotes", () => {
    expect(shellQuote("it's")).toBe(String.raw`'it'\''s'`);
    expect(shellQuote("'")).toBe(String.raw`''\'''`);
    expect(shellQuote("''")).toBe(String.raw`''\'''\'''`);
  });

  it("leaves shell metacharacters inert inside quotes", () => {
    const value = String.raw`$HOME ${"`"}id${"`"} $(id) \ " ; | & > < * ? ~ ! # {a,b} %s`;
    expect(shellQuote(value)).toBe(`'${value}'`);
  });

  it.each([
    ["empty", ""],
    ["single quote", "'"],
    ["quotes and spaces", " it's  'quoted' "],
    ["command substitution", "$(echo pwned) `echo pwned`"],
    ["variables and globs", "$HOME * ? [a-z] ~"],
    ["backslashes", String.raw`a\b\\c\ `],
    ["newlines", "line 1\nline 2\n"],
    ["tabs and carriage returns", "a\tb\r\nc"],
    ["leading dash", "-n --help"],
    ["printf directives", "%s %d %%"],
    ["multi-byte UTF-8", "caf\u00e9 \u20ac \u{1F600} \u65e5\u672c"],
  ])("round-trips %s as one POSIX word", (_name, value) => {
    expect(parsePosixWord(shellQuote(value))).toBe(value);
  });

  it("rejects an unescaped quote in the test parser", () => {
    expect(() => parsePosixWord("'it's'")).toThrow(/Unterminated|metacharacter/u);
  });
});
