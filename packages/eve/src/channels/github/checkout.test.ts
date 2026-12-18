import { describe, expect, it, vi } from "vitest";

import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import { checkoutGitHubRepository } from "#channels/github/checkout.js";

const credentials = {
  installationToken: "ghs_checkout",
};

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
    expect(sandbox.networkPolicyUpdates).toEqual([
      {
        allow: {
          "github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
          "codeload.github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
          "*": [],
        },
      },
    ]);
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

  it("supports command-delivered checkout on non-firewall sandboxes and enterprise webBaseUrl hosts", async () => {
    const headSha = "f".repeat(40);
    const installationToken = vi.fn().mockResolvedValue("ghs_ghes_secret");
    const runCalls: Array<{ command: string; env?: Readonly<Record<string, string>> }> = [];
    const sandbox = mockSandbox({
      run(options) {
        runCalls.push({ command: options.command, env: options.env });
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 128, stderr: "", stdout: "" };
        }
        if (options.command.includes("git rev-parse HEAD")) {
          return { exitCode: 0, stderr: "", stdout: `${headSha}\n` };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });
    const { setNetworkPolicy: _removed, ...nonFirewallSession } = sandbox.session;

    const checkout = await checkoutGitHubRepository(nonFirewallSession, {
      api: {
        apiBaseUrl: "https://github.acme.internal/api/v3",
        webBaseUrl: "https://github.acme.internal",
      },
      credentials: { installationToken },
      delivery: "command",
      headSha,
      owner: "acme",
      repo: "core",
    });

    expect(checkout).toEqual({
      baseRef: null,
      path: "/workspace",
      ref: headSha,
      sha: headSha,
    });
    expect(installationToken).toHaveBeenCalledWith({ owner: "acme", repo: "core" });
    expect(sandbox.networkPolicyUpdates).toEqual([]);
    expect(sandbox.commandLog).toContain(
      `cd '/workspace' && git remote add origin 'https://github.acme.internal/acme/core.git'`,
    );
    expect(sandbox.commandLog.some((cmd) => cmd.includes("ghs_ghes_secret"))).toBe(false);

    const fetchCall = runCalls.find((call) => call.command.includes("git fetch"));
    const expectedAuth = `Basic ${Buffer.from("x-access-token:ghs_ghes_secret").toString("base64")}`;
    expect(fetchCall?.env).toEqual({
      GIT_CONFIG_COUNT: "5",
      GIT_CONFIG_KEY_0: "http.https://github.acme.internal/.extraheader",
      GIT_CONFIG_VALUE_0: `Authorization: ${expectedAuth}`,
      GIT_CONFIG_KEY_1: "core.hooksPath",
      GIT_CONFIG_VALUE_1: "/dev/null",
      GIT_CONFIG_KEY_2: "core.fsmonitor",
      GIT_CONFIG_VALUE_2: "false",
      GIT_CONFIG_KEY_3: "protocol.allow",
      GIT_CONFIG_VALUE_3: "never",
      GIT_CONFIG_KEY_4: "protocol.https.allow",
      GIT_CONFIG_VALUE_4: "always",
      GIT_TERMINAL_PROMPT: "0",
    });
    const nonFetchWithEnv = runCalls.filter(
      (call) => !call.command.includes("git fetch") && call.env !== undefined,
    );
    expect(nonFetchWithEnv).toEqual([]);
  });

  it("redacts command-delivered checkout credentials from fetch failure errors", async () => {
    const headSha = "9".repeat(40);
    const token = "ghs_sensitive_checkout_token";
    const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
    const sandbox = mockSandbox({
      run(options) {
        if (options.command.includes("git rev-parse HEAD 2>/dev/null")) {
          return { exitCode: 128, stderr: "", stdout: "" };
        }
        if (options.command.includes("git fetch")) {
          return {
            exitCode: 128,
            stderr: `fatal: failed with ${token} and ${authorization}`,
            stdout: "",
          };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });

    const err = await checkoutGitHubRepository(sandbox.session, {
      credentials: { installationToken: token },
      delivery: "command",
      headSha,
      owner: "acme",
      repo: "core",
    }).catch((error: unknown) => error);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("[redacted]");
    expect((err as Error).message).not.toContain(token);
    expect((err as Error).message).not.toContain(authorization);
  });
});
