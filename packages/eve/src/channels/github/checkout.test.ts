import { generateKeyPairSync } from "node:crypto";

import { createDockerConnection } from "#sandbox/runtime/bindings/docker-connection.js";
import { gitHubGitBrokerNetworkPolicy } from "#shared/git.js";
import { UnsupportedSandboxNetworkPolicyError } from "#shared/sandbox-network-policy.js";
import { describe, expect, it, vi } from "vitest";

import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import {
  checkoutGitHubRepository,
  GitHubCredentialRevocationError,
} from "#channels/github/checkout.js";
import type { SandboxNetworkPolicy } from "#shared/sandbox-network-policy.js";
import type { NetworkPolicySandboxSession } from "#shared/sandbox-session.js";

const credentials = {
  installationToken: "ghs_checkout",
};

function rsaPrivateKey(): string {
  return generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString();
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}

function pullRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    base: {
      ref: "main",
      repo: { default_branch: "main", full_name: "vercel/eve" },
      sha: "b".repeat(40),
    },
    head: { ref: "feature", repo: { full_name: "octocat/eve" }, sha: null },
    number: 7,
    title: "Checkout",
    ...overrides,
  };
}

describe("GitHub checkout", () => {
  it("fetches and checks out a shallow commit, brokering the token at the firewall", async () => {
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    const sandbox = mockSandbox({
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 128, stderr: "", stdout: "" };
        }
        if (options.command.includes("git rev-parse HEAD")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    const setNetworkPolicySpy = vi.spyOn(sandbox.session, "setNetworkPolicy");

    const checkout = await checkoutGitHubRepository(sandbox.session, {
      baseRef: "main",
      baseSha,
      credentials,
      headSha,
      includeBase: true,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });

    expect(checkout).toEqual({
      baseRef: "main",
      path: "/workspace",
      ref: headSha,
      sha: headSha,
    });
    expect(sandbox.commandLog).toContain(
      `cd '/workspace' && GIT_TERMINAL_PROMPT=0 git fetch --depth 1 origin '${headSha}'`,
    );
    expect(sandbox.commandLog).toContain(`cd '/workspace' && git checkout --detach '${headSha}'`);
    expect(sandbox.commandLog).toContain(
      `cd '/workspace' && GIT_TERMINAL_PROMPT=0 git fetch --depth 1 origin '${baseSha}'`,
    );
    expect(sandbox.commandLog).toContain(
      `cd '/workspace' && git remote add origin 'https://github.com/vercel/eve.git'`,
    );
    expect(sandbox.commandLog.some((command) => command.includes("git remote set-url"))).toBe(
      false,
    );
    expect(sandbox.commandLog.some((command) => command.includes("ghs_checkout"))).toBe(false);
    const authorization = `Basic ${Buffer.from("x-access-token:ghs_checkout").toString("base64")}`;
    const expectedBrokerPolicy = {
      allow: {
        "github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
        "codeload.github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
        "*": [],
      },
    };
    expect(sandbox.networkPolicyUpdates).toEqual([expectedBrokerPolicy, "allow-all"]);
    expect(setNetworkPolicySpy).toHaveBeenNthCalledWith(1, expectedBrokerPolicy, {
      persist: false,
    });
    expect(setNetworkPolicySpy).toHaveBeenNthCalledWith(2, "allow-all", { persist: false });
  });

  it("skips fetch when the workspace is already at the target commit", async () => {
    const headSha = "a".repeat(40);
    const fetchMock = vi.fn();
    const sandbox = mockSandbox({
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    const checkout = await checkoutGitHubRepository(sandbox.session, {
      api: { fetch: fetchMock },
      baseRef: "main",
      credentials,
      headSha,
      includeBase: true,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });

    expect(checkout).toEqual({ baseRef: "main", path: "/workspace", ref: headSha, sha: headSha });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sandbox.commandLog.some((command) => command.includes("git fetch"))).toBe(false);
    expect(sandbox.networkPolicyUpdates).toEqual([]);

    const cleanCustomSandbox = mockSandbox({
      networkPolicy: { allow: { "github.com": [] } },
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });
    const cleanSpy = vi.spyOn(cleanCustomSandbox.session, "setNetworkPolicy");
    await checkoutGitHubRepository(cleanCustomSandbox.session, {
      api: { fetch: fetchMock },
      baseRef: "main",
      credentials,
      headSha,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });
    expect(cleanSpy).not.toHaveBeenCalled();
    expect(cleanCustomSandbox.networkPolicyUpdates).toEqual([]);
  });

  it("revokes stale GitHub broker credentials on early-return SHA hit and surfaces revocation failures", async () => {
    const headSha = "a".repeat(40);
    const fetchMock = vi.fn();
    const stalePolicy = gitHubGitBrokerNetworkPolicy("ghs_stale_early", "deny-all");
    const sandbox = mockSandbox({
      networkPolicy: stalePolicy,
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });
    const setNetworkPolicySpy = vi.spyOn(sandbox.session, "setNetworkPolicy");

    const checkout = await checkoutGitHubRepository(sandbox.session, {
      api: { fetch: fetchMock },
      baseRef: "main",
      credentials,
      headSha,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });

    expect(checkout).toEqual({ baseRef: "main", path: "/workspace", ref: headSha, sha: headSha });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sandbox.commandLog.some((command) => command.includes("git fetch"))).toBe(false);
    expect(setNetworkPolicySpy).toHaveBeenCalledTimes(1);
    expect(setNetworkPolicySpy).toHaveBeenCalledWith("deny-all", { persist: false });
    expect(sandbox.session.getNetworkPolicy?.()).toBe("deny-all");

    const failingSandbox = mockSandbox({
      networkPolicy: stalePolicy,
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });
    failingSandbox.session.setNetworkPolicy = async () => {
      throw new Error("early revoke boom");
    };

    await expect(
      checkoutGitHubRepository(failingSandbox.session, {
        api: { fetch: fetchMock },
        baseRef: "main",
        credentials,
        headSha,
        installationId: 55,
        owner: "vercel",
        repo: "eve",
      }),
    ).rejects.toBeInstanceOf(GitHubCredentialRevocationError);
  });

  it("falls back to refs/pull when PR metadata lacks a head SHA", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(pullRequest()));
    const sandbox = mockSandbox({
      run(options) {
        if (options.command.includes("git rev-parse HEAD")) {
          return { exitCode: 0, stderr: "", stdout: `${"c".repeat(40)}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    const checkout = await checkoutGitHubRepository(sandbox.session, {
      api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
      credentials,
      installationId: 55,
      owner: "vercel",
      pullRequestNumber: 7,
      repo: "eve",
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://github.test/repos/vercel/eve/pulls/7");
    expect(checkout.ref).toBe("refs/pull/7/head");
    expect(sandbox.commandLog).toContain(
      "cd '/workspace' && GIT_TERMINAL_PROMPT=0 git fetch --depth 1 origin 'refs/pull/7/head'",
    );
  });

  it("surfaces fetch failures with an installation-access hint", async () => {
    const headSha = "e".repeat(40);
    const sandbox = mockSandbox({
      run(options) {
        if (options.command.includes("git fetch")) {
          return {
            exitCode: 128,
            stderr: "fatal: could not read from remote repository",
            stdout: "",
          };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    await expect(
      checkoutGitHubRepository(sandbox.session, {
        credentials,
        headSha,
        installationId: 55,
        owner: "vercel",
        repo: "eve",
      }),
    ).rejects.toThrow("Verify the GitHub App installation has access to this repository");
    expect(sandbox.networkPolicyUpdates).toHaveLength(2);
    expect(sandbox.networkPolicyUpdates.at(-1)).toBe("allow-all");
  });

  it("mints a repo-scoped read-only installation token for checkout and clears the broker policy", async () => {
    const headSha = "f".repeat(40);
    const privateKey = rsaPrivateKey();
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        expires_at: "2099-06-01T01:00:00Z",
        token: "ghs_scoped_checkout",
      }),
    );
    const sandbox = mockSandbox({
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 128, stderr: "", stdout: "" };
        }
        if (options.command.includes("git rev-parse HEAD")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    const checkout = await checkoutGitHubRepository(sandbox.session, {
      api: { apiBaseUrl: "https://github.checkout.test", fetch: fetchMock },
      credentials: { appId: 7, privateKey },
      headSha,
      installationId: 77,
      owner: "vercel",
      repo: "eve",
    });

    expect(checkout.sha).toBe(headSha);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://github.checkout.test/app/installations/77/access_tokens",
    );
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("content-type")).toBe(
      "application/json",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      permissions: { contents: "read" },
      repositories: ["eve"],
    });
    const authorization = `Basic ${Buffer.from("x-access-token:ghs_scoped_checkout").toString("base64")}`;
    expect(sandbox.networkPolicyUpdates).toEqual([
      {
        allow: {
          "github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
          "codeload.github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
          "*": [],
        },
      },
      "allow-all",
    ]);
  });

  it("attempts revocation when installing the broker policy fails and surfaces revocation failures", async () => {
    const headSha = "1".repeat(40);
    const installFailSandbox = mockSandbox({
      run() {
        return { exitCode: 128, stderr: "", stdout: "" };
      },
    });
    let calls = 0;
    const originalSetPolicy = installFailSandbox.session.setNetworkPolicy;
    installFailSandbox.session.setNetworkPolicy = async (policy, options) => {
      calls += 1;
      await originalSetPolicy(policy, options);
      if (calls === 1) throw new Error("broker update failed");
    };

    await expect(
      checkoutGitHubRepository(installFailSandbox.session, {
        credentials,
        headSha,
        installationId: 55,
        owner: "vercel",
        repo: "eve",
      }),
    ).rejects.toThrow("broker update failed");
    expect(installFailSandbox.networkPolicyUpdates).toHaveLength(2);
    expect(installFailSandbox.networkPolicyUpdates.at(-1)).toBe("allow-all");

    const revokeFailSandbox = mockSandbox({
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 128, stderr: "", stdout: "" };
        }
        if (options.command.includes("git fetch")) {
          return { exitCode: 128, stderr: "fetch boom", stdout: "" };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });
    let revokeCalls = 0;
    revokeFailSandbox.session.setNetworkPolicy = async () => {
      revokeCalls += 1;
      if (revokeCalls === 2) throw new Error("revoke boom");
    };

    let caught: unknown;
    try {
      await checkoutGitHubRepository(revokeFailSandbox.session, {
        credentials,
        headSha,
        installationId: 55,
        owner: "vercel",
        repo: "eve",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(GitHubCredentialRevocationError);
    expect((caught as Error).message).toMatch(/Could not revoke the brokered GitHub credential/u);
    expect((caught as Error).cause).toBeInstanceOf(AggregateError);
    expect(((caught as Error).cause as AggregateError).errors).toHaveLength(2);
  });

  it.each([
    {
      expectedBrokerPolicy: (authorization: string): SandboxNetworkPolicy => ({
        allow: {
          "codeload.github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
          "github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
        },
      }),
      expectedRestorePolicy: "deny-all" as SandboxNetworkPolicy,
      initialPolicy: "deny-all" as SandboxNetworkPolicy,
      label: "deny-all",
    },
    {
      expectedBrokerPolicy: (authorization: string): SandboxNetworkPolicy => ({
        allow: {
          "codeload.github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
          "github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
          "registry.npmjs.org": [],
        },
      }),
      expectedRestorePolicy: { allow: ["registry.npmjs.org"] } as SandboxNetworkPolicy,
      initialPolicy: { allow: ["registry.npmjs.org"] } as SandboxNetworkPolicy,
      label: "custom allow-list",
    },
    {
      expectedBrokerPolicy: (authorization: string): SandboxNetworkPolicy => ({
        allow: {
          "api.internal": [{ transform: [{ headers: { "x-internal": "1" } }] }],
          "codeload.github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
          "github.com": [
            { transform: [{ headers: { Authorization: authorization } }] },
            { transform: [{ headers: { "x-existing": "keep" } }] },
          ],
        },
        subnets: { deny: ["169.254.0.0/16"] },
      }),
      expectedRestorePolicy: {
        allow: {
          "api.internal": [{ transform: [{ headers: { "x-internal": "1" } }] }],
          "github.com": [{ transform: [{ headers: { "x-existing": "keep" } }] }],
        },
        subnets: { deny: ["169.254.0.0/16"] },
      } as SandboxNetworkPolicy,
      initialPolicy: {
        allow: {
          "api.internal": [{ transform: [{ headers: { "x-internal": "1" } }] }],
          "github.com": [{ transform: [{ headers: { "x-existing": "keep" } }] }],
        },
        subnets: { deny: ["169.254.0.0/16"] },
      } as SandboxNetworkPolicy,
      label: "custom record allow-list and subnets",
    },
    {
      expectedBrokerPolicy: (authorization: string): SandboxNetworkPolicy => ({
        allow: {
          "*": [],
          "codeload.github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
          "github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
        },
      }),
      expectedRestorePolicy: "allow-all" as SandboxNetworkPolicy,
      initialPolicy: "allow-all" as SandboxNetworkPolicy,
      label: "allow-all",
    },
  ])(
    "preserves and restores $label sandbox network policy without widening it",
    async ({ expectedBrokerPolicy, expectedRestorePolicy, initialPolicy }) => {
      const headSha = "2".repeat(40);
      const sandbox = mockSandbox({
        networkPolicy: initialPolicy,
        run(options) {
          if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
            return { exitCode: 128, stderr: "", stdout: "" };
          }
          if (options.command.includes("git rev-parse HEAD")) {
            return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
          }
          return { exitCode: 0, stderr: "", stdout: "" };
        },
      });
      const authorization = `Basic ${Buffer.from("x-access-token:ghs_checkout").toString("base64")}`;

      await checkoutGitHubRepository(sandbox.session, {
        credentials,
        headSha,
        installationId: 55,
        owner: "vercel",
        repo: "eve",
      });

      expect(sandbox.networkPolicyUpdates).toEqual([
        expectedBrokerPolicy(authorization),
        expectedRestorePolicy,
      ]);
      expect(sandbox.session.getNetworkPolicy?.()).toEqual(expectedRestorePolicy);
    },
  );

  it("fails closed to deny-all when a sandbox does not expose its previous network policy", async () => {
    const headSha = "3".repeat(40);
    const sandbox = mockSandbox({
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 128, stderr: "", stdout: "" };
        }
        if (options.command.includes("git rev-parse HEAD")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });
    const opaqueSandbox: NetworkPolicySandboxSession = {
      readBinaryFile: sandbox.session.readBinaryFile,
      readFile: sandbox.session.readFile,
      readTextFile: sandbox.session.readTextFile,
      removePath: sandbox.session.removePath,
      resolvePath: sandbox.session.resolvePath,
      run: sandbox.session.run,
      setNetworkPolicy: sandbox.session.setNetworkPolicy,
      spawn: sandbox.session.spawn,
      writeBinaryFile: sandbox.session.writeBinaryFile,
      writeFile: sandbox.session.writeFile,
      writeFiles: sandbox.session.writeFiles,
      writeTextFile: sandbox.session.writeTextFile,
    };
    const authorization = `Basic ${Buffer.from("x-access-token:ghs_checkout").toString("base64")}`;

    await checkoutGitHubRepository(opaqueSandbox, {
      credentials,
      headSha,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });

    expect(sandbox.networkPolicyUpdates).toEqual([
      {
        allow: {
          "codeload.github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
          "github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
        },
      },
      "deny-all",
    ]);
  });

  it("does not touch sandbox network policy when installation token minting fails", async () => {
    const headSha = "4".repeat(40);
    const privateKey = rsaPrivateKey();
    const fetchMock = vi.fn().mockResolvedValue(new Response("unauthorized", { status: 401 }));
    const sandbox = mockSandbox({
      networkPolicy: "deny-all",
      run() {
        return { exitCode: 128, stderr: "", stdout: "" };
      },
    });
    const setNetworkPolicySpy = vi.spyOn(sandbox.session, "setNetworkPolicy");

    await expect(
      checkoutGitHubRepository(sandbox.session, {
        api: { apiBaseUrl: "https://github.token-fail.test", fetch: fetchMock },
        credentials: { appId: 9, privateKey },
        headSha,
        installationId: 99,
        owner: "vercel",
        repo: "eve",
      }),
    ).rejects.toThrow(/create installation token failed with HTTP 401/u);
    expect(setNetworkPolicySpy).not.toHaveBeenCalled();
    expect(sandbox.networkPolicyUpdates).toEqual([]);
    expect(sandbox.session.getNetworkPolicy?.()).toBe("deny-all");
  });

  it("checks out a private repository with installationToken when installationId is absent", async () => {
    const headSha = "d".repeat(40);
    const fetchMock = vi.fn((_url: Request | URL | string, init?: RequestInit) => {
      if (new Headers(init?.headers).get("authorization") !== "Bearer ghs_checkout") {
        return Promise.resolve(
          new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }),
        );
      }
      return Promise.resolve(jsonResponse({ default_branch: "main", id: 987 }));
    });
    const sandbox = mockSandbox({
      run(options) {
        if (options.command.includes("git rev-parse HEAD")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    const checkout = await checkoutGitHubRepository(sandbox.session, {
      api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
      credentials,
      installationId: null,
      owner: "acme",
      repo: "private-web",
    });

    expect(checkout).toEqual({
      baseRef: null,
      path: "/workspace",
      ref: "main",
      sha: headSha,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://github.test/repos/acme/private-web");
    expect(sandbox.commandLog).toContain(
      "cd '/workspace' && GIT_TERMINAL_PROMPT=0 git fetch --depth 1 origin 'main'",
    );

    await expect(
      checkoutGitHubRepository(sandbox.session, {
        api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
        installationId: null,
        owner: "acme",
        repo: "private-web",
      }),
    ).rejects.toThrow(
      "GitHub checkout requires a GitHub App installation id or installation token.",
    );
  });

  it("does not disconnect a resumed Docker sandbox when object network policies are unsupported", async () => {
    const cliCalls: (readonly string[])[] = [];
    const connection = createDockerConnection({
      cli: {
        run: async (args) => {
          cliCalls.push(args);
          return { exitCode: 128, stderr: "", stdout: "", stdoutBytes: Buffer.alloc(0) };
        },
        stream: () => {
          throw new Error("stream not expected");
        },
      },
      containerIdentity: "container-resumed-1",
    });
    const baseSandbox = mockSandbox({
      run() {
        return { exitCode: 128, stderr: "", stdout: "" };
      },
    });
    const sandbox = {
      ...baseSandbox.session,
      getNetworkPolicy: connection.extensions?.getNetworkPolicy,
      setNetworkPolicy: async (
        policy: Parameters<typeof baseSandbox.session.setNetworkPolicy>[0],
      ) => {
        await connection.extensions!.setNetworkPolicy(policy as never);
      },
    };

    await expect(
      checkoutGitHubRepository(sandbox, {
        api: {
          apiBaseUrl: "https://github.test",
          fetch: vi.fn<typeof fetch>(),
        },
        credentials: { installationToken: "ghs_test" },
        headSha: "a".repeat(40),
        installationId: 77,
        owner: "acme",
        repo: "private-web",
      }),
    ).rejects.toBeInstanceOf(UnsupportedSandboxNetworkPolicyError);

    expect(cliCalls).toEqual([]);
  });

  it.each([
    {
      expectedRestorePolicy: "deny-all" as SandboxNetworkPolicy,
      priorBasePolicy: "deny-all" as SandboxNetworkPolicy,
      label: "deny-all",
    },
    {
      expectedRestorePolicy: "allow-all" as SandboxNetworkPolicy,
      priorBasePolicy: "allow-all" as SandboxNetworkPolicy,
      label: "allow-all",
    },
    {
      expectedRestorePolicy: {
        allow: { "registry.npmjs.org": [] },
      } as SandboxNetworkPolicy,
      priorBasePolicy: { allow: ["registry.npmjs.org"] } as SandboxNetworkPolicy,
      label: "custom allow-list",
    },
    {
      expectedRestorePolicy: {
        allow: {
          "api.internal": [{ transform: [{ headers: { Authorization: "Bearer internal" } }] }],
          "github.com": [{ transform: [{ headers: { "x-existing": "keep" } }] }],
        },
        subnets: { deny: ["169.254.0.0/16"] },
      } as SandboxNetworkPolicy,
      priorBasePolicy: {
        allow: {
          "api.internal": [{ transform: [{ headers: { Authorization: "Bearer internal" } }] }],
          "github.com": [{ transform: [{ headers: { "x-existing": "keep" } }] }],
        },
        subnets: { deny: ["169.254.0.0/16"] },
      } as SandboxNetworkPolicy,
      label: "custom record allow-list with unrelated Authorization header and subnets",
    },
  ])(
    "strips stale GitHub broker credentials left by a crashed prior checkout ($label)",
    async ({ expectedRestorePolicy, priorBasePolicy }) => {
      const headSha = "5".repeat(40);
      const stalePolicy = gitHubGitBrokerNetworkPolicy("ghs_stale_token", priorBasePolicy);
      const staleAuthorization = `Basic ${Buffer.from("x-access-token:ghs_stale_token").toString("base64")}`;
      const freshAuthorization = `Basic ${Buffer.from("x-access-token:ghs_checkout").toString("base64")}`;
      const sandbox = mockSandbox({
        networkPolicy: stalePolicy,
        run(options) {
          if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
            return { exitCode: 128, stderr: "", stdout: "" };
          }
          if (options.command.includes("git rev-parse HEAD")) {
            return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
          }
          return { exitCode: 0, stderr: "", stdout: "" };
        },
      });

      await checkoutGitHubRepository(sandbox.session, {
        credentials,
        headSha,
        installationId: 55,
        owner: "vercel",
        repo: "eve",
      });

      expect(sandbox.networkPolicyUpdates).toHaveLength(2);
      const [appliedBrokerPolicy, restoredPolicy] = sandbox.networkPolicyUpdates;
      expect(JSON.stringify(appliedBrokerPolicy)).toContain(freshAuthorization);
      expect(JSON.stringify(appliedBrokerPolicy)).not.toContain(staleAuthorization);
      expect(restoredPolicy).toEqual(expectedRestorePolicy);
      expect(JSON.stringify(restoredPolicy)).not.toContain(staleAuthorization);
      expect(JSON.stringify(restoredPolicy)).not.toContain(freshAuthorization);
      expect(sandbox.session.getNetworkPolicy?.()).toEqual(expectedRestorePolicy);
    },
  );

  it("handles case-variant broker domains/headers, preserves clean github.com allow rules, and keeps subnets when wildcard allow remains", async () => {
    const headSha = "6".repeat(40);
    const staleCaseVariantPolicy: SandboxNetworkPolicy = {
      allow: {
        "*": [],
        "CODELOAD.GITHUB.COM": [
          { transform: [{ headers: { authorization: "Basic stale_codeload" } }] },
        ],
        "GITHUB.COM": [{ transform: [{ headers: { authorization: "Basic stale_github" } }] }],
      },
      subnets: { deny: ["169.254.0.0/16"] },
    };
    const caseSandbox = mockSandbox({
      networkPolicy: staleCaseVariantPolicy,
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 128, stderr: "", stdout: "" };
        }
        if (options.command.includes("git rev-parse HEAD")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    await checkoutGitHubRepository(caseSandbox.session, {
      credentials,
      headSha,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });

    const expectedSubnetsPolicy: SandboxNetworkPolicy = {
      allow: { "*": [] },
      subnets: { deny: ["169.254.0.0/16"] },
    };
    expect(caseSandbox.networkPolicyUpdates.at(-1)).toEqual(expectedSubnetsPolicy);
    expect(JSON.stringify(caseSandbox.networkPolicyUpdates[0])).not.toContain("stale_github");
    expect(JSON.stringify(caseSandbox.networkPolicyUpdates[0])).not.toContain("stale_codeload");

    const cleanGitHubAllowPolicy: SandboxNetworkPolicy = {
      allow: { "github.com": [] },
    };
    const cleanSandbox = mockSandbox({
      networkPolicy: cleanGitHubAllowPolicy,
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 128, stderr: "", stdout: "" };
        }
        if (options.command.includes("git rev-parse HEAD")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    await checkoutGitHubRepository(cleanSandbox.session, {
      credentials,
      headSha,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });

    expect(cleanSandbox.networkPolicyUpdates.at(-1)).toEqual(cleanGitHubAllowPolicy);
  });

  it("preserves independently configured GitHub firewall authorization across checkout and cached-SHA restore", async () => {
    const headSha = "7".repeat(40);
    const singleRuleAuthPolicy: SandboxNetworkPolicy = {
      allow: {
        "github.com": [
          { transform: [{ headers: { Authorization: "Basic independent_single_rule" } }] },
        ],
      },
    };
    const singleRuleSandbox = mockSandbox({
      networkPolicy: singleRuleAuthPolicy,
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 128, stderr: "", stdout: "" };
        }
        if (options.command.includes("git rev-parse HEAD")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    await checkoutGitHubRepository(singleRuleSandbox.session, {
      credentials,
      headSha,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });

    expect(singleRuleSandbox.networkPolicyUpdates.at(-1)).toEqual(singleRuleAuthPolicy);
    expect(singleRuleSandbox.session.getNetworkPolicy?.()).toEqual(singleRuleAuthPolicy);

    const eveCodePolicy: SandboxNetworkPolicy = {
      allow: {
        "*": [],
        "api.github.com": [
          { transform: [{ headers: { authorization: "Basic independent_code_auth" } }] },
        ],
        "github.com": [
          { transform: [{ headers: { authorization: "Basic independent_code_auth" } }] },
        ],
      },
    };
    const cachedShaSandbox = mockSandbox({
      networkPolicy: eveCodePolicy,
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    await checkoutGitHubRepository(cachedShaSandbox.session, {
      credentials,
      headSha,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });

    expect(cachedShaSandbox.networkPolicyUpdates).toEqual([]);
    expect(cachedShaSandbox.session.getNetworkPolicy?.()).toEqual(eveCodePolicy);

    const staleOverIndependentPolicy = gitHubGitBrokerNetworkPolicy(
      "ghs_stale_over_independent",
      eveCodePolicy,
    );
    const staleOverIndependentSandbox = mockSandbox({
      networkPolicy: staleOverIndependentPolicy,
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 128, stderr: "", stdout: "" };
        }
        if (options.command.includes("git rev-parse HEAD")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    await checkoutGitHubRepository(staleOverIndependentSandbox.session, {
      credentials,
      headSha,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });

    expect(staleOverIndependentSandbox.networkPolicyUpdates.at(-1)).toEqual(eveCodePolicy);
    expect(staleOverIndependentSandbox.session.getNetworkPolicy?.()).toEqual(eveCodePolicy);

    const sameToken = "ghs_shared_credential";
    const sameTokenAuth = `Basic ${Buffer.from(`x-access-token:${sameToken}`).toString("base64")}`;
    const sameTokenIndependentPolicy: SandboxNetworkPolicy = {
      allow: {
        "*": [],
        "api.github.com": [{ transform: [{ headers: { authorization: sameTokenAuth } }] }],
        "github.com": [{ transform: [{ headers: { authorization: sameTokenAuth } }] }],
      },
    };
    const sameTokenStalePolicy = gitHubGitBrokerNetworkPolicy(
      sameToken,
      sameTokenIndependentPolicy,
    );
    const sameTokenCachedSandbox = mockSandbox({
      networkPolicy: sameTokenStalePolicy,
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    await checkoutGitHubRepository(sameTokenCachedSandbox.session, {
      credentials,
      headSha,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });

    expect(sameTokenCachedSandbox.networkPolicyUpdates).toEqual([sameTokenIndependentPolicy]);
    expect(sameTokenCachedSandbox.session.getNetworkPolicy?.()).toEqual(sameTokenIndependentPolicy);

    const methodScopedCodeloadPolicy: SandboxNetworkPolicy = {
      allow: {
        "codeload.github.com": [
          {
            match: { method: ["GET"] },
            transform: [{ headers: { Authorization: "Basic custom_codeload_get" } }],
          },
        ],
        "github.com": [{ transform: [{ headers: { Authorization: "Basic custom_github_auth" } }] }],
      },
    };
    const methodScopedSandbox = mockSandbox({
      networkPolicy: methodScopedCodeloadPolicy,
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 128, stderr: "", stdout: "" };
        }
        if (options.command.includes("git rev-parse HEAD")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    await checkoutGitHubRepository(methodScopedSandbox.session, {
      credentials,
      headSha,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });

    expect(methodScopedSandbox.networkPolicyUpdates.at(-1)).toEqual(methodScopedCodeloadPolicy);
    expect(methodScopedSandbox.session.getNetworkPolicy?.()).toEqual(methodScopedCodeloadPolicy);

    const bearerCodeloadPolicy: SandboxNetworkPolicy = {
      allow: {
        "*": [],
        "api.github.com": [{ transform: [{ headers: { authorization: sameTokenAuth } }] }],
        "codeload.github.com": [
          { transform: [{ headers: { Authorization: "Bearer custom_codeload_token" } }] },
        ],
        "github.com": [{ transform: [{ headers: { authorization: sameTokenAuth } }] }],
      },
    };
    const bearerRepeatedSandbox = mockSandbox({
      networkPolicy: bearerCodeloadPolicy,
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    await checkoutGitHubRepository(bearerRepeatedSandbox.session, {
      credentials,
      headSha,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });
    await checkoutGitHubRepository(bearerRepeatedSandbox.session, {
      credentials,
      headSha,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });

    expect(bearerRepeatedSandbox.networkPolicyUpdates).toEqual([]);
    expect(bearerRepeatedSandbox.session.getNetworkPolicy?.()).toEqual(bearerCodeloadPolicy);

    const staleOverBearerPolicy = gitHubGitBrokerNetworkPolicy(
      "ghs_stale_checkout_token",
      bearerCodeloadPolicy,
    );
    const staleOverBearerSandbox = mockSandbox({
      networkPolicy: staleOverBearerPolicy,
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    await checkoutGitHubRepository(staleOverBearerSandbox.session, {
      credentials,
      headSha,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });
    await checkoutGitHubRepository(staleOverBearerSandbox.session, {
      credentials,
      headSha,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });

    expect(staleOverBearerSandbox.networkPolicyUpdates).toEqual([bearerCodeloadPolicy]);
    expect(staleOverBearerSandbox.session.getNetworkPolicy?.()).toEqual(bearerCodeloadPolicy);
  });
});
