import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { createFileImportSpecifier } from "#internal/authored-module-loader.js";

describe("createFileImportSpecifier", () => {
  it("percent-encodes URL delimiters in absolute module paths", () => {
    const delimitedPath = resolve(join("pkg#1", "dir?v=2", "tool%20a.mjs"));
    const specifier = createFileImportSpecifier(delimitedPath);

    expect(specifier).toMatch(/^file:\/\//);
    expect(specifier).toContain("pkg%231");
    expect(specifier).toContain("dir%3Fv=2");
    expect(specifier).toContain("tool%2520a.mjs");
    expect(fileURLToPath(specifier)).toBe(delimitedPath);
  });

  it("leaves non-absolute specifiers unchanged", () => {
    expect(createFileImportSpecifier("./tools/lookup.mjs")).toBe("./tools/lookup.mjs");
  });
});
