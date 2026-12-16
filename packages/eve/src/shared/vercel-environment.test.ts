import { afterEach, describe, expect, it, vi } from "vitest";

import { isVercelEnvironment } from "#shared/vercel-environment.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("isVercelEnvironment", () => {
  it("matches VERCEL=1 from an explicit env object", () => {
    for (const env of [{ VERCEL: "1" }, { VERCEL: " 1 " }, { VERCEL: "1", VERCEL_CI: "1" }]) {
      expect(isVercelEnvironment(env)).toBe(true);
    }

    for (const env of [
      { VERCEL_CI: "1" },
      { VERCEL: "" },
      { VERCEL: "0" },
      { VERCEL: "false" },
      {},
    ]) {
      expect(isVercelEnvironment(env)).toBe(false);
    }
  });

  it("reads process.env when no env object is provided", () => {
    vi.stubEnv("VERCEL", "1");
    expect(isVercelEnvironment()).toBe(true);

    vi.stubEnv("VERCEL", "");
    vi.stubEnv("VERCEL_CI", "1");
    expect(isVercelEnvironment()).toBe(false);
  });
});
