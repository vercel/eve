import { describe, expect, it } from "vitest";
import { McpSkillCache } from "./mcp-skill-cache.js";

type Manifest = { uri: string; content: string };

describe("MCP skill metadata retention", () => {
  it("does not evict small entries to accommodate a manifest larger than the budget", async () => {
    const cache = new McpSkillCache<Manifest>();
    const expiresAt = Date.now() + 60_000;
    await cache.list(async (staged) => {
      for (const uri of ["first", "large", "last"]) {
        staged.store({ uri, content: uri === "large" ? "x".repeat(270_000) : uri }, expiresAt);
      }
      return { entries: [], expiresAt };
    });
    expect(cache.get("first")?.content).toBe("first");
    expect(cache.get("large")).toBeUndefined();
    expect(cache.get("last")?.content).toBe("last");
  });

  it("never publishes partial pages or lets an older direct lookup overwrite a new listing", async () => {
    const cache = new McpSkillCache<Manifest>();
    const expiresAt = Date.now() + 60_000;
    await expect(
      cache.list(async (staged) => {
        staged.store({ uri: "guide", content: "partial" }, expiresAt);
        throw new Error("bad cursor");
      }),
    ).rejects.toThrow("bad cursor");
    expect(cache.get("guide")).toBeUndefined();
    const direct = Promise.withResolvers<{ skill: Manifest; ttlMs: number }>();
    const pending = cache.refresh(() => direct.promise);
    await cache.list(async (staged) => {
      staged.store({ uri: "guide", content: "new" }, expiresAt);
      return { entries: [], expiresAt };
    });
    direct.resolve({ skill: { uri: "guide", content: "old" }, ttlMs: 60_000 });
    await pending;
    expect(cache.get("guide")?.content).toBe("new");
  });
});
