import { describe, expect, it } from "vitest";

import { webSearch } from "#tools/provided/web-search.js";

describe("webSearch", () => {
  it.each(["parallel", "exa"] as const)("configures the %s provider", (provider) => {
    expect(webSearch({ provider })).toMatchObject({
      kind: "eve:web-search-tool",
      provider,
    });
  });

  it("configures Exa options on provider: exa and fallback: exa", () => {
    const exa = {
      contents: { highlights: { maxCharacters: 200 } },
      numResults: 5,
    };
    expect(webSearch({ exa, provider: "exa" })).toMatchObject({
      exa,
      kind: "eve:web-search-tool",
      provider: "exa",
    });
    expect(webSearch({ exa, fallback: "exa", provider: "native" })).toMatchObject({
      exa,
      fallback: "exa",
      kind: "eve:web-search-tool",
      provider: "native",
    });
  });
});
