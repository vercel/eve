import { describe, expect, it } from "vitest";
import {
  buildPath,
  canonicalAlternates,
  canonicalPathname,
  canonicalRoutes,
  integrationPath,
} from "./canonical";

describe("canonical routes", () => {
  it("uses one path model for hubs and detail pages", () => {
    expect(canonicalRoutes).toEqual({
      home: "/",
      benchmarks: "/benchmarks",
      challenge: "/challenge",
      changelog: "/changelog",
      eves: "/eves",
      integrations: "/integrations",
    });
    expect(integrationPath("slack")).toBe("/integrations/slack");
    expect(buildPath("support-agent-telegram")).toBe("/build/support-agent-telegram");
  });

  it("removes query and fragment variants from canonical paths", () => {
    expect(canonicalPathname("/integrations?filter=channel")).toBe("/integrations");
    expect(canonicalPathname("/docs/channels/overview#which-channel")).toBe(
      "/docs/channels/overview",
    );
  });

  it("preserves alternate representations and site RSS discovery while setting the HTML canonical", () => {
    expect(canonicalAlternates("/")).toEqual({
      canonical: "/",
      types: { "application/rss+xml": "/rss.xml" },
    });
    expect(
      canonicalAlternates("/docs/channels/overview?view=all", {
        types: { "text/markdown": "/docs/channels/overview.md" },
      }),
    ).toEqual({
      canonical: "/docs/channels/overview",
      types: {
        "application/rss+xml": "/rss.xml",
        "text/markdown": "/docs/channels/overview.md",
      },
    });
  });

  it.each(["https://other.example/docs", "//other.example/docs"])(
    "rejects cross-origin canonical value %s",
    (value) => {
      expect(() => canonicalPathname(value)).toThrow("Canonical path must be site-relative");
    },
  );
});
