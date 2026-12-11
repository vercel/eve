import { describe, expect, it } from "vitest";

import { shellQuote } from "#shared/shell-quote.js";
import { shellQuote as runtimeShellQuote } from "#sandbox/runtime/shell-quote.js";

function posixUnquote(quoted: string): string {
  let result = "";
  let index = 0;
  while (index < quoted.length) {
    const char = quoted[index];
    if (char === "'") {
      const close = quoted.indexOf("'", index + 1);
      if (close === -1) throw new Error(`Unterminated single quote in ${quoted}`);
      result += quoted.slice(index + 1, close);
      index = close + 1;
    } else if (char === "\\") {
      result += quoted[index + 1] ?? "";
      index += 2;
    } else {
      throw new Error(`Unquoted character ${JSON.stringify(char)} in ${quoted}`);
    }
  }
  return result;
}

describe("shellQuote", () => {
  it("re-exports the shared implementation from the sandbox runtime", () => {
    expect(runtimeShellQuote).toBe(shellQuote);
  });

  it.each([
    ["", "''"],
    ["plain", "'plain'"],
    ["it's", "'it'\\''s'"],
    ["'", "''\\'''"],
    ["''", "''\\'''\\'''"],
  ])("quotes %j as %s", (value, expected) => {
    expect(shellQuote(value)).toBe(expected);
  });

  it.each([
    "",
    " ",
    "a b\tc",
    "line1\nline2",
    "$HOME $(id) `id` ${PATH}",
    "!history && rm -rf / ; | > < *?[]",
    'double "quotes" and \\ backslashes',
    "'leading and trailing'",
    "-n",
    "--flag=value",
    "émoji 😀 €",
    "\u0000nul",
  ])("round-trips %j through POSIX single-quote parsing", (value) => {
    const quoted = shellQuote(value);
    expect(quoted.startsWith("'")).toBe(true);
    expect(quoted.endsWith("'")).toBe(true);
    expect(posixUnquote(quoted)).toBe(value);
  });

  it("leaves only escaped quotes outside single-quoted segments", () => {
    expect(shellQuote("a'$b'`c`")).toBe("'a'\\''$b'\\''`c`'");
  });
});
