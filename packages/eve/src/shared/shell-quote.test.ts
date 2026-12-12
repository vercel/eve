import { describe, expect, it } from "vitest";

import { shellQuote } from "#shared/shell-quote.js";

function unquotePosix(quoted: string): string {
  let value = "";
  let index = 0;
  while (index < quoted.length) {
    if (quoted.startsWith("\\'", index)) {
      value += "'";
      index += 2;
      continue;
    }
    if (quoted[index] !== "'") {
      throw new Error(`Unquoted character ${JSON.stringify(quoted[index])} at ${index}`);
    }
    const close = quoted.indexOf("'", index + 1);
    if (close === -1) throw new Error(`Unterminated quote at ${index}`);
    value += quoted.slice(index + 1, close);
    index = close + 1;
  }
  return value;
}

describe("shellQuote", () => {
  it.each([
    { input: "", expected: "''" },
    { input: "plain", expected: "'plain'" },
    { input: "it's", expected: "'it'\\''s'" },
    { input: "'", expected: "''\\'''" },
    { input: "''", expected: "''\\'''\\'''" },
    { input: "'leading", expected: "''\\''leading'" },
    { input: "trailing'", expected: "'trailing'\\'''" },
    { input: "-rf", expected: "'-rf'" },
    { input: "a\\b", expected: "'a\\b'" },
    { input: "$HOME `id` $(whoami)", expected: "'$HOME `id` $(whoami)'" },
    { input: "a b\tc\nd", expected: "'a b\tc\nd'" },
    { input: "; | & < > * ? ! # ~", expected: "'; | & < > * ? ! # ~'" },
    { input: "héllo 日本 😀", expected: "'héllo 日本 😀'" },
  ])("quotes $input as $expected", ({ input, expected }) => {
    expect(shellQuote(input)).toBe(expected);
  });

  it.each([
    "",
    "'",
    "'''",
    'it\'s a "test"',
    "\\'",
    "\\\\'\\",
    "$'\\n'",
    "line1\nline2\n",
    "\0nul",
    "😀'😀",
    " leading and trailing spaces ",
  ])("round-trips %j through POSIX single-quote parsing", (input) => {
    const quoted = shellQuote(input);
    expect(quoted.startsWith("'")).toBe(true);
    expect(quoted.endsWith("'")).toBe(true);
    expect(unquotePosix(quoted)).toBe(input);
  });

  it("leaves no single quote outside a quoted segment or escape", () => {
    const quoted = shellQuote("a'b'c");
    expect(quoted.replaceAll("\\'", "").split("'").length % 2).toBe(1);
  });
});
