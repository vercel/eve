import { describe, expect, it } from "vitest";

import { tryResolveExtensionExternalDependency } from "#internal/nitro/host/extension-external-dependencies.js";

describe("tryResolveExtensionExternalDependency", () => {
  it("resolves package entries from mounted extension packages", () => {
    expect(tryResolveExtensionExternalDependency("zod", [process.cwd()])).toMatch(
      /zod[/\\].*index\.(?:c?js|mjs)$/,
    );
  });

  it("resolves ESM-only packages without a require export", () => {
    expect(tryResolveExtensionExternalDependency("emulate", [process.cwd()])).toMatch(
      /emulate[/\\]dist[/\\]api\.js$/,
    );
  });

  it("falls back to later search roots when earlier roots cannot resolve a dependency", () => {
    expect(
      tryResolveExtensionExternalDependency("zod", ["/nonexistent-extension-root", process.cwd()]),
    ).toMatch(/zod[/\\].*index\.(?:c?js|mjs)$/);
  });

  it("returns undefined when a dependency cannot resolve from any search root", () => {
    expect(
      tryResolveExtensionExternalDependency("definitely-missing-extension-external", [
        "/nonexistent-extension-root",
        process.cwd(),
      ]),
    ).toBeUndefined();
  });
});
