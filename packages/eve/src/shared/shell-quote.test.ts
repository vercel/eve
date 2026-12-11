import { describe, expect, it } from "vitest";

import { shellQuote } from "#shared/shell-quote.js";

const unquotePosixSingleQuoted = (quoted: string): string => {
  const match = /^'((?:[^']|'\\'')*)'$/.exec(quoted);
  if (!match) throw new Error(`Not a single-quoted POSIX word: ${quoted}`);
  return (match[1] ?? "").replaceAll("'\\''", "'");
};

describe("shellQuote", () => {
  it.each([
    { input: "", expected: "''" },
    { input: "plain", expected: "'plain'" },
    { input: "it's", expected: "'it'\\''s'" },
    { input: "'", expected: "''\\'''" },
    { input: "''", expected: "''\\'''\\'''" },
    { input: "'leading", expected: "''\\''leading'" },
    { input: "trailing'", expected: "'trailing'\\'''" },
  ])("quotes $input as $expected", ({ input, expected }) => {
    expect(shellQuote(input)).toBe(expected);
  });

  it.each([
    "a b\tc",
    "line1\nline2\r\n",
    "$HOME ${PATH} $(id) `id`",
    "; rm -rf / && echo || true | cat > out < in &",
    '"double" \\backslash\\ !history *glob? [set] ~user #comment',
    "--flag=value",
    "-",
    "é€😀 unicode",
    "nul\u0000byte",
  ])("wraps %j in a single quoted word that round-trips", (input) => {
    const quoted = shellQuote(input);
    expect(quoted.startsWith("'")).toBe(true);
    expect(quoted.endsWith("'")).toBe(true);
    expect(unquotePosixSingleQuoted(quoted)).toBe(input);
  });

  it("re-quotes already quoted text without collapsing it", () => {
    const once = shellQuote("it's");
    const twice = shellQuote(once);
    expect(unquotePosixSingleQuoted(twice)).toBe(once);
    expect(unquotePosixSingleQuoted(unquotePosixSingleQuoted(twice))).toBe("it's");
  });
});
