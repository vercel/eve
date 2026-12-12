import { describe, expect, it } from "vitest";

import { applyEnvUpdates, hasEnvKey, parseEnvValues, readEnvValue } from "./append-env.js";

describe("parseEnvValues and readEnvValue", () => {
  it("parses plain, quoted, export-prefixed, and CRLF entries", () => {
    const raw = [
      "# comment",
      "PLAIN=abc",
      'export QUOTED="hello world"',
      "SINGLE='value'",
      "EMPTY=",
      "",
    ].join("\r\n");

    expect(parseEnvValues(raw)).toEqual({
      PLAIN: "abc",
      QUOTED: "hello world",
      SINGLE: "value",
      EMPTY: "",
    });
    expect(readEnvValue(raw, "QUOTED")).toBe("hello world");
    expect(readEnvValue(raw, "MISSING")).toBeUndefined();
    expect(readEnvValue(undefined, "PLAIN")).toBeUndefined();
  });

  it("detects export-prefixed and whitespace-padded keys with hasEnvKey", () => {
    const raw = "  export TELEGRAM_BOT_TOKEN = 123:abc\r\nOTHER=1\r\n";

    expect(hasEnvKey(raw, "TELEGRAM_BOT_TOKEN")).toBe(true);
    expect(hasEnvKey(raw, "OTHER")).toBe(true);
    expect(hasEnvKey(raw, "MISSING")).toBe(false);
  });
});

describe("applyEnvUpdates", () => {
  it("preserves CRLF line endings when appending and replacing values", () => {
    const existing = "FIRST=1\r\nexport SECOND=2\r\n";

    const seeded = applyEnvUpdates(existing, { SECOND: "new", THIRD: "3" });
    expect(seeded).toEqual({
      content: "FIRST=1\r\nexport SECOND=2\r\nTHIRD=3\r\n",
      written: ["THIRD"],
      skipped: ["SECOND"],
    });

    const forced = applyEnvUpdates(existing, { SECOND: "new" }, { force: true });
    expect(forced).toEqual({
      content: "FIRST=1\r\nexport SECOND=new\r\n",
      written: ["SECOND"],
      skipped: [],
    });
  });

  it("does not duplicate export-prefixed keys in seed mode", () => {
    const existing = "export AI_GATEWAY_API_KEY=sk-existing\n";
    const result = applyEnvUpdates(existing, { AI_GATEWAY_API_KEY: "sk-new" });

    expect(result).toEqual({
      content: "export AI_GATEWAY_API_KEY=sk-existing\n",
      written: [],
      skipped: ["AI_GATEWAY_API_KEY"],
    });
  });

  it("creates LF-terminated content when starting from an empty file", () => {
    const result = applyEnvUpdates("", { FOO: "bar", BAZ: "" });

    expect(result).toEqual({
      content: "FOO=bar\nBAZ=\n",
      written: ["FOO", "BAZ"],
      skipped: [],
    });
  });
});
