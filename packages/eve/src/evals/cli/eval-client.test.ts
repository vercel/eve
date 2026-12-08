import { readFile } from "node:fs/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveTestVercelTarget } from "#internal/testing/verified-vercel-target.js";
import type { DevelopmentOidcTokenResolution } from "#services/dev-client/request-headers.js";
import {
  resolveVercelDeployment,
  type VercelDeploymentResolutionDeps,
} from "#setup/vercel-deployment.js";

import { createEvalClient, resolveEvalClientOptions } from "./eval-client.js";

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  readFile: vi.fn(),
}));

const VERIFIED_TARGET = await resolveTestVercelTarget({
  host: "example.vercel.app",
  projectId: "prj_example",
  projectName: "example",
});

describe("resolveEvalClientOptions", () => {
  beforeEach(() => {
    vi.stubEnv("EVE_EVAL_AUTH_TOKEN", "");
    vi.stubEnv("EVE_EVAL_OIDC_TOKEN", "");
    vi.mocked(readFile).mockRejectedValue(new Error("ENOENT"));
  });

  afterEach(() => {
    vi.mocked(readFile).mockReset();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("uses a bare client for local targets", async () => {
    const options = await resolveEvalClientOptions({ kind: "local", url: "http://127.0.0.1:3000" });
    expect(options).toEqual({ baseUrl: "http://127.0.0.1:3000" });
  });

  it("keeps the initial remote options anonymous without configured credentials", async () => {
    const options = await resolveEvalClientOptions({
      kind: "remote",
      url: "https://example.vercel.app",
    });
    expect(options.baseUrl).toBe("https://example.vercel.app");
    expect(options.headers).toBeUndefined();
    expect(options.auth).toBeUndefined();
  });

  it("prefers the EVE_EVAL_AUTH_TOKEN static bearer override", async () => {
    vi.stubEnv("EVE_EVAL_AUTH_TOKEN", "static-token");
    const options = await resolveEvalClientOptions({
      kind: "remote",
      url: "https://example.vercel.app",
    });
    expect(options.auth).toEqual({ bearer: "static-token" });
    expect(options.redirect).toBe("manual");
    expect(options.headers).toBeUndefined();
  });

  it("sends EVE_EVAL_OIDC_TOKEN as a Vercel Trusted Sources token", async () => {
    vi.stubEnv("EVE_EVAL_OIDC_TOKEN", " ci-oidc-token ");
    const options = await resolveEvalClientOptions({
      kind: "remote",
      url: "https://example.vercel.app",
    });
    expect(options.auth).toEqual({ vercelOidc: { token: "ci-oidc-token" } });
    expect(options.redirect).toBe("manual");
  });

  it("rejects EVE_EVAL_AUTH_TOKEN and EVE_EVAL_OIDC_TOKEN together", async () => {
    vi.stubEnv("EVE_EVAL_AUTH_TOKEN", "static-token");
    vi.stubEnv("EVE_EVAL_OIDC_TOKEN", "ci-oidc-token");
    await expect(
      resolveEvalClientOptions({ kind: "remote", url: "https://example.vercel.app" }),
    ).rejects.toThrow("Set either EVE_EVAL_AUTH_TOKEN or EVE_EVAL_OIDC_TOKEN, not both");
  });

  it("resolves a targetAuth token before every local request, ignoring env overrides", async () => {
    vi.stubEnv("EVE_EVAL_AUTH_TOKEN", "override-token");
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        Response.json({ ok: true, status: "ready", workflowId: "wf" }),
      );
    let calls = 0;
    const client = await createEvalClient(
      { kind: "local", url: "http://127.0.0.1:3000" },
      { targetAuth: { bearer: async () => `token-${++calls}` } },
    );

    await client.health();
    await client.health();

    const [first, second] = fetchMock.mock.calls.map(([, init]) => init);
    expect(new Headers(first?.headers).get("authorization")).toBe("Bearer token-1");
    expect(new Headers(second?.headers).get("authorization")).toBe("Bearer token-2");
    expect(first?.redirect).toBe("manual");
  });

  it("does not include a malformed token in the request error", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const client = await createEvalClient(
      { kind: "local", url: "http://127.0.0.1:3000" },
      { targetAuth: { bearer: () => "secret-token\r\ninvalid" } },
    );

    await expect(client.health()).rejects.toEqual(
      new Error("Eval config `targetAuth` provided an invalid token for the selected auth scheme."),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports a resolver failure without exposing the provider error", async () => {
    await expect(
      createEvalClient(
        { kind: "remote", url: "https://eval.example.test" },
        {
          targetAuth: () => {
            throw new Error("provider error containing a secret");
          },
        },
      ),
    ).rejects.toEqual(
      new Error("Eval config `targetAuth` resolver failed. Check the credential provider."),
    );
  });

  it("bounds how long it waits for a workspace auth resolver or token function", async () => {
    vi.useFakeTimers();
    const stall = () => new Promise<never>(() => {});
    const target = { kind: "local", url: "http://127.0.0.1:3000" } as const;
    const client = await createEvalClient(target, { targetAuth: { bearer: stall } });
    const resolverResult = expect(createEvalClient(target, { targetAuth: stall })).rejects.toThrow(
      "`targetAuth` resolver timed out",
    );
    const tokenResult = expect(client.health()).rejects.toThrow(
      "`targetAuth` token function timed out",
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all([resolverResult, tokenResult]);
  });

  it("rejects static targetAuth for a remote target", async () => {
    await expect(
      createEvalClient(
        { kind: "remote", url: "https://eval.example.test" },
        { targetAuth: { bearer: "local-only-token" } },
      ),
    ).rejects.toThrow("`targetAuth` objects apply only to the local dev server");
  });

  it.each(["http://eval.example.test", "https://user:pass@eval.example.test"])(
    "rejects an unsafe remote URL before invoking targetAuth: %s",
    async (url) => {
      const targetAuth = vi.fn(() => ({ bearer: "fixture-token" }));
      await expect(createEvalClient({ kind: "remote", url }, { targetAuth })).rejects.toThrow(
        "`targetAuth` requires an HTTPS --url without embedded credentials",
      );
      expect(targetAuth).not.toHaveBeenCalled();
    },
  );

  it("rejects invalid credentials returned by the resolver before creating a client", async () => {
    await expect(
      createEvalClient(
        { kind: "remote", url: "https://eval.example.test" },
        { targetAuth: async () => ({ bearer: "token", vercelOidc: undefined }) },
      ),
    ).rejects.toThrow("The `targetAuth` resolver result must set exactly one of");
  });

  it("refreshes targetAuth per request to an approved HTTPS origin without following redirects", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ ok: true, status: "ready", workflowId: "wf" }))
      .mockResolvedValueOnce(Response.json({ ok: true, status: "ready", workflowId: "wf" }));
    const bearer = vi.fn().mockReturnValueOnce("first-token").mockReturnValueOnce("second-token");
    const targetAuth = vi.fn(async ({ kind, url }: { kind: string; url: URL }) => {
      if (kind !== "remote" || url.origin !== "https://eval.example.test:8443") return;
      url.hostname = "other.example.test";
      return { bearer };
    });
    const client = await createEvalClient(
      { kind: "remote", url: "https://eval.example.test:8443/prefix" },
      { targetAuth },
    );

    expect(bearer).not.toHaveBeenCalled();
    await client.health();
    await client.health();

    expect(targetAuth).toHaveBeenCalledTimes(1);
    expect(
      fetchMock.mock.calls.map(([url, init]) => [
        url,
        new Headers(init?.headers).get("authorization"),
        init?.redirect,
      ]),
    ).toEqual([
      ["https://eval.example.test:8443/prefix/eve/v1/health", "Bearer first-token", "manual"],
      ["https://eval.example.test:8443/prefix/eve/v1/health", "Bearer second-token", "manual"],
    ]);
  });

  it.each([
    ["EVE_EVAL_AUTH_TOKEN", { bearer: "override-token" }],
    ["EVE_EVAL_OIDC_TOKEN", { vercelOidc: { token: "override-token" } }],
  ])("warns when %s overrides the workspace targetAuth resolver", async (env, auth) => {
    vi.stubEnv(env, "override-token");
    const targetAuth = vi.fn(() => ({ bearer: "fixture-token" }));
    const onWarning = vi.fn();
    await expect(
      resolveEvalClientOptions(
        { kind: "remote", url: "https://eval.example.test" },
        { targetAuth, onWarning },
      ),
    ).resolves.toMatchObject({ auth, redirect: "manual" });
    expect(onWarning.mock.calls).toEqual([
      [`Warning: ${env} is set, so this --url run ignores targetAuth in evals.config.ts.`],
    ]);
    expect(targetAuth).not.toHaveBeenCalled();
  });

  it("ignores a blank EVE_EVAL_AUTH_TOKEN", async () => {
    vi.stubEnv("EVE_EVAL_AUTH_TOKEN", "   ");
    const options = await resolveEvalClientOptions({
      kind: "remote",
      url: "https://example.vercel.app",
    });
    expect(options.auth).toBeUndefined();
  });

  it("resolves verified ambient OIDC per request when targetAuth returns undefined", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ ok: true, status: "ready", workflowId: "wf" }))
      .mockResolvedValueOnce(Response.json({ ok: true, status: "ready", workflowId: "wf" }));
    const resolveDevelopmentOidcToken = vi
      .fn<
        (input: {
          readonly ownerId: string;
          readonly projectId: string;
        }) => Promise<DevelopmentOidcTokenResolution>
      >()
      .mockResolvedValueOnce({ kind: "resolved", token: " first-token " })
      .mockResolvedValueOnce({ kind: "resolved", token: "second-token" });
    const client = await createEvalClient(
      { kind: "remote", url: "https://example.vercel.app" },
      {
        targetAuth: ({ url }) =>
          url.origin === "https://eval.example.test" ? { bearer: "fixture-token" } : undefined,
        workspaceRoot: "/workspace",
        deps: {
          resolveVercelDeployment: async () => ({
            kind: "resolved",
            target: VERIFIED_TARGET,
          }),
          resolveDevelopmentOidcToken,
        },
      },
    );

    expect(resolveDevelopmentOidcToken).not.toHaveBeenCalled();
    await client.health();
    await client.health();

    const firstHeaders = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    const secondHeaders = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(firstHeaders.get("authorization")).toBe("Bearer first-token");
    expect(firstHeaders.get("x-vercel-trusted-oidc-idp-token")).toBe("first-token");
    expect(secondHeaders.get("authorization")).toBe("Bearer second-token");
    expect(secondHeaders.get("x-vercel-trusted-oidc-idp-token")).toBe("second-token");
    expect(resolveDevelopmentOidcToken).toHaveBeenCalledTimes(2);
    expect(resolveDevelopmentOidcToken).toHaveBeenNthCalledWith(1, {
      ownerId: "team_test",
      projectId: "prj_example",
    });
    expect(resolveDevelopmentOidcToken).toHaveBeenNthCalledWith(2, {
      ownerId: "team_test",
      projectId: "prj_example",
    });
    expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("manual");
    expect(fetchMock.mock.calls[1]?.[1]?.redirect).toBe("manual");
  });

  it("does not resolve or emit ambient OIDC for an unverified remote origin", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ ok: true, status: "ready", workflowId: "wf" }));
    const resolveDevelopmentOidcToken = vi.fn(async () => ({
      kind: "resolved" as const,
      token: "ambient-token",
    }));
    const client = await createEvalClient(
      { kind: "remote", url: "https://arbitrary.example.com" },
      {
        workspaceRoot: "/workspace",
        deps: {
          resolveVercelDeployment: async () => ({ kind: "not-found" }),
          resolveDevelopmentOidcToken,
        },
      },
    );

    await client.health();

    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(resolveDevelopmentOidcToken).not.toHaveBeenCalled();
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("x-vercel-trusted-oidc-idp-token")).toBeNull();
  });
});

describe("remote eval project verification", () => {
  const captureVercel = vi.fn<VercelDeploymentResolutionDeps["captureVercel"]>();
  const resolveDevelopmentOidcToken = vi.fn(async () => ({
    kind: "resolved" as const,
    token: "ambient-token",
  }));
  const deployment = {
    ownerId: "team_b",
    projectId: "prj_target",
    name: "target",
    target: "preview",
  };

  beforeEach(() => {
    vi.stubEnv("EVE_EVAL_AUTH_TOKEN", "");
    vi.stubEnv("EVE_EVAL_OIDC_TOKEN", "");
    vi.stubEnv("VERCEL_ORG_ID", "");
    vi.stubEnv("VERCEL_PROJECT_ID", "");
    vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "bypass-secret");
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({ orgId: "team_b", projectId: "prj_target" }),
    );
    captureVercel.mockResolvedValue({ ok: true, stdout: JSON.stringify(deployment) });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ ok: true, status: "ready", workflowId: "wf" }),
    );
  });

  afterEach(() => {
    captureVercel.mockReset();
    resolveDevelopmentOidcToken.mockClear();
    vi.mocked(readFile).mockReset();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function createRemoteClient() {
    return createEvalClient(
      { kind: "remote", url: "https://target.vercel.app" },
      {
        workspaceRoot: "/workspace",
        deps: {
          resolveVercelDeployment: (input) =>
            resolveVercelDeployment({ ...input, deps: { captureVercel } }),
          resolveDevelopmentOidcToken,
        },
      },
    );
  }

  it.each([
    { source: "the complete environment pair", orgId: " team_b ", projectId: " prj_target " },
    { source: "the project link", orgId: "", projectId: "" },
    {
      source: "the project link with an incomplete environment pair",
      orgId: "team_a",
      projectId: "",
    },
    {
      source: "the project link with a blank environment value",
      orgId: " ",
      projectId: "prj_other",
    },
  ])("authenticates across CLI teams using $source", async ({ orgId, projectId }) => {
    vi.stubEnv("VERCEL_ORG_ID", orgId);
    vi.stubEnv("VERCEL_PROJECT_ID", projectId);
    if (orgId.trim() && projectId.trim()) {
      vi.mocked(readFile).mockResolvedValue(
        JSON.stringify({ orgId: "team_a", projectId: "prj_other" }),
      );
    }
    captureVercel.mockImplementation(async (args) => {
      if (args[args.indexOf("--scope") + 1] !== "team_b") {
        return {
          ok: false,
          failure: {
            code: 1,
            stdout: "",
            stderr: "Error: Deployment not found (404)",
            message: "Deployment lookup failed.",
          },
        };
      }
      return { ok: true, stdout: JSON.stringify(deployment) };
    });

    const client = await createRemoteClient();
    await client.health();

    const request = vi.mocked(fetch).mock.calls[0]?.[1];
    const headers = new Headers(request?.headers);
    expect(headers.get("authorization")).toBe("Bearer ambient-token");
    expect(headers.get("x-vercel-trusted-oidc-idp-token")).toBe("ambient-token");
    expect(headers.get("x-vercel-protection-bypass")).toBe("bypass-secret");
    expect(request?.redirect).toBe("manual");
    expect(resolveDevelopmentOidcToken).toHaveBeenCalledWith({
      ownerId: "team_b",
      projectId: "prj_target",
    });
  });

  it("withholds ambient credentials when the deployment belongs to another linked project", async () => {
    vi.mocked(readFile).mockResolvedValue(
      JSON.stringify({ orgId: "team_b", projectId: "prj_other" }),
    );

    const client = await createRemoteClient();
    await client.health();

    const headers = new Headers(vi.mocked(fetch).mock.calls[0]?.[1]?.headers);
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("x-vercel-trusted-oidc-idp-token")).toBeNull();
    expect(headers.get("x-vercel-protection-bypass")).toBeNull();
    expect(resolveDevelopmentOidcToken).not.toHaveBeenCalled();
  });

  it("sends an explicit Trusted Sources token without resolving a Vercel project", async () => {
    vi.stubEnv("EVE_EVAL_OIDC_TOKEN", "ci-oidc-token");

    const client = await createRemoteClient();
    await client.health();

    const request = vi.mocked(fetch).mock.calls[0]?.[1];
    const headers = new Headers(request?.headers);
    expect(headers.get("authorization")).toBe("Bearer ci-oidc-token");
    expect(headers.get("x-vercel-trusted-oidc-idp-token")).toBe("ci-oidc-token");
    expect(request?.redirect).toBe("manual");
    expect(vi.mocked(readFile)).not.toHaveBeenCalled();
    expect(captureVercel).not.toHaveBeenCalled();
    expect(resolveDevelopmentOidcToken).not.toHaveBeenCalled();
  });

  it("uses an explicit bearer without resolving a Vercel project", async () => {
    vi.stubEnv("EVE_EVAL_AUTH_TOKEN", "static-token");

    const client = await createRemoteClient();
    await client.health();

    const headers = new Headers(vi.mocked(fetch).mock.calls[0]?.[1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer static-token");
    expect(headers.get("x-vercel-trusted-oidc-idp-token")).toBeNull();
    expect(vi.mocked(readFile)).not.toHaveBeenCalled();
    expect(captureVercel).not.toHaveBeenCalled();
    expect(resolveDevelopmentOidcToken).not.toHaveBeenCalled();
  });

  it("warns with remediation when Vercel deployment verification fails or is forbidden", async () => {
    const warnings: string[] = [];

    await createEvalClient(
      { kind: "remote", url: "https://preview.vercel.app" },
      {
        workspaceRoot: "/workspace",
        onWarning: (message) => warnings.push(message),
        deps: {
          resolveVercelDeployment: async () => ({
            kind: "failed",
            failure: {
              cause: "vercel",
              failure: {
                code: 1,
                stdout: "",
                stderr: "HTTP 429 Too Many Requests",
                message: "vercel api timed out.",
              },
            },
          }),
          resolveDevelopmentOidcToken,
        },
      },
    );

    await createEvalClient(
      { kind: "remote", url: "https://preview.vercel.app" },
      {
        workspaceRoot: "/workspace",
        onWarning: (message) => warnings.push(message),
        deps: {
          resolveVercelDeployment: async () => ({ kind: "forbidden" }),
          resolveDevelopmentOidcToken,
        },
      },
    );

    await createEvalClient(
      { kind: "remote", url: "https://custom.example.com" },
      {
        workspaceRoot: "/workspace",
        onWarning: (message) => warnings.push(message),
        deps: {
          resolveVercelDeployment: async () => ({ kind: "not-found" }),
          resolveDevelopmentOidcToken,
        },
      },
    );

    await createEvalClient(
      { kind: "remote", url: "https://self-hosted.example.com" },
      {
        workspaceRoot: "/workspace",
        onWarning: (message) => warnings.push(message),
        deps: {
          resolveVercelDeployment: async () => ({
            kind: "failed",
            failure: {
              cause: "vercel",
              failure: {
                errno: "ENOENT",
                stdout: "",
                stderr: "",
                message: "Vercel CLI not found.",
              },
            },
          }),
          resolveDevelopmentOidcToken,
        },
      },
    );

    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("vercel api timed out.");
    expect(warnings[0]).toContain("EVE_EVAL_OIDC_TOKEN");
    expect(warnings[1]).toContain("was forbidden");
    expect(warnings[1]).toContain("EVE_EVAL_OIDC_TOKEN");
  });
});
