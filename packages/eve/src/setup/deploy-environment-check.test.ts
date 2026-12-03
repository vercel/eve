import { describe, expect, it, vi } from "vitest";

import type { captureVercel } from "#setup/primitives/run-vercel.js";

import { checkDeployEnvironment } from "./deploy-environment-check.js";

function createDeps(local: Record<string, string>, envs: unknown[] = []) {
  return {
    readLocalEnvironment: vi.fn(() => new Map(Object.entries(local))),
    captureVercel: vi.fn<typeof captureVercel>(async () => ({
      ok: true,
      stdout: JSON.stringify({ envs }),
    })),
  };
}

describe("checkDeployEnvironment", () => {
  it("compares names against unscoped Production variables and bounds the lookup", async () => {
    const deps = createDeps(
      { ZEBRA_TOKEN: "local-zebra", OPENAI_API_KEY: "local-openai", SHARED_KEY: "local-shared" },
      [
        { key: "SHARED_KEY", target: ["production"], value: "remote-shared" },
        { key: "OPENAI_API_KEY", target: ["production"], gitBranch: "main" },
      ],
    );
    const { signal } = new AbortController();

    await expect(checkDeployEnvironment("/tmp/project", { deps, signal })).resolves.toEqual({
      checked: true,
      missing: ["OPENAI_API_KEY", "ZEBRA_TOKEN"],
    });
    expect(deps.captureVercel).toHaveBeenCalledExactlyOnceWith(
      ["env", "list", "production", "--json"],
      { cwd: "/tmp/project", nonInteractive: true, signal, timeoutMs: 10_000 },
    );
  });

  it("skips the lookup when only Vercel-provided or runtime variables are present", async () => {
    const deps = createDeps({ NODE_ENV: "development", VERCEL_OIDC_TOKEN: "token" });

    await expect(checkDeployEnvironment("/tmp/project", { deps })).resolves.toEqual({
      checked: true,
      missing: [],
    });
    expect(deps.captureVercel).not.toHaveBeenCalled();
  });

  it("skips the lookup when reading local env files throws", async () => {
    const deps = createDeps({});
    deps.readLocalEnvironment.mockImplementation(() => {
      throw new Error("Cannot read .env.local");
    });

    await expect(checkDeployEnvironment("/tmp/project", { deps })).resolves.toEqual({
      checked: false,
      missing: [],
    });
    expect(deps.captureVercel).not.toHaveBeenCalled();
  });

  it.each(["failed", "rejected", "malformed"] as const)(
    "does not report missing variables when the Vercel lookup is %s",
    async (outcome) => {
      const deps = createDeps({ OPENAI_API_KEY: "local-openai" });
      if (outcome === "failed") {
        deps.captureVercel.mockResolvedValue({
          ok: false,
          failure: { message: "timed out", stderr: "", stdout: "" },
        });
      } else if (outcome === "rejected") {
        deps.captureVercel.mockRejectedValue(new Error("Could not start Vercel CLI"));
      } else {
        deps.captureVercel.mockResolvedValue({ ok: true, stdout: "not JSON" });
      }

      await expect(checkDeployEnvironment("/tmp/project", { deps })).resolves.toEqual({
        checked: false,
        missing: [],
      });
    },
  );

  it("propagates cancellation instead of treating it as an unavailable check", async () => {
    const deps = createDeps({ OPENAI_API_KEY: "local-openai" });
    const controller = new AbortController();
    const reason = new Error("Deploy cancelled");
    deps.captureVercel.mockImplementation(async () => {
      controller.abort(reason);
      return { ok: false, failure: { message: "aborted", stderr: "", stdout: "" } };
    });

    await expect(
      checkDeployEnvironment("/tmp/project", { deps, signal: controller.signal }),
    ).rejects.toBe(reason);
  });
});
