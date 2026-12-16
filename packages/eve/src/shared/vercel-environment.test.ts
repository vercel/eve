import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isVercelBuildEnvironment,
  isVercelCiEnvironment,
  isVercelEnvironment,
  isVercelRuntimeEnvironment,
} from "#shared/vercel-environment.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("vercel environment detection", () => {
  it("recognizes Vercel deployment and build environments via VERCEL=1", () => {
    for (const env of [{ VERCEL: "1" }, { VERCEL: " 1 " }, { VERCEL: "1", VERCEL_CI: "1" }]) {
      expect(isVercelEnvironment(env)).toBe(true);
      expect(isVercelBuildEnvironment(env)).toBe(true);
      expect(isVercelRuntimeEnvironment(env)).toBe(true);
    }

    for (const env of [{ VERCEL_CI: "1" }, { VERCEL: "" }, { VERCEL: "0" }, {}]) {
      expect(isVercelEnvironment(env)).toBe(false);
      expect(isVercelBuildEnvironment(env)).toBe(false);
      expect(isVercelRuntimeEnvironment(env)).toBe(false);
    }
  });

  it("recognizes Vercel CI via VERCEL_CI", () => {
    for (const env of [{ VERCEL_CI: "1" }, { VERCEL_CI: " true " }, { VERCEL_CI: "true" }]) {
      expect(isVercelCiEnvironment(env)).toBe(true);
    }

    for (const env of [{ VERCEL: "1" }, { VERCEL_CI: "" }, { VERCEL_CI: "0" }, {}]) {
      expect(isVercelCiEnvironment(env)).toBe(false);
    }
  });

  it("reads process.env when no env object is provided", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_CI", "");
    expect(isVercelCiEnvironment()).toBe(false);
    expect(isVercelEnvironment()).toBe(true);
    expect(isVercelBuildEnvironment()).toBe(true);
    expect(isVercelRuntimeEnvironment()).toBe(true);

    vi.stubEnv("VERCEL", "");
    vi.stubEnv("VERCEL_CI", "1");
    expect(isVercelCiEnvironment()).toBe(true);
    expect(isVercelEnvironment()).toBe(false);
    expect(isVercelBuildEnvironment()).toBe(false);
    expect(isVercelRuntimeEnvironment()).toBe(false);
  });
});
