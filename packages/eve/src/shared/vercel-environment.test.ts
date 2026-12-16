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
  it("recognizes Vercel deployment, Vercel build, GitHub Actions, and local vercel build environments", () => {
    for (const env of [
      { VERCEL: "1" },
      { VERCEL: " 1 " },
      { CI: "1", VERCEL: "1", VERCEL_DEPLOYMENT_ID: "dpl_123" },
      { CI: "true", VERCEL: "1", VERCEL_DEPLOYMENT_ID: "dpl_123" },
      { VERCEL: "1", VERCEL_CI: "1", VERCEL_DEPLOYMENT_ID: "dpl_123" },
      { VERCEL: "1", VERCEL_DEPLOYMENT_ID: "dpl_123" },
      { CI: "true", GITHUB_ACTIONS: "true", VERCEL: "1" },
      { CI: "true", GITLAB_CI: "true", VERCEL: "1" },
      { CI: "true", NOW_BUILDER: "1", VERCEL: "1" },
      { CI: "true", VERCEL: "1", __VERCEL_BUILD_RUNNING: "1" },
    ]) {
      expect(isVercelCiEnvironment(env)).toBe(false);
      expect(isVercelEnvironment(env)).toBe(true);
      expect(isVercelBuildEnvironment(env)).toBe(true);
      expect(isVercelRuntimeEnvironment(env)).toBe(true);
    }
  });

  it("treats Vercel CI and non-Vercel environments as outside Vercel deployment mode", () => {
    for (const env of [
      { CI: "true", VERCEL: "1" },
      { CI: "true", VERCEL: "1", VERCEL_DEPLOYMENT_ID: "" },
      { VERCEL: "1", VERCEL_CI: "1" },
      { VERCEL_CI: "true" },
    ]) {
      expect(isVercelCiEnvironment(env)).toBe(true);
      expect(isVercelEnvironment(env)).toBe(false);
      expect(isVercelBuildEnvironment(env)).toBe(false);
      expect(isVercelRuntimeEnvironment(env)).toBe(false);
    }

    for (const env of [{ VERCEL: "" }, { VERCEL: "0" }, {}]) {
      expect(isVercelCiEnvironment(env)).toBe(false);
      expect(isVercelEnvironment(env)).toBe(false);
      expect(isVercelBuildEnvironment(env)).toBe(false);
      expect(isVercelRuntimeEnvironment(env)).toBe(false);
    }
  });

  it("reads process.env when no env object is provided", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_test");
    expect(isVercelCiEnvironment()).toBe(false);
    expect(isVercelEnvironment()).toBe(true);
    expect(isVercelBuildEnvironment()).toBe(true);
    expect(isVercelRuntimeEnvironment()).toBe(true);

    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "");
    vi.stubEnv("CI", "true");
    vi.stubEnv("GITHUB_ACTIONS", "");
    expect(isVercelCiEnvironment()).toBe(true);
    expect(isVercelEnvironment()).toBe(false);
    expect(isVercelBuildEnvironment()).toBe(false);
    expect(isVercelRuntimeEnvironment()).toBe(false);
  });
});
