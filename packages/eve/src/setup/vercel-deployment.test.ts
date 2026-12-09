import { afterEach, describe, expect, it, vi } from "vitest";

import type { VercelCaptureResult } from "#setup/primitives/index.js";

import {
  resolveVercelDeployment,
  type VercelDeploymentResolutionDeps,
} from "./vercel-deployment.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const STANDARD = {
  ownerId: "team_a",
  projectId: "prj_target",
  name: "inbound",
  target: "production",
  customEnvironment: null,
};

describe("resolveVercelDeployment", () => {
  it("resolves from the host alone, without a scope, when no source is provided", async () => {
    const captureVercel = vi.fn<VercelDeploymentResolutionDeps["captureVercel"]>(async () => ({
      ok: true,
      stdout: JSON.stringify({ ...STANDARD, ownerId: "team_resolved" }),
    }));

    await expect(
      resolveVercelDeployment({
        workspaceRoot: "/repo",
        host: "inbound.example.com",
        deps: { captureVercel },
      }),
    ).resolves.toMatchObject({
      kind: "resolved",
      target: {
        origin: "https://inbound.example.com",
        deployment: {
          provider: "vercel",
          ownerId: "team_resolved",
          projectId: "prj_target",
          projectName: "inbound",
          environment: "production",
        },
      },
    });
    expect(captureVercel).toHaveBeenCalledWith(
      ["api", "/v13/deployments/inbound.example.com", "--raw"],
      expect.objectContaining({ cwd: "/repo", nonInteractive: true, timeoutMs: 10_000 }),
    );
  });

  it("scopes the lookup and cross-checks the project when a source is provided", async () => {
    const captureVercel = vi.fn<VercelDeploymentResolutionDeps["captureVercel"]>(async () => ({
      ok: true,
      stdout: JSON.stringify(STANDARD),
    }));

    await expect(
      resolveVercelDeployment({
        workspaceRoot: "/repo",
        host: "inbound.example.com",
        source: { orgId: "team_a", projectId: "prj_target" },
        deps: { captureVercel },
      }),
    ).resolves.toMatchObject({
      kind: "resolved",
      target: { deployment: { ownerId: "team_a", projectId: "prj_target" } },
    });
    expect(captureVercel).toHaveBeenCalledWith(
      ["api", "/v13/deployments/inbound.example.com", "--scope", "team_a", "--raw"],
      expect.objectContaining({ cwd: "/repo" }),
    );
  });

  it("scopes the lookup to a selected team without requiring a project", async () => {
    const captureVercel = vi.fn<VercelDeploymentResolutionDeps["captureVercel"]>(async () => ({
      ok: true,
      stdout: JSON.stringify(STANDARD),
    }));

    await expect(
      resolveVercelDeployment({
        workspaceRoot: "/repo",
        host: "inbound.example.com",
        scope: "team_a",
        deps: { captureVercel },
      }),
    ).resolves.toMatchObject({
      kind: "resolved",
      target: { deployment: { ownerId: "team_a", projectId: "prj_target" } },
    });
    expect(captureVercel).toHaveBeenCalledWith(
      ["api", "/v13/deployments/inbound.example.com", "--scope", "team_a", "--raw"],
      expect.objectContaining({ cwd: "/repo" }),
    );
  });

  it("derives the canonical owner id from the response, not the queried scope", async () => {
    const captureVercel = vi.fn<VercelDeploymentResolutionDeps["captureVercel"]>(async () => ({
      ok: true,
      stdout: JSON.stringify({ ...STANDARD, ownerId: "team_acme" }),
    }));

    const resolution = await resolveVercelDeployment({
      workspaceRoot: "/repo",
      host: "inbound.example.com",
      source: { orgId: "acme", projectId: "prj_target" },
      deps: { captureVercel },
    });

    expect(resolution).toMatchObject({
      kind: "resolved",
      target: { deployment: { ownerId: "team_acme", projectId: "prj_target" } },
    });
    expect(captureVercel).toHaveBeenCalledWith(
      ["api", "/v13/deployments/inbound.example.com", "--scope", "acme", "--raw"],
      expect.objectContaining({ cwd: "/repo" }),
    );
  });

  it("reports a denied scope as forbidden so the caller can re-authenticate", async () => {
    const captureVercel = vi.fn<VercelDeploymentResolutionDeps["captureVercel"]>(async () => ({
      ok: false,
      failure: {
        code: 1,
        stdout: JSON.stringify({ error: { code: "forbidden", message: "SSO required" } }),
        stderr: "",
        message: "vercel api /v13/deployments/inbound.example.com exited with code 1.",
      },
    }));

    await expect(
      resolveVercelDeployment({
        workspaceRoot: "/repo",
        host: "inbound.example.com",
        deps: { captureVercel },
      }),
    ).resolves.toEqual({ kind: "forbidden" });
    expect(captureVercel).toHaveBeenCalledTimes(1);
  });

  it("rejects a deployment from a different project under the same owner", async () => {
    await expect(
      resolveVercelDeployment({
        workspaceRoot: "/repo",
        host: "other.example.com",
        source: { orgId: "team_a", projectId: "prj_source" },
        deps: {
          captureVercel: async () => ({
            ok: true,
            stdout: JSON.stringify({ ...STANDARD, projectId: "prj_other", name: "other" }),
          }),
        },
      }),
    ).resolves.toEqual({
      kind: "project-mismatch",
      expectedProjectId: "prj_source",
      actualProjectId: "prj_other",
    });
  });

  it("distinguishes not-found, operational, and invalid-response failures", async () => {
    const captures: VercelCaptureResult[] = [
      {
        ok: true,
        stdout: JSON.stringify({ error: { code: "not_found", message: "missing" } }),
      },
      {
        ok: false,
        failure: { code: 1, stdout: "", stderr: "", message: "vercel api exited with code 1." },
      },
      { ok: true, stdout: "not json" },
      { ok: true, stdout: JSON.stringify({ projectId: "prj_target" }) },
    ];
    const captureVercel = vi.fn<VercelDeploymentResolutionDeps["captureVercel"]>(async () => {
      const result = captures.shift();
      if (result === undefined) throw new Error("Unexpected Vercel lookup");
      return result;
    });
    const input = {
      workspaceRoot: "/repo",
      host: "inbound.example.com",
      source: { orgId: "team_a", projectId: "prj_target" },
      deps: { captureVercel },
    };

    await expect(resolveVercelDeployment(input)).resolves.toEqual({ kind: "not-found" });
    await expect(resolveVercelDeployment(input)).resolves.toMatchObject({
      kind: "failed",
      failure: { cause: "vercel", failure: { message: "vercel api exited with code 1." } },
    });
    await expect(resolveVercelDeployment(input)).resolves.toEqual({
      kind: "failed",
      failure: {
        cause: "invalid-json",
        message: "Vercel returned invalid deployment JSON.",
      },
    });
    await expect(resolveVercelDeployment(input)).resolves.toEqual({
      kind: "failed",
      failure: {
        cause: "invalid-shape",
        message: "Vercel returned an invalid deployment response.",
      },
    });
  });

  it("does not infer not-found from an operational error's command text", async () => {
    await expect(
      resolveVercelDeployment({
        workspaceRoot: "/repo",
        host: "preview-404.example.com",
        source: { orgId: "team_a", projectId: "prj_target" },
        deps: {
          captureVercel: async () => ({
            ok: false,
            failure: {
              code: 1,
              stdout: JSON.stringify({ error: { code: "internal", message: "boom" } }),
              stderr: "",
              message: "vercel api /v13/deployments/preview-404.example.com exited with code 1.",
            },
          }),
        },
      }),
    ).resolves.toMatchObject({
      kind: "failed",
      failure: { cause: "vercel" },
    });
  });

  it("retries transient rate-limit and timeout failures before resolving", async () => {
    vi.useFakeTimers();
    const captureVercel = vi
      .fn<VercelDeploymentResolutionDeps["captureVercel"]>()
      .mockResolvedValueOnce({
        ok: true,
        stdout: JSON.stringify({ error: { code: "rate_limited", message: "Too Many Requests" } }),
      })
      .mockResolvedValueOnce({
        ok: false,
        failure: { code: null, stdout: "", stderr: "", message: "vercel api timed out after 10s." },
      })
      .mockResolvedValueOnce({
        ok: true,
        stdout: JSON.stringify(STANDARD),
      });

    const pending = resolveVercelDeployment({
      workspaceRoot: "/repo",
      host: "inbound.example.com",
      source: { orgId: "team_a", projectId: "prj_target" },
      deps: { captureVercel },
    });
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toMatchObject({
      kind: "resolved",
      target: { deployment: { ownerId: "team_a", projectId: "prj_target" } },
    });
    expect(captureVercel).toHaveBeenCalledTimes(3);
  });

  it.each([
    "HTTP 503: upstream host not found for preview-404.sso.example.com",
    "Error: request_failed\nError: 503 Service Unavailable",
    "Error: service_unavailable",
    "Error: AggregateError [ECONNRESET]",
  ])("returns failed after exhausting retries on %s", async (stderr) => {
    vi.useFakeTimers();
    const captureVercel = vi.fn<VercelDeploymentResolutionDeps["captureVercel"]>(async () => ({
      ok: false,
      failure: { code: 1, stdout: "", stderr, message: "vercel api exited with code 1." },
    }));

    const pending = resolveVercelDeployment({
      workspaceRoot: "/repo",
      host: "preview-404.sso.example.com",
      deps: { captureVercel },
    });
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toMatchObject({
      kind: "failed",
      failure: { cause: "vercel", failure: { stderr } },
    });
    expect(captureVercel).toHaveBeenCalledTimes(3);
  });

  it("stops retrying immediately when aborted during retry backoff", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const captureVercel = vi.fn<VercelDeploymentResolutionDeps["captureVercel"]>(async () => ({
      ok: false,
      failure: { code: null, stdout: "", stderr: "", message: "vercel api timed out." },
    }));

    const pending = resolveVercelDeployment({
      workspaceRoot: "/repo",
      host: "inbound.example.com",
      signal: controller.signal,
      deps: { captureVercel },
    });
    await Promise.resolve();
    controller.abort();

    await expect(pending).resolves.toEqual({ kind: "cancelled" });
    expect(captureVercel).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: "the Vercel CLI is missing",
      failure: { errno: "ENOENT", stdout: "", stderr: "", message: "Vercel CLI not found." },
    },
    {
      label: "only the command contains 503",
      failure: {
        code: 1,
        stdout: JSON.stringify({ error: { code: "bad_request", message: "invalid host" } }),
        stderr: "",
        message: "vercel api /v13/deployments/checkout-503.example.com exited with code 1.",
      },
    },
    {
      label: "the API message echoes a hostname containing 503",
      failure: {
        code: 1,
        stdout: JSON.stringify({
          error: { code: "bad_request", message: "invalid host checkout-503.example.com" },
        }),
        stderr: "",
        message: "vercel api exited with code 1.",
      },
    },
  ])("does not retry when $label", async ({ failure }) => {
    vi.useFakeTimers();
    const captureVercel = vi.fn<VercelDeploymentResolutionDeps["captureVercel"]>(async () => ({
      ok: false,
      failure,
    }));
    const pending = resolveVercelDeployment({
      workspaceRoot: "/repo",
      host: "checkout-503.example.com",
      deps: { captureVercel },
    });
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toMatchObject({ kind: "failed" });
    expect(captureVercel).toHaveBeenCalledTimes(1);
  });
});
