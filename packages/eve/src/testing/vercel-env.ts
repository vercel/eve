import { vi } from "vitest";

export const VERCEL_BUILD_TEST_ENV = {
  CI: "",
  VERCEL: "1",
  VERCEL_CI: "",
} as const;

export function stubVercelEnv(deploymentId?: string): void {
  vi.stubEnv("VERCEL", "1");
  vi.stubEnv("CI", "");
  vi.stubEnv("VERCEL_CI", "");
  if (deploymentId !== undefined) {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", deploymentId);
  }
}
