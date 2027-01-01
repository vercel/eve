import { describe, expect, it } from "vitest";

import { createHostNoExternals } from "#internal/nitro/host/externals-policy.js";

describe("createHostNoExternals", () => {
  it("matches mounted extension root and subpath specifiers without matching sibling packages or unrelated eve subpaths", () => {
    const entries = createHostNoExternals(
      [],
      [
        {
          externalDependencies: [],
          mountId: "extensions/review",
          mountLogicalPath: "extensions/review.ts",
          mountSourceId: "extensions/review.ts",
          mountSourcePath: "/app/agent/extensions/review.ts",
          namespace: "review",
          packageName: "@acme/review",
          sourceRoot: "/app/node_modules/@acme/review/dist/extension",
          specifier: "@acme/review",
        },
        {
          externalDependencies: [],
          mountId: "extensions/local",
          mountLogicalPath: "extensions/local.ts",
          mountSourceId: "extensions/local.ts",
          mountSourcePath: "/app/agent/extensions/local.ts",
          namespace: "local",
          packageName: "@acme/local-ext",
          sourceRoot: "/app/packages/local-ext/dist/extension",
          specifier: "../../packages/local-ext",
        },
        {
          externalDependencies: [],
          mountId: "extensions/code",
          mountLogicalPath: "extensions/code.ts",
          mountSourceId: "extensions/code.ts",
          mountSourcePath: "/app/agent/extensions/code.ts",
          namespace: "code",
          packageName: "eve",
          sourceRoot: "/app/node_modules/eve/dist/src/extensions/code/extension",
          specifier: "eve/extensions/code",
        },
      ],
    );
    const patterns = entries.filter((entry): entry is RegExp => entry instanceof RegExp);
    const matches = (specifier: string) => patterns.some((pattern) => pattern.test(specifier));

    expect(matches("@acme/review")).toBe(true);
    expect(matches("@acme/review/handlers")).toBe(true);
    expect(matches("@acme/review/handlers?eve-mount=extensions%2Freview")).toBe(true);
    expect(matches("@acme/review-other")).toBe(false);

    expect(matches("@acme/local-ext")).toBe(true);
    expect(matches("@acme/local-ext/handlers")).toBe(true);

    expect(matches("eve/extensions/code")).toBe(true);
    expect(matches("eve/extensions/code/tools")).toBe(true);
    expect(matches("eve/channels")).toBe(false);
    expect(matches("eve")).toBe(false);
  });
});
