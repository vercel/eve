import { describe, expect, it } from "vitest";

import { shellQuote as runtimeShellQuote } from "#sandbox/runtime/shell-quote.js";
import { shellQuote } from "#shared/shell-quote.js";

function parsePosixWord(word: string): string {
  let value = "";
  let index = 0;
  while (index < word.length) {
    const char = word[index];
    if (char === "'") {
      const end = word.indexOf("'", index + 1);
      if (end === -1) {
        throw new Error(`Unterminated single quote at ${index} in ${JSON.stringify(word)}`);
      }
      value += word.slice(index + 1, end);
      index = end + 1;
    } else if (char === "\\" && index + 1 < word.length) {
      value += word[index + 1];
      index += 2;
    } else {
      throw new Error(`Unquoted ${JSON.stringify(char)} at ${index} in ${JSON.stringify(word)}`);
    }
  }
  return value;
}

const SAMPLES = [
  "",
  "plain",
  "with space",
  "'",
  "''",
  "it's",
  "'leading",
  "trailing'",
  "a'b'c",
  "\\",
  "back\\slash\\'",
  "$HOME ${PATH} $(id) `id`",
  "; rm -rf / && echo | cat > /tmp/x < /dev/null &",
  "* ? [a-z] ~ # !",
  '"double" quotes',
  "line\nbreak\r\n\ttab",
  "-n",
  "--flag=value",
  "héllo € 😀 中文",
  " leading and trailing ",
];

describe("shellQuote", () => {
  it("is re-exported unchanged by the sandbox runtime", () => {
    expect(runtimeShellQuote).toBe(shellQuote);
  });

  it("quotes the empty string as an explicit empty word", () => {
    expect(shellQuote("")).toBe("''");
  });

  it("wraps metacharacters verbatim inside single quotes", () => {
    expect(shellQuote("$HOME `id` $(id)")).toBe("'$HOME `id` $(id)'");
    expect(shellQuote("a\\b")).toBe("'a\\b'");
    expect(shellQuote("x\ny")).toBe("'x\ny'");
  });

  it("closes, escapes, and reopens around single quotes", () => {
    expect(shellQuote("'")).toBe("''\\'''");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote("''")).toBe("''\\'''\\'''");
  });

  it.each(SAMPLES)("round-trips %j through POSIX word parsing", (value) => {
    const quoted = shellQuote(value);
    expect(quoted.startsWith("'")).toBe(true);
    expect(quoted.endsWith("'")).toBe(true);
    expect(parsePosixWord(quoted)).toBe(value);
  });

  it("keeps quoted words separate when joined into a command", () => {
    const args = ["printf", "%s\n", "a b", "it's", ""];
    const command = args.map(shellQuote).join(" ");
    expect(command.split(/ (?=')/).map(parsePosixWord)).toEqual(args);
  });
});
