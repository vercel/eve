import { describe, expect, it } from "vitest";

import {
  assertNoHostLocalText,
  assertPortableAgentEntryCode,
} from "#internal/portable-bundle/portable-bundle-guard.js";

describe("assertNoHostLocalText", () => {
  it("rejects the host root, with either slash style, and a file URL or pnpm store path", () => {
    expect(() => assertNoHostLocalText("/work/app/agent/x.ts", ["/work/app"], "f")).toThrow(
      /leak/u,
    );
    expect(() => assertNoHostLocalText("C:\\work\\app\\agent", ["C:/work/app"], "f")).toThrow(
      /leak/u,
    );
    expect(() => assertNoHostLocalText("file:///x", [], "f")).toThrow(/leak/u);
    expect(() => assertNoHostLocalText("a/.pnpm/b", [], "f")).toThrow(/leak/u);
  });

  it("requires a path boundary, so a sibling directory with the same prefix is not a leak", () => {
    expect(() => assertNoHostLocalText("/work/app-two/x", ["/work/app"], "f")).not.toThrow();
    expect(() => assertNoHostLocalText("/work/app.old", ["/work/app"], "f")).not.toThrow();
    expect(() => assertNoHostLocalText('"/work/app"', ["/work/app"], "f")).toThrow(/leak/u);
  });
});

describe("assertPortableAgentEntryCode", () => {
  it.each([
    ['import "eve/dist/src/x.js";', /bare package specifier/u],
    ['import "pkg\\\\dist\\\\x.js";', /bare package specifier/u],
    ['import "./local.js";', /bare package specifier/u],
    ['import "file:///x.js";', /leak|bare package specifier/u],
  ])("rejects %s", async (code, message) => {
    await expect(assertPortableAgentEntryCode(code, [])).rejects.toThrow(message);
  });

  it("accepts bare package specifiers, static and dynamic", async () => {
    await expect(
      assertPortableAgentEntryCode('import "eve/tools";\nawait import("eve/extension");', []),
    ).resolves.toBeUndefined();
  });
});
