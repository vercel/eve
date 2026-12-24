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
        },
      },
      "allow-all",
    ]);
  });

  it("restores a configured deny-all networkPolicy after checkout succeeds and after fetch fails", async () => {
    const headSha = "f".repeat(40);
    const persistFlags: (boolean | undefined)[] = [];
    const okSandbox = mockSandbox({
      initialNetworkPolicy: "deny-all",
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
    const origSet = okSandbox.session.setNetworkPolicy;
    const trackedSession = {
      ...okSandbox.session,
      async setNetworkPolicy(
        policy: Parameters<typeof origSet>[0],
        opts?: { readonly persist?: boolean },
      ) {
        persistFlags.push(opts?.persist);
        await origSet(policy, opts);
      },
    };

    await checkoutGitHubRepository(trackedSession, {
      credentials,
      headSha,
      installationId: 55,
      owner: "vercel",
      repo: "eve",
    });

    expect(okSandbox.networkPolicyUpdates).toHaveLength(2);
    expect(okSandbox.networkPolicyUpdates[0]).not.toHaveProperty("allow.*");
    expect(okSandbox.networkPolicyUpdates[1]).toBe("deny-all");
    expect(persistFlags).toEqual([false, false]);
    await expect(trackedSession.getNetworkPolicy?.()).resolves.toBe("deny-all");

    const failingSandbox = mockSandbox({
      initialNetworkPolicy: "deny-all",
      run(options) {
        if (options.command.includes("git fetch")) {
          return { exitCode: 128, stderr: "fetch failed", stdout: "" };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });
    await expect(
      checkoutGitHubRepository(failingSandbox.session, {
        credentials,
        headSha,
        installationId: 55,
        owner: "vercel",
        repo: "eve",
      }),
    ).rejects.toThrow(/fetch failed/);
    expect(failingSandbox.networkPolicyUpdates).toHaveLength(2);
    expect(failingSandbox.networkPolicyUpdates[1]).toBe("deny-all");
    await expect(failingSandbox.session.getNetworkPolicy?.()).resolves.toBe("deny-all");
  });

  it("refuses to widen network policy when getNetworkPolicy() is unavailable", async () => {
    const headSha = "1".repeat(40);
    const sandbox = mockSandbox();
    const { getNetworkPolicy: _omit, ...withoutGetter } = sandbox.session;

    await expect(
      checkoutGitHubRepository(withoutGetter, {
        credentials,
        headSha,
        installationId: 55,
        owner: "vercel",
        repo: "eve",
      }),
    ).rejects.toThrow(/getNetworkPolicy\(\)/);
    expect(sandbox.networkPolicyUpdates).toEqual([]);
  });

  it("refuses to overwrite a network policy whose credential-broker headers are redacted", async () => {
    const headSha = "2".repeat(40);
    const sandbox = mockSandbox({
      initialNetworkPolicy: {
        allow: {
          "api.example.com": [{ transform: [{ headers: { authorization: "<redacted>" } }] }],
        },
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
    ).rejects.toThrow(/redacted/);
    expect(sandbox.networkPolicyUpdates).toEqual([]);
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
});
