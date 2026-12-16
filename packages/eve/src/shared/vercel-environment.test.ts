import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isVercelBuildEnvironment,
  isVercelEnvironment,
  isVercelRuntimeEnvironment,
} from "#shared/vercel-environment.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("vercel environment detection", () => {
  it("recognizes VERCEL=1 from an explicit env object", () => {
    for (const check of [
      isVercelEnvironment,
      isVercelBuildEnvironment,
      isVercelRuntimeEnvironment,
    ]) {
      expect(check({ VERCEL: "1" })).toBe(true);
      expect(check({ VERCEL: " 1 " })).toBe(true);
      expect(check({ VERCEL: "" })).toBe(false);
      expect(check({ VERCEL: "0" })).toBe(false);
      expect(check({})).toBe(false);
    }
  });

  it("reads process.env when no env object is provided", () => {
    vi.stubEnv("VERCEL", "1");
    expect(isVercelEnvironment()).toBe(true);
    expect(isVercelBuildEnvironment()).toBe(true);
    expect(isVercelRuntimeEnvironment()).toBe(true);

    vi.stubEnv("VERCEL", "");
    expect(isVercelEnvironment()).toBe(false);
    expect(isVercelBuildEnvironment()).toBe(false);
    expect(isVercelRuntimeEnvironment()).toBe(false);
  });
});
