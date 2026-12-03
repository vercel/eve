import { describe, expect, it } from "vitest";

import { resolveExtensionExternalDependencyPaths } from "#internal/nitro/host/extension-external-dependencies.js";

describe("resolveExtensionExternalDependencyPaths", () => {
  it("resolves package entries from mounted extension packages", () => {
    expect(
      resolveExtensionExternalDependencyPaths([
        { externalDependencies: ["zod"], sourceRoot: process.cwd() },
      ]),
    ).toEqual({ zod: expect.stringMatching(/zod[/\\].*index\.(?:c?js|mjs)$/) });
  });

  it("resolves ESM-only packages without a require export", () => {
    expect(
      resolveExtensionExternalDependencyPaths([
        { externalDependencies: ["emulate"], sourceRoot: process.cwd() },
      ]),
    ).toEqual({ emulate: expect.stringMatching(/emulate[/\\]dist[/\\]api\.js$/) });
  });

  it("falls back to appRoot when the extension sourceRoot cannot resolve a dependency", () => {
    expect(
      resolveExtensionExternalDependencyPaths(
        [{ externalDependencies: ["zod"], sourceRoot: "/nonexistent-extension-root" }],
        { appRoot: process.cwd() },
      ),
    ).toEqual({ zod: expect.stringMatching(/zod[/\\].*index\.(?:c?js|mjs)$/) });
  });

  it("throws when a dependency cannot resolve from either the extension or appRoot", () => {
    expect(() =>
      resolveExtensionExternalDependencyPaths(
        [
          {
            externalDependencies: ["definitely-missing-extension-external"],
            sourceRoot: "/nonexistent-extension-root",
          },
        ],
        { appRoot: process.cwd() },
      ),
    ).toThrow(
      'Cannot resolve extension external dependency "definitely-missing-extension-external" from its mounted extension package.',
    );
  });
});
