import { describe, expect, it } from "vitest";

import {
  assertNoHostLocalText,
  assertNoHostRoots,
  assertPortableAgentEntryCode,
} from "#internal/portable/portable-guard.js";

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

  it("requires a leading boundary, so a short root does not match inside a URL", () => {
    expect(() => assertNoHostLocalText("https://example.com/app/x", ["/app"], "f")).not.toThrow();
    expect(() => assertNoHostLocalText("see https://app/docs", ["/app"], "f")).not.toThrow();
    expect(() => assertNoHostLocalText("/srv/app/x", ["/app"], "f")).not.toThrow();
    expect(() => assertNoHostLocalText('"/app/agent/x.ts"', ["/app"], "f")).toThrow(/leak/u);
    expect(() => assertNoHostLocalText("path=/app/agent", ["/app"], "f")).toThrow(/leak/u);
  });

  it("still finds a host root inside a file URL", () => {
    expect(() => assertNoHostRoots("file:///app/agent/x.ts", ["/app"], "f")).toThrow(/leak/u);
  });
});

describe("assertNoHostRoots", () => {
  it("does not treat file URLs or pnpm store paths in freeform text as host-local", () => {
    expect(() =>
      assertNoHostRoots("Never fetch file:///etc/passwd or /.pnpm/ paths.", ["/work/app"], "f"),
    ).not.toThrow();
  });
});

describe("assertPortableAgentEntryCode", () => {
  it.each([
    ['import "eve/dist/src/x.js";', /bare package specifier/u],
    ['import "eve\\\\dist\\\\x.js";', /bare package specifier/u],
    ['import "./local.js";', /bare package specifier/u],
    ['import "file:///x.js";', /leak|bare package specifier/u],
  ])("rejects %s", async (code, message) => {
    await expect(assertPortableAgentEntryCode(code, [])).rejects.toThrow(message);
  });

  it("accepts third-party specifiers that contain a dist segment", async () => {
    await expect(
      assertPortableAgentEntryCode(
        'import "shiki/dist/themes/nord.mjs";\nawait import("pkg/dist/x.js");',
        [],
      ),
    ).resolves.toBeUndefined();
  });

  it("accepts file URLs and pnpm store paths written in inlined prompt or skill text", async () => {
    const code = 'export const instructions = "Reject file:// URLs and /.pnpm/ paths.";';
    await expect(assertPortableAgentEntryCode(code, ["/work/app"])).resolves.toBeUndefined();
  });

  it("still rejects a host root inlined into the entry", async () => {
    await expect(
      assertPortableAgentEntryCode('export const root = "/work/app/agent";', ["/work/app"]),
    ).rejects.toThrow(/leak/u);
  });

  it("accepts bare package specifiers, static and dynamic", async () => {
    await expect(
      assertPortableAgentEntryCode('import "eve/tools";\nawait import("eve/extension");', []),
    ).resolves.toBeUndefined();
  });
});
