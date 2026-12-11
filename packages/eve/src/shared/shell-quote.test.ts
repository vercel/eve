import { describe, expect, it } from "vitest";

import { shellQuote as runtimeShellQuote } from "#sandbox/runtime/shell-quote.js";
import { shellQuote } from "#shared/shell-quote.js";

function unquotePosix(quoted: string): string {
  let result = "";
  let index = 0;
  while (index < quoted.length) {
    if (quoted.startsWith("\\'", index)) {
      result += "'";
      index += 2;
      continue;
    }
    expect(quoted[index]).toBe("'");
    const close = quoted.indexOf("'", index + 1);
    expect(close).toBeGreaterThan(index);
    result += quoted.slice(index + 1, close);
    index = close + 1;
  }
  return result;
}

describe("shellQuote", () => {
  it.each([
    ["empty string", "", "''"],
    ["plain word", "hello", "'hello'"],
    ["spaces", "a b  c", "'a b  c'"],
    ["single quote", "it's", "'it'\\''s'"],
    ["only a single quote", "'", "''\\'''"],
    ["consecutive single quotes", "''", "''\\'''\\'''"],
    ["leading and trailing quotes", "'x'", "''\\''x'\\'''"],
    ["double quotes", '"x"', "'\"x\"'"],
    ["backslashes", "a\\b\\", "'a\\b\\'"],
    ["variable expansion", "$HOME ${PATH}", "'$HOME ${PATH}'"],
    ["command substitution", "$(rm -rf /) `id`", "'$(rm -rf /) `id`'"],
    ["control operators", "a; b && c || d | e & f", "'a; b && c || d | e & f'"],
    ["redirections", "> out < in 2>&1", "'> out < in 2>&1'"],
    ["globs and tilde", "*.ts ?x [ab] ~", "'*.ts ?x [ab] ~'"],
    ["history and comments", "!! #comment", "'!! #comment'"],
    ["leading dash", "-rf", "'-rf'"],
    ["newlines and tabs", "a\nb\tc\r\n", "'a\nb\tc\r\n'"],
    ["multi-byte UTF-8", "héllo €😀", "'héllo €😀'"],
  ])("quotes %s", (_name, input, expected) => {
    expect(shellQuote(input)).toBe(expected);
  });

  it.each([
    "",
    "'",
    "''''",
    "a'b'c",
    "'\\''",
    "\\'",
    "$'x'",
    "end with quote'",
    "'start with quote",
    "😀'é'€",
  ])("round-trips through POSIX single-quote parsing: %j", (input) => {
    const quoted = shellQuote(input);
    expect(quoted.startsWith("'")).toBe(true);
    expect(quoted.endsWith("'")).toBe(true);
    expect(unquotePosix(quoted)).toBe(input);
  });

  it("is re-exported unchanged for sandbox runtime callers", () => {
    expect(runtimeShellQuote).toBe(shellQuote);
  });
});
