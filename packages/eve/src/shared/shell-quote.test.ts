import { describe, expect, it } from "vitest";

import { shellQuote as runtimeShellQuote } from "#sandbox/runtime/shell-quote.js";
import { shellQuote } from "#shared/shell-quote.js";

function posixUnquote(quoted: string): string {
  let value = "";
  let index = 0;
  while (index < quoted.length) {
    const char = quoted[index];
    if (char === "'") {
      const end = quoted.indexOf("'", index + 1);
      if (end === -1) throw new Error(`Unterminated single quote at ${index} in ${quoted}`);
      value += quoted.slice(index + 1, end);
      index = end + 1;
    } else if (char === "\\" && index + 1 < quoted.length) {
      value += quoted[index + 1];
      index += 2;
    } else {
      throw new Error(`Unquoted character ${JSON.stringify(char)} at ${index} in ${quoted}`);
    }
  }
  return value;
}

const TRICKY_VALUES = [
  "",
  " ",
  "'",
  "''",
  "'''",
  "it's",
  "'leading",
  "trailing'",
  "\\",
  "\\'",
  "'\\''",
  '"double"',
  "$HOME ${PATH} $(id) `id`",
  "a; rm -rf / && echo | cat > /dev/null < x &",
  "*.ts ?.js [abc] {a,b} ~user !! #comment",
  "-rf",
  "--flag=value with spaces",
  "line one\nline two\r\n",
  "\ttabbed\t",
  "\u00e9\u20ac\u{1F600}\u4e2d\u6587",
  "\u{1F469}\u200d\u{1F4BB}",
  "%s %n %%",
];

describe("shellQuote", () => {
  it("quotes the empty string as an explicit empty argument", () => {
    expect(shellQuote("")).toBe("''");
  });

  it("wraps plain values in single quotes", () => {
    expect(shellQuote("abc")).toBe("'abc'");
  });

  it("closes, escapes, and reopens around embedded single quotes", () => {
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote("''")).toBe("''\\'''\\'''");
  });

  it("leaves shell metacharacters, whitespace, and backslashes literal", () => {
    for (const value of TRICKY_VALUES.filter((candidate) => !candidate.includes("'"))) {
      expect(shellQuote(value)).toBe(`'${value}'`);
    }
  });

  it("round-trips every tricky value through POSIX single-quote parsing", () => {
    for (const value of TRICKY_VALUES) {
      expect(posixUnquote(shellQuote(value))).toBe(value);
    }
  });

  it("produces one shell word when concatenated with other quoted values", () => {
    const joined = TRICKY_VALUES.map(shellQuote).join("");
    expect(posixUnquote(joined)).toBe(TRICKY_VALUES.join(""));
  });

  it("is re-exported unchanged from the sandbox runtime", () => {
    expect(runtimeShellQuote).toBe(shellQuote);
  });
});
