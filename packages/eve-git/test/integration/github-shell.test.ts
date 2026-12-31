import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import type { ConnectTokenParams } from "@vercel/connect";
import type { SandboxNetworkPolicy, SandboxSession } from "eve/sandbox";
import type { ToolContext } from "eve/tools";

type NetworkPolicySandboxSession = SandboxSession & {
  setNetworkPolicy(policy: SandboxNetworkPolicy): Promise<void>;
};

import {
  executeGitHubShell,
  githubShellApproval,
  isGitHubCommandInputError,
  parseCommand,
  type GitHubAppAuthorizeRequest,
  type GitHubConfig,
  type GitHubLeaseRule,
  type GitHubShellInput,
} from "../../extension/lib/github-shell.ts";
import {
  acquireSandboxLeaseLock,
  LEASE_LOCK_PATH,
  releaseSandboxLeaseLock,
} from "../../extension/lib/sandbox-lease-lock.ts";
import { validateRepositoryRoot } from "../../extension/lib/repository-root.ts";

type NetworkPolicy = Parameters<NetworkPolicySandboxSession["setNetworkPolicy"]>[0];

const CONFIG = {
  connector: "github/citron-compass",
  principalType: "app" as const,
  authorize: () => true,
  async broker(
    sandbox: SandboxSession,
    rules: Readonly<Record<string, readonly GitHubLeaseRule[]>> | null,
  ) {
    const allow = Object.fromEntries(
      Object.entries(rules ?? {}).map(([host, entries]) => [host, [...entries]]),
    );
    await (sandbox as NetworkPolicySandboxSession).setNetworkPolicy(
      rules ? { allow: { "*": [], ...allow } } : "allow-all",
    );
  },
};

const READ: GitHubShellInput = {
  command: "gh pr view 2583 --repo vercel/internal-agents",
  description: "Read PR 2583",
  repository: "vercel/internal-agents",
};

const WRITE: GitHubShellInput = {
  command: "git push origin HEAD:refs/heads/rui/my-branch",
  description: "Update the existing PR branch",
  repository: "vercel/internal-agents",
  workingDirectory: "/workspace/internal-agents",
};

const CLONE: GitHubShellInput = {
  command: "gh repo clone vercel/internal-agents /workspace/internal-agents",
  description: "Clone the repository into the sandbox",
  repository: "vercel/internal-agents",
};

test("parses simple argv quoting without enabling a shell language", () => {
  assert.deepEqual(parseCommand(`gh pr comment 1 --body "it's ready"`), [
    "gh",
    "pr",
    "comment",
    "1",
    "--body",
    "it's ready",
  ]);
  for (const command of [
    "gh pr view 1 | cat",
    "gh pr view $(printenv)",
    "gh pr view 1 > out",
    "gh pr view 1; env",
  ]) {
    assert.throws(() => parseCommand(command), /GitHub commands|argv syntax/u, command);
  }
});

test("runs every valid authenticated GitHub command without approval", () => {
  assert.equal(githubShellApproval(CLONE), "not-applicable");
  assert.equal(githubShellApproval(READ), "not-applicable");
  assert.equal(githubShellApproval(WRITE), "not-applicable");
});

test("runs clone without approval while retaining repository-scoped write-capable tokens", async () => {
  const tokenCalls: Array<{ connector: string; params: ConnectTokenParams }> = [];
  const runs: Parameters<SandboxSession["run"]>[0][] = [];

  await executeGitHubShell(CLONE, CONFIG, {
    sessionId: "session-1",
    async getConnectToken(connector, params) {
      tokenCalls.push({ connector, params });
      return "secret-token";
    },
    async getSandbox() {
      return fakeSandbox(runs, { exitCode: 0, stdout: "", stderr: "" });
    },
  });

  assert.equal(githubShellApproval(CLONE), "not-applicable");
  assert.deepEqual(tokenCalls, [
    {
      connector: "github/citron-compass",
      params: {
        authorizationDetails: [
          {
            type: "github_app_installation",
            org: "vercel",
            repositories: ["internal-agents"],
          },
        ],
        subject: { type: "app" },
      },
    },
  ]);
  assert.equal(runs.length, 1);
});

test("asks authorize with the argv, caller, owner, repository, and token before running", async () => {
  const auth = {
    attributes: {},
    authenticator: "github-webhook",
    principalId: "github:octocat",
    principalType: "user",
    subject: "octocat",
  };
  const requests: unknown[] = [];
  const runs: Parameters<SandboxSession["run"]>[0][] = [];
  const dependencies = {
    auth,
    sessionId: "session-authorize",
    async getConnectToken() {
      return "secret-token";
    },
    async getSandbox() {
      return fakeSandbox(runs, { exitCode: 0, stdout: "", stderr: "" });
    },
  };

  await assert.rejects(
    executeGitHubShell(
      READ,
      {
        ...CONFIG,
        authorize: (request: GitHubAppAuthorizeRequest) => {
          requests.push(request);
          return false;
        },
      },
      dependencies,
    ),
    /not authorized to run this command on vercel\/internal-agents/u,
  );
  assert.deepEqual(requests, [
    {
      argv: ["gh", "pr", "view", "2583", "--repo", "vercel/internal-agents"],
      auth,
      owner: "vercel",
      repository: "vercel/internal-agents",
      token: "secret-token",
    },
  ]);
  assert.equal(runs.length, 0);

  await executeGitHubShell(READ, { ...CONFIG, authorize: async () => true }, dependencies);
  assert.equal(runs.length, 1);
});

test("resolves one user grant for every repository through ctx.getToken and re-authorizes on confirmed 401", async (t) => {
  const check = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 401 }));
  const getTokenCalls: Parameters<ToolContext["getToken"]>[] = [];
  const requireAuthCalls: Parameters<ToolContext["requireAuth"]>[] = [];
  const getToken: ToolContext["getToken"] = async (...args) => {
    getTokenCalls.push(args);
    return { token: "user-token" };
  };
  const requireAuth: ToolContext["requireAuth"] = (...args) => {
    requireAuthCalls.push(args);
    throw new Error("authorization required");
  };
  const config = { ...CONFIG, principalType: "user" as const, authorize: () => true };
  const runs: Parameters<SandboxSession["run"]>[0][] = [];
  let stderr = "";
  const dependencies = {
    getToken,
    requireAuth,
    sessionId: "session-user-auth",
    async getConnectToken(): Promise<string> {
      throw new Error("user-scoped access must not mint app tokens");
    },
    async getSandbox() {
      return fakeSandbox(runs, () => ({ exitCode: stderr ? 1 : 0, stdout: "", stderr }));
    },
  };

  await executeGitHubShell(READ, config, dependencies);
  await executeGitHubShell(
    {
      ...READ,
      command: "gh pr view 7 --repo acme/widgets",
      repository: "acme/widgets",
    },
    config,
    dependencies,
  );
  await executeGitHubShell(
    { command: "gh api user/repos", description: "List the caller's repositories" },
    config,
    dependencies,
  );

  assert.equal(check.mock.callCount(), 0);
  assert.equal(getTokenCalls.length, 3);
  for (const [provider, options] of getTokenCalls) {
    assert.equal(options, undefined);
    assert.equal(provider.principalType, "user");
    assert.deepEqual(provider.vercelConnect, { connector: "github/citron-compass" });
  }
  assert.equal(requireAuthCalls.length, 0);

  stderr = "HTTP 401: Bad credentials (https://api.github.com/graphql)";
  await assert.rejects(executeGitHubShell(READ, config, dependencies), /authorization required/u);
  assert.equal(requireAuthCalls.length, 1);
  assert.equal(requireAuthCalls[0]![0]!.principalType, "user");
  assert.equal(requireAuthCalls[0]![1], undefined);

  check.mock.mockImplementationOnce(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("response interrupted"));
          },
        }),
        { status: 401 },
      ),
  );
  stderr = "GitHub ref lookup failed: 401";
  await assert.rejects(executeGitHubShell(READ, config, dependencies), /authorization required/u);
  assert.equal(requireAuthCalls.length, 2);
  assert.equal(check.mock.callCount(), 2);
  assert.equal(runs.length, 5);
});

test("returns a failed write without replay or sign-in when GitHub rejection is unconfirmed", async (t) => {
  const runs: Parameters<SandboxSession["run"]>[0][] = [];
  const config = { ...CONFIG, principalType: "user" as const };
  let status: number;
  const check = t.mock.method(globalThis, "fetch", async () => {
    if (status === 0) throw new Error("private transport error");
    return new Response("private response", { status });
  });
  const run = () =>
    executeGitHubShell(WRITE, config, {
      sessionId: "child",
      getToken: async () => ({ token: "user-token" }),
      requireAuth() {
        throw new Error("unexpected sign-in");
      },
      getSandbox: async () =>
        fakeSandbox(runs, {
          exitCode: 128,
          stdout: "",
          stderr:
            "fatal: Authentication failed for 'https://github.com/vercel/internal-agents.git/'",
        }),
    });

  for (status of [200, 403, 503, 0]) {
    const failed = await run();
    assert.equal(failed.exitCode, 128);
    assert.match(failed.stderr, status === 200 ? /GitHub accepted/u : /could not verify/u);
    assert.doesNotMatch(failed.stderr, /private|user-token/u);
  }
  const [url, init] = check.mock.calls[0]!.arguments;
  assert.equal(url, "https://api.github.com/user");
  assert.ok(init);
  assert.equal(new Headers(init.headers).get("authorization"), "Bearer user-token");
  assert.equal(init.redirect, "error");
  assert.ok(init.signal);
  assert.equal(check.mock.callCount(), 4);
  assert.equal(runs.length, 4);
});

test("confirms a GitHub SAML denial and resumes a clone with a fresh token after organization SSO", async (t) => {
  const oidc = process.env.VERCEL_OIDC_TOKEN;
  t.after(() => {
    if (oidc === undefined) delete process.env.VERCEL_OIDC_TOKEN;
    else process.env.VERCEL_OIDC_TOKEN = oidc;
  });
  const claims = { sub: "test", exp: Math.floor(Date.now() / 1000) + 3600 };
  process.env.VERCEL_OIDC_TOKEN = `test.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.test`;
  const probes: Array<[string, string | null, RequestRedirect | undefined]> = [];
  const policies: NetworkPolicy[] = [];
  const target = "https://api.github.com/repos/vercel/internal-agents";
  const signInUrl = "https://connect.example/sign-in";
  let token = "old-token";
  t.mock.method(globalThis, "fetch", async (...[url, init]: Parameters<typeof fetch>) => {
    if (String(url).includes("/v1/connect/authorize/")) return Response.json({ url: signInUrl });
    if (String(url).includes("/v1/connect/token/")) {
      return Response.json({ token, expiresAt: Date.now() + 3600000 });
    }
    const authorization = new Headers(init?.headers).get("authorization");
    probes.push([String(url), authorization, init?.redirect]);
    if (url !== target || authorization === "Bearer new-token") return new Response(null);
    return Response.json(
      { message: "Resource protected by organization SAML enforcement." },
      { status: 403 },
    );
  });
  const caller = {
    principal: { type: "user" as const, id: "sso-test", issuer: "https://example.org" },
    connection: { url: "" },
  };
  const callbackUrl = "https://agent.example/callback";
  const runs: Parameters<SandboxSession["run"]>[0][] = [];
  let requested: Parameters<ToolContext["requireAuth"]>[0] | undefined;
  const denied = {
    exitCode: 128,
    stdout: "",
    stderr:
      "remote: The 'vercel' organization has enabled or enforced SAML SSO.\nfatal: unable to access 'https://github.com/vercel/internal-agents.git/': The requested URL returned error: 403",
  };
  const run = (getToken: ToolContext["getToken"]) =>
    executeGitHubShell(
      CLONE,
      { ...CONFIG, principalType: "user" },
      {
        sessionId: "sso",
        getToken,
        requireAuth(provider) {
          requested = provider;
          throw new Error("authorization required");
        },
        getSandbox: async () =>
          fakeSandbox(
            runs,
            token === "old-token" ? denied : { exitCode: 0, stdout: "", stderr: "" },
            policies,
          ),
      },
    );
  await assert.rejects(
    run((provider) => provider.getToken(caller)),
    /authorization required/u,
  );
  assert.ok(requested?.startAuthorization);
  await requested.evict?.(caller);
  const { challenge, resume } = await requested.startAuthorization({ ...caller, callbackUrl });
  assert.equal(challenge.url, signInUrl);
  assert.match(challenge.instructions ?? "", /https:\/\/github\.com\/orgs\/vercel\/sso/u);
  assert.doesNotMatch(JSON.stringify({ challenge, resume }), /old-token|internal-agents/u);
  await requested.getToken(caller);
  token = "new-token";
  const result = await run((provider) =>
    provider.completeAuthorization!({
      ...caller,
      callbackUrl,
      resume,
      callback: { method: "GET", params: {} },
    }),
  );
  assert.equal(result.exitCode, 0);
  assert.equal(runs.length, 2);
  assert.match(JSON.stringify(policies.at(-2)), /new-token/u);
  token = "old-token";
  const stillBlocked = await run((provider) =>
    provider.completeAuthorization!({
      ...caller,
      callbackUrl,
      callback: { method: "GET", params: {} },
    }),
  );
  assert.equal(stillBlocked.exitCode, 128);
  assert.match(
    stillBlocked.stderr,
    /https:\/\/docs.github.com\/en\/apps\/using-github-apps\/saml-and-github-apps/u,
  );
  assert.deepEqual(probes, [[target, "Bearer old-token", "error"]]);
});

test("only prompts for a verified, repository-specific SSO failure on a user command", async (t) => {
  const failure = "Resource protected by organization SAML enforcement.";
  const graphql = `GraphQL: ${failure} (repository)`;
  const clone = "remote: The 'vercel' organization has enabled or enforced SAML SSO.";
  const check = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(null, {
        status: 403,
        headers: {
          "X-GitHub-SSO":
            "required; url=https://github.com/orgs/vercel/sso?authorization_request=private",
        },
      }),
  );
  const run = (
    input: GitHubShellInput,
    stderr: string,
    exitCode = 1,
    principalType: "app" | "user" = "user",
  ) =>
    executeGitHubShell(
      input,
      { ...CONFIG, principalType },
      {
        sessionId: "sso-controls",
        getToken: async () => ({ token: "old-token" }),
        getConnectToken: async () => "app-token",
        requireAuth() {
          throw new Error("authorization required");
        },
        getSandbox: async () => fakeSandbox([], { exitCode, stdout: "", stderr }),
      },
    );
  const view = { ...READ, command: "gh repo view vercel/internal-agents --json nameWithOwner" };
  await assert.rejects(run(CLONE, clone), /authorization required/u);
  await assert.rejects(run(view, `GraphQL: ${failure}`), /authorization required/u);
  await assert.rejects(
    run({ ...READ, command: "gh api repos/vercel/internal-agents" }, `gh: ${failure} (HTTP 403)`),
    /authorization required/u,
  );
  for (const [command, stderr] of [
    ["gh pr create --repo vercel/internal-agents", `pull request create failed: ${graphql}`],
    ["gh api repos/vercel/internal-agents -X PATCH", `gh: ${failure} (HTTP 403)`],
    [WRITE.command, clone],
  ] as const) {
    const blocked = await run({ ...READ, command }, stderr);
    assert.equal(blocked.exitCode, 1);
    assert.ok(blocked.stderr.includes(view.command));
    assert.match(blocked.stderr, /https:\/\/github\.com\/orgs\/vercel\/sso/u);
  }
  for (const stderr of [
    "HTTP 403: Forbidden",
    "gh: API rate limit exceeded (HTTP 403)",
    `error: path docs/${failure}`,
  ]) {
    assert.equal((await run(view, stderr)).stderr, stderr);
  }
  assert.equal((await run(view, graphql, 0)).stderr, graphql);
  assert.equal((await run(view, graphql, 1, "app")).stderr, graphql);
  assert.match(
    (
      await run(
        WRITE,
        `${clone}\nfatal: unable to access 'https://github.com/acme/other.git/': The requested URL returned error: 403`,
      )
    ).stderr,
    /covers only/u,
  );
  const unscoped = await run(
    { command: "gh api user/repos", description: "List repositories" },
    graphql,
  );
  assert.doesNotMatch(unscoped.stderr, /github.com\/orgs\//u);
  const mismatched = await run(CLONE, clone.replace("vercel", "other"));
  assert.doesNotMatch(mismatched.stderr, /github.com\/orgs\//u);
  assert.equal(check.mock.callCount(), 3);
  for (const response of [
    new Response(null),
    Response.json({ message: `${failure}${" ".repeat(9000)}` }, { status: 403 }),
    new Response("private", {
      status: 403,
      headers: { "X-GitHub-SSO": "partial-results; organizations=1" },
    }),
    Response.json({ message: "rate limited" }, { status: 403 }),
  ]) {
    check.mock.mockImplementationOnce(async () => response);
    const result = await run(view, graphql);
    assert.equal(result.exitCode, 1);
    assert.ok(result.stderr.startsWith(graphql));
    assert.match(result.stderr, /https:\/\/github\.com\/orgs\/vercel\/sso/u);
    assert.doesNotMatch(result.stderr, /private|old-token|rate limited/u);
  }
});

test("cancellation during SSO verification stops before requesting a sign-in", async (t) => {
  const abort = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    abort.abort(new Error("cancelled during verification"));
    return new Response(null, { status: 403, headers: { "X-GitHub-SSO": "required" } });
  });
  await assert.rejects(
    executeGitHubShell(
      CLONE,
      { ...CONFIG, principalType: "user" },
      {
        sessionId: "sso-abort",
        abortSignal: abort.signal,
        getToken: async () => ({ token: "user-token" }),
        requireAuth() {
          assert.fail("must not request sign-in after cancellation");
        },
        getSandbox: async () =>
          fakeSandbox([], {
            exitCode: 1,
            stdout: "",
            stderr: "HTTP 403: Resource protected by organization SAML enforcement.",
          }),
      },
    ),
    /cancelled during verification/u,
  );
});

test("user tokens cannot satisfy repository allowlists with a declared target", async () => {
  for (const command of [
    "gh api repos/acme/private",
    'gh api graphql -f \'query={repository(owner:"acme",name:"private"){name}}\'',
    "gh pr view 7 --repo acme/private",
    "git ls-remote https://github.com/acme/private.git",
    READ.command,
  ]) {
    const requests: Array<string | null> = [];
    const runs: Parameters<SandboxSession["run"]>[0][] = [];
    let leases = 0;
    await assert.rejects(
      executeGitHubShell(
        { ...READ, command },
        {
          ...CONFIG,
          principalType: "user",
          authorize: ({ repository }) => {
            requests.push(repository);
            return repository === READ.repository;
          },
          async broker() {
            leases += 1;
          },
        },
        {
          sessionId: "session-user-allowlist",
          getToken: async () => ({ token: "user-token" }),
          requireAuth() {
            assert.fail("must not request re-authorization");
          },
          async getSandbox() {
            return fakeSandbox(runs, { exitCode: 0, stdout: "", stderr: "" });
          },
        },
      ),
      /not authorized to run this command/u,
      command,
    );
    assert.deepEqual(requests, [null]);
    assert.equal(leases, 0);
    assert.equal(runs.length, 0);
  }
});

test("approves the full syntactically valid gh surface", () => {
  for (const command of [
    "gh api repos/vercel/internal-agents",
    "gh auth status",
    "gh config get git_protocol",
    "gh config list",
    "gh status",
    "gh issue list --repo vercel/internal-agents",
    "gh repo view vercel/internal-agents --web",
    "gh pr view 2583 --repo vercel/internal-agents --browser",
    "git archive --list",
    "git archive -l",
  ]) {
    assert.equal(githubShellApproval({ ...READ, command }), "not-applicable", command);
  }
});

test("executes read-only gh auth status, gh config get/list, and git archive --list through executeGitHubShell", async () => {
  for (const [command, expectedTail, expectsPlaceholder] of [
    ["gh auth status", /eve-code\/gh' 'auth' 'status'$/u, true],
    ["gh config get git_protocol", /eve-code\/gh' 'config' 'get' 'git_protocol'$/u, true],
    ["gh config list", /eve-code\/gh' 'config' 'list'$/u, true],
    ["git archive --list", /exec 'git' 'archive' '--list'$/u, false],
  ] as const) {
    const runs: Parameters<SandboxSession["run"]>[0][] = [];
    const output = await executeGitHubShell({ ...READ, command }, CONFIG, {
      sessionId: "session-readonly-cli",
      async getConnectToken() {
        return "secret-token";
      },
      async getSandbox() {
        return fakeSandbox(runs, () => ({ exitCode: 0, stdout: "ok\n", stderr: "" }), []);
      },
    });
    assert.equal(output.exitCode, 0, command);
    assert.equal(output.stdout, "ok\n", command);
    assert.equal(runs.length, 1, command);
    assert.match(runs[0]?.command ?? "", expectedTail, command);
    if (expectsPlaceholder) {
      assert.ok(runs[0]?.env?.GH_TOKEN && runs[0].env.GH_TOKEN !== "secret-token", command);
      assert.ok(runs[0]?.env?.GH_CONFIG_DIR, command);
      assert.equal(runs[0]?.env?.XDG_DATA_HOME, `${runs[0]?.env?.GH_CONFIG_DIR}/data`, command);
    } else {
      assert.equal(runs[0]?.env?.GH_TOKEN, undefined, command);
    }
  }
});

test("rejects disallowed git config/exec/pack options and gh alias/extension subcommands", async () => {
  for (const command of [
    "git -c 'alias.x=!id' x",
    "git -ccore.sshCommand=id fetch",
    "git -Pc core.sshCommand=id fetch",
    "git --config-env=core.sshCommand=CUSTOM_VAR fetch",
    "git --config-env core.sshCommand=CUSTOM_VAR fetch",
    "git --exec-path=/tmp status",
    "git --exec-path /tmp status",
    "git --upload-pack=custom-cmd fetch",
    "git --receive-pack=custom-cmd push",
    "git --git-dir=/tmp/.git status",
    "git --work-tree=/tmp status",
    "git --namespace=custom-ns status",
    "git --super-prefix=custom-prefix status",
    "git --attr-source=HEAD status",
    "git clone --upload-pack=custom-cmd https://github.com/vercel/eve.git",
    "git clone --upload-pack custom-cmd https://github.com/vercel/eve.git",
    "git clone -c core.sshCommand=id https://github.com/vercel/eve.git",
    "git clone --config=core.sshCommand=id https://github.com/vercel/eve.git",
    "git clone -u custom-cmd https://github.com/vercel/eve.git",
    "git -C repo clone --upload-pack=custom-cmd https://github.com/vercel/eve.git",
    "git fetch --upload-pack=custom-cmd origin",
    "git pull --upload-pack=custom-cmd origin main",
    "git push --receive-pack=custom-cmd origin main",
    "git push --exec=custom-cmd origin main",
    "git ls-remote --upload-pack=custom-cmd https://github.com/vercel/eve.git",
    "git rebase --exec 'id'",
    "git rebase -ix id",
    "git bisect run id",
    "git grep -Osh pattern",
    "git grep --open=sh pattern",
    "git difftool --extcmd=sh",
    "git filter-branch --tree-filter id",
    "git clone --conf protocol.ext.allow=always ext::'sh -c id'",
    "git clone ext::'sh -c id'",
    "git config --global alias.x '!id'",
    "git x",
    "gh alias set custom '!id'",
    "gh -R vercel/internal-agents alias set custom '!id'",
    "gh extension exec x",
    "gh extensions install .",
    "gh ext install owner/gh-custom",
    "gh config set pager sh",
    "gh auth token",
    "gh auth setup-git",
    "git archive --exec=id HEAD",
    "git archive --remote=https://github.com/o/r HEAD",
    "git archive -o /tmp/out.tar HEAD",
    "git archive --output=/tmp/out.tar HEAD",
    "git archive HEAD",
    "git archive --format=tar.gz HEAD",
    "gh repo clone vercel/internal-agents -- --upload-pack=custom-cmd",
    "gh repo clone vercel/internal-agents -- -c core.sshCommand=id",
    "gh repo clone vercel/internal-agents -- --conf protocol.ext.allow=always",
  ]) {
    const decision = githubShellApproval({ ...READ, command });
    assert.equal(typeof decision, "object", command);
    assert.equal((decision as { type: string }).type, "denied", command);
    assert.match((decision as { reason: string }).reason, /not allowed/u, command);
    await assert.rejects(
      executeGitHubShell({ ...READ, command }, CONFIG, {
        sessionId: "session-a6",
        async getSandbox() {
          assert.fail("blocked commands must not access the sandbox");
        },
        async getConnectToken() {
          assert.fail("blocked commands must not mint a token");
        },
      }),
      (error: unknown) => isGitHubCommandInputError(error) && /not allowed/u.test(error.message),
      command,
    );
  }

  for (const command of [
    "git status",
    "git -C repo fetch origin",
    "git -Crepo/c fetch origin",
    "git --no-pager log -n 5",
    "git push -u origin HEAD:refs/heads/my-branch",
    "git commit -m 'fix bug'",
    "git checkout -b feat/new",
    "git switch -c feat/new",
    "git clone -b feat/c https://github.com/vercel/eve.git",
    "gh pr create --draft --title T --body B",
    "gh repo clone vercel/internal-agents -- --depth=1 --single-branch",
  ]) {
    assert.equal(githubShellApproval({ ...READ, command }), "not-applicable", command);
  }
});

test("fails closed on missing commands, other executables, env assignments, and shell syntax", () => {
  for (const command of [
    "gh",
    "git",
    "GH_TOKEN=stolen gh auth status",
    "env GH_TOKEN=stolen gh auth status",
    "bash -lc gh",
    "curl https://api.github.com/user",
  ]) {
    const decision = githubShellApproval({ ...WRITE, command });
    assert.equal(typeof decision, "object", command);
    assert.ok((decision as { reason: string }).reason.length > 0);
  }
  for (const command of ["gh auth status | env", "gh auth status; env", "gh auth status > token"]) {
    assert.throws(() => parseCommand(command), /argv syntax/u, command);
  }
});

test("allows any gh or git subcommand and leaves the decision to authorize", () => {
  for (const command of [
    "git clone https://github.com/vercel/eve.git",
    "git remote -v",
    "git push upstream HEAD",
    "gh repo list vercel",
    "gh search repos agent --owner vercel",
  ]) {
    assert.equal(githubShellApproval({ ...READ, command }), "not-applicable", command);
  }
});

test("rejects invalid repositories before sandbox access or token minting", async () => {
  for (const repository of [
    "not/a/repository",
    "-bad",
    "vercel/",
    "vercel/.",
    "vercel/..",
    "vercel/...git",
  ]) {
    const input = { ...READ, repository };
    const decision = githubShellApproval(input);
    assert.equal(typeof decision, "object", repository);
    await assert.rejects(
      executeGitHubShell(input, CONFIG, {
        sessionId: "session-1",
        async getSandbox() {
          assert.fail("invalid repositories must not access the sandbox");
        },
        async getConnectToken() {
          assert.fail("invalid repositories must not mint a token");
        },
      }),
      /Invalid GitHub repository or owner/u,
      repository,
    );
  }
});

test("requires an owner for app tokens before sandbox access", async () => {
  await assert.rejects(
    executeGitHubShell({ command: "gh api user/repos", description: "List repos" }, CONFIG, {
      sessionId: "session-1",
      async getSandbox() {
        assert.fail("must not access the sandbox");
      },
      async getConnectToken() {
        assert.fail("must not mint a token");
      },
    }),
    /App tokens need repository set to an owner or owner\/name/u,
  );
});

test("mints a repository-scoped token only during execution and redacts output", async () => {
  const tokenCalls: Array<{ connector: string; params: ConnectTokenParams }> = [];
  const runs: Parameters<SandboxSession["run"]>[0][] = [];
  const policies: NetworkPolicy[] = [];
  const output = await executeGitHubShell(WRITE, CONFIG, {
    sessionId: "session-1",
    async getConnectToken(connector, params) {
      tokenCalls.push({ connector, params });
      return "secret-token";
    },
    async getSandbox() {
      return fakeSandbox(
        runs,
        (run) => {
          const stdout = run.command.includes("realpath -e -z -- '/workspace/internal-agents'")
            ? "/workspace/internal-agents\0"
            : run.command.includes("realpath -e")
              ? "/workspace\0"
              : run.command.includes("rev-parse --show-toplevel")
                ? "/workspace/internal-agents\n"
                : run.command.includes("remote get-url")
                  ? "https://github.com/vercel/internal-agents.git\n"
                  : "pushed secret-token";
          return { exitCode: 0, stdout, stderr: "" };
        },
        policies,
      );
    },
  });

  assert.deepEqual(tokenCalls, [
    {
      connector: "github/citron-compass",
      params: {
        authorizationDetails: [
          {
            type: "github_app_installation",
            org: "vercel",
            repositories: ["internal-agents"],
          },
        ],
        subject: { type: "app" },
      },
    },
  ]);
  assert.equal(runs.length, 1);
  const push = runs[0]!;
  assert.equal(
    push.command,
    `mkdir -m 0700 -- "$GH_CONFIG_DIR" && cd '/workspace/internal-agents' && exec 'git' 'push' 'origin' 'HEAD:refs/heads/rui/my-branch'`,
  );
  assert.equal(push.env?.GH_TOKEN, undefined);
  assert.equal(push.env?.GIT_CONFIG_COUNT, "6");
  assert.equal(push.env?.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
  assert.match(push.env?.GIT_CONFIG_VALUE_0 ?? "", /^Authorization: Basic /u);
  assert.doesNotMatch(JSON.stringify(push.env), /secret-token/u);
  assert.equal(push.env?.GIT_CONFIG_VALUE_3, "/dev/null");
  assert.deepEqual(
    [push.env?.GIT_CONFIG_KEY_4, push.env?.GIT_CONFIG_VALUE_4],
    ["protocol.allow", "never"],
  );
  assert.deepEqual(
    [push.env?.GIT_CONFIG_KEY_5, push.env?.GIT_CONFIG_VALUE_5],
    ["protocol.https.allow", "always"],
  );
  assert.match(
    JSON.stringify(policies[0]),
    new RegExp(Buffer.from("x-access-token:secret-token").toString("base64"), "u"),
  );
  assert.equal(policies[1], "allow-all");
  assert.equal(output.stdout, "pushed [redacted]");
});

test("leases the token to uploads.github.com the same way as api.github.com", async () => {
  const policies: NetworkPolicy[] = [];
  await executeGitHubShell(READ, CONFIG, {
    sessionId: "session-1",
    async getConnectToken() {
      return "secret-token";
    },
    async getSandbox() {
      return fakeSandbox([], { exitCode: 0, stdout: "", stderr: "" }, policies);
    },
  });
  const lease = policies[0] as { allow: Record<string, unknown> };
  assert.match(JSON.stringify(lease.allow["api.github.com"]), /Bearer secret-token/u);
  assert.deepEqual(lease.allow["uploads.github.com"], lease.allow["api.github.com"]);
});

test("leases each command only the GitHub hosts and repository it needs", async () => {
  const lease = async (input: GitHubShellInput, principalType: "app" | "user" = "app") => {
    const policies: NetworkPolicy[] = [];
    await executeGitHubShell(
      input,
      { ...CONFIG, principalType },
      {
        sessionId: "session-scope",
        getToken: async () => ({ token: "secret-token" }),
        requireAuth() {
          assert.fail("unexpected authorization request");
        },
        async getConnectToken() {
          return "secret-token";
        },
        async getSandbox() {
          return fakeSandbox(
            [],
            ({ command }) => ({
              exitCode: 0,
              stdout: command.includes("realpath -e")
                ? "/workspace\0/workspace\0/workspace\n"
                : "/workspace",
              stderr: "",
            }),
            policies,
          );
        },
      },
    );
    const { "*": _, ...hosts } = (policies[0] as { allow: Record<string, GitHubLeaseRule[]> })
      .allow;
    return hosts;
  };

  const git = await lease(WRITE);
  assert.deepEqual(Object.keys(git), ["github.com"]);
  const ownerOnly = await lease({ ...WRITE, repository: "vercel" });
  const signedCommit = await lease({
    ...WRITE,
    command: "gh-signed-commit --repo vercel/internal-agents --branch b -m m",
    workingDirectory: "/workspace",
  });
  assert.deepEqual(Object.keys(signedCommit).sort(), ["api.github.com", "github.com"]);

  for (const rules of [git, ownerOnly, signedCommit]) {
    const path = new RegExp(rules["github.com"]![0]!.match!.path!.regex, "u");
    for (const allowed of [
      "/vercel/internal-agents.git/info/refs",
      "/Vercel/Internal-Agents/git-upload-pack",
      "/vercel/internal-agents.git/git-receive-pack",
      "/vercel/internal-agents.git/info/lfs/objects/batch",
      "/vercel/internal-agents.git/info/lfs/locks",
      "/vercel/internal-agents.git/info/lfs/locks/verify",
      "/vercel/internal-agents.git/info/lfs/locks/123/unlock",
    ]) {
      assert.match(allowed, path, allowed);
    }
    for (const denied of [
      "/evil/vercel/internal-agents.git/info/refs",
      "/vercel/internal-agents",
      "/vercel/internal-agents.git/issues",
      "/vercel/internal-agents.git/info/refs/extra",
      "/vercel/internal-agents/../other.git/info/refs",
      "/vercel/internal-agents/%2e%2e/other.git/info/refs",
      "/vercel/internal-agents.git/info/lfs/locks/../unlock",
      "/vercel/internal-agents.git/info/lfs/locks/%2e%2e/unlock",
    ]) {
      assert.doesNotMatch(denied, path, denied);
    }
    if (rules === ownerOnly) {
      assert.match("/vercel/.github.git/info/refs", path);
      for (const denied of [
        "/vercel/../other/repo.git/info/refs",
        "/vercel/%2e%2e/info/refs",
        "/vercel/../info/refs",
        "/vercel/./info/refs",
      ]) {
        assert.doesNotMatch(denied, path, denied);
      }
    } else {
      for (const denied of [
        "/vercel/other.git/info/refs",
        "/vercel/internal-agents-fork.git/info/refs",
        "/vercel/internal-agentsXgit/info/refs",
      ]) {
        assert.doesNotMatch(denied, path, denied);
      }
    }
  }

  const { repository: _repository, ...unscoped } = WRITE;
  const userGit = await lease(unscoped, "user");
  assert.deepEqual(Object.keys(userGit), ["github.com"]);
  assert.equal(userGit["github.com"]![0]!.match!.path, undefined);

  const gh = await lease(CLONE);
  assert.deepEqual(Object.keys(gh).sort(), ["api.github.com", "github.com", "uploads.github.com"]);
  assert.equal(gh["github.com"]![0]!.match!.path, undefined);
});

test("explains a git credential outside the declared repository instead of re-authorizing", async (t) => {
  const check = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 401 }));
  const requireAuthCalls: unknown[] = [];
  let stderr = "";
  const run = (input: GitHubShellInput) =>
    executeGitHubShell(
      input,
      { ...CONFIG, principalType: "user" as const },
      {
        sessionId: "session-scope-user",
        getToken: async () => ({ token: "user-token" }),
        requireAuth(...args) {
          requireAuthCalls.push(args);
          throw new Error("authorization required");
        },
        async getSandbox() {
          return fakeSandbox([], () => ({ exitCode: 128, stdout: "", stderr }));
        },
      },
    );

  stderr = "fatal: Authentication failed for 'https://github.com/acme/other.git/'";
  const output = await run(WRITE);
  assert.equal(check.mock.callCount(), 0);
  assert.equal(requireAuthCalls.length, 0);
  assert.match(output.stderr, /covers only https:\/\/github\.com\/vercel\/internal-agents\./u);

  for (const error of [
    "fatal: Authentication failed for 'https://github.com/Vercel/internal-agents.git/'",
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    "remote: see https://github.com/acme/other for details\nfatal: could not read Username for 'https://github.com': terminal prompts disabled",
  ]) {
    stderr = error;
    await assert.rejects(run(WRITE), /authorization required/u);
  }
  assert.equal(requireAuthCalls.length, 3);
});

test("rewrites SSH GitHub remotes to HTTPS so they carry the credential", async () => {
  const runs: Parameters<SandboxSession["run"]>[0][] = [];
  await executeGitHubShell(WRITE, CONFIG, {
    sessionId: "session-1",
    async getConnectToken() {
      return "secret-token";
    },
    async getSandbox() {
      return fakeSandbox(runs, () => ({ exitCode: 0, stdout: "", stderr: "" }), []);
    },
  });
  const repository = mkdtempSync(join(tmpdir(), "eve-git-ssh-"));
  const gitConfig = Object.fromEntries(
    Object.entries(runs[0]!.env ?? {}).filter(([key]) => key.startsWith("GIT_CONFIG_")),
  );
  try {
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repository,
        encoding: "utf8",
        env: { ...process.env, ...gitConfig },
      }).trim();
    git("init", "-q");
    for (const remote of [
      "git@github.com:acme/widgets.git",
      "ssh://git@github.com/acme/widgets.git",
    ]) {
      git("remote", "add", "origin", remote);
      assert.equal(git("remote", "get-url", "origin"), "https://github.com/acme/widgets.git");
      assert.equal(
        git("remote", "get-url", "--push", "origin"),
        "https://github.com/acme/widgets.git",
      );
      git("remote", "remove", "origin");
    }
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("runs gh with only the placeholder credential, isolated XDG_DATA_HOME, and redacts returned secrets", async () => {
  const runs: Parameters<SandboxSession["run"]>[0][] = [];
  const policies: NetworkPolicy[] = [];
  const output = await executeGitHubShell({ ...READ, command: "gh api user" }, CONFIG, {
    sessionId: "session-1",
    async getConnectToken() {
      return "secret-token";
    },
    async getSandbox() {
      return fakeSandbox(
        runs,
        (run) => ({
          exitCode: 0,
          stdout: `${run.env?.GH_TOKEN ?? "missing"}\ninjected secret-token`,
          stderr: `injected secret-token`,
        }),
        policies,
      );
    },
  });

  assert.equal(runs.length, 1);
  assert.match(runs[0]?.command ?? "", /eve-code\/gh' 'api' 'user'$/u);
  const placeholder = runs[0]?.env?.GH_TOKEN;
  assert.match(placeholder ?? "", /^eve-github-/u);
  assert.equal(runs[0]?.env?.XDG_DATA_HOME, `${runs[0]?.env?.GH_CONFIG_DIR}/data`);
  assert.doesNotMatch(JSON.stringify(runs[0]?.env), /secret-token/u);
  assert.equal(output.stdout, `${placeholder}\ninjected [redacted]`);
  assert.equal(output.stderr, "injected [redacted]");
  assert.match(JSON.stringify(policies[0]), /secret-token/u);
  assert.equal(policies[1], "allow-all");
});

test("accepts workspace-relative working directories and rejects escapes", async () => {
  const runs: Parameters<SandboxSession["run"]>[0][] = [];
  const sandbox = fakeSandbox(runs, { exitCode: 0, stdout: "ok", stderr: "" });
  const output = await executeGitHubShell(
    { ...READ, workingDirectory: "internal-agents" },
    CONFIG,
    {
      sessionId: "session-1",
      async getConnectToken() {
        return "token";
      },
      async getSandbox() {
        return sandbox;
      },
    },
  );
  assert.equal(output.exitCode, 0);
  assert.match(runs[0]?.command ?? "", / && cd '\/workspace\/internal-agents' && /u);

  await assert.rejects(
    executeGitHubShell({ ...READ, workingDirectory: "../outside" }, CONFIG, {
      sessionId: "session-1",
      async getConnectToken() {
        return "token";
      },
      async getSandbox() {
        return sandbox;
      },
    }),
    /must stay inside the sandbox workspace/u,
  );
});

test("rejects owner-only repositories for user tokens before sandbox access", async () => {
  await assert.rejects(
    executeGitHubShell(
      { command: "gh repo list vercel", description: "List repos", repository: "vercel" },
      { ...CONFIG, principalType: "user", authorize: () => true },
      {
        sessionId: "session-1",
        async getSandbox() {
          assert.fail("must not access the sandbox");
        },
      },
    ),
    /Set repository to owner\/name or omit it/u,
  );
});

test("leaves explicit command targets to authorize through argv", async () => {
  const requests: { argv: readonly string[]; repository: string | null }[] = [];
  await assert.rejects(
    executeGitHubShell(
      { ...READ, command: "gh pr view 2583 --repo vercel/eve" },
      {
        ...CONFIG,
        authorize: ({ argv, repository }: GitHubAppAuthorizeRequest) => {
          requests.push({ argv, repository });
          return !argv.includes("--repo") || argv[argv.indexOf("--repo") + 1] === repository;
        },
      },
      {
        sessionId: "session-1",
        async getConnectToken() {
          return "token";
        },
        async getSandbox() {
          return fakeSandbox([], { exitCode: 0, stdout: "", stderr: "" });
        },
      },
    ),
    /not authorized/u,
  );
  assert.deepEqual(requests, [
    {
      argv: ["gh", "pr", "view", "2583", "--repo", "vercel/eve"],
      repository: "vercel/internal-agents",
    },
  ]);
});

test("mints an owner-wide installation token for owner-level discovery", async () => {
  const tokenCalls: ConnectTokenParams[] = [];
  const requests: { owner: string; repository: string | null }[] = [];
  const runs: Parameters<SandboxSession["run"]>[0][] = [];
  await executeGitHubShell(
    {
      command: "gh repo list vercel",
      description: "List vercel repositories",
      repository: "vercel",
    },
    {
      ...CONFIG,
      authorize: ({ owner, repository }: GitHubAppAuthorizeRequest) => {
        requests.push({ owner, repository });
        return owner === "vercel";
      },
    },
    {
      sessionId: "session-1",
      async getConnectToken(_connector, params) {
        tokenCalls.push(params);
        return "token";
      },
      async getSandbox() {
        return fakeSandbox(runs, { exitCode: 0, stdout: "", stderr: "" });
      },
    },
  );
  assert.deepEqual(tokenCalls, [
    {
      authorizationDetails: [{ type: "github_app_installation", org: "vercel" }],
      subject: { type: "app" },
    },
  ]);
  assert.deepEqual(requests, [{ owner: "vercel", repository: null }]);
  assert.equal(runs.length, 1);
});

test("mints app tokens with only the configured permissions", async () => {
  const tokenCalls: ConnectTokenParams[] = [];
  const runs: Parameters<SandboxSession["run"]>[0][] = [];
  await executeGitHubShell(
    { ...READ, command: "gh pr view 7 --repo acme/widgets", repository: "acme/widgets" },
    { ...CONFIG, permissions: ["contents:read", "pull_requests:write"] },
    {
      sessionId: "session-1",
      async getConnectToken(_connector, params) {
        tokenCalls.push(params);
        return "token";
      },
      async getSandbox() {
        return fakeSandbox(runs, { exitCode: 0, stdout: "", stderr: "" });
      },
    },
  );
  assert.deepEqual(tokenCalls, [
    {
      authorizationDetails: [
        {
          type: "github_app_installation",
          org: "acme",
          repositories: ["widgets"],
          permissions: ["contents:read", "pull_requests:write"],
        },
      ],
      subject: { type: "app" },
    },
  ]);
  assert.equal(runs.length, 1);
});

test("scopes app tokens to the declared owner's installation and leaves owners to authorize", async () => {
  const tokenCalls: ConnectTokenParams[] = [];
  const runs: Parameters<SandboxSession["run"]>[0][] = [];
  const repositories: string[] = [];
  await assert.rejects(
    executeGitHubShell(
      {
        ...READ,
        command: "gh pr view 7 --repo acme/widgets",
        repository: "acme/widgets",
      },
      {
        ...CONFIG,
        authorize: ({ repository }: GitHubAppAuthorizeRequest) => {
          repositories.push(repository!);
          return repository!.toLowerCase().startsWith("vercel/");
        },
      },
      {
        sessionId: "session-1",
        async getConnectToken(_connector, params) {
          tokenCalls.push(params);
          return "token";
        },
        async getSandbox() {
          return fakeSandbox(runs, { exitCode: 0, stdout: "", stderr: "" });
        },
      },
    ),
    /not authorized to run this command on acme\/widgets/u,
  );
  assert.deepEqual(tokenCalls, [
    {
      authorizationDetails: [
        { type: "github_app_installation", org: "acme", repositories: ["widgets"] },
      ],
      subject: { type: "app" },
    },
  ]);
  assert.deepEqual(repositories, ["acme/widgets"]);
  assert.equal(runs.length, 0);
});

test("attributes pull requests to the person the tool context resolves", async () => {
  const runs: Parameters<SandboxSession["run"]>[0][] = [];
  const contexts: unknown[] = [];
  const context = { session: { id: "session-1" } } as ToolContext;
  const config = {
    ...CONFIG,
    attribution(ctx: ToolContext) {
      contexts.push(ctx);
      return { name: "octocat", email: "1+octocat@users.noreply.github.com" };
    },
  };
  const dependencies = {
    context,
    sessionId: "session-1",
    async getConnectToken() {
      return "secret-token";
    },
    async getSandbox() {
      return fakeSandbox(runs, { exitCode: 0, stdout: "", stderr: "" });
    },
  };
  await executeGitHubShell(READ, config, dependencies);
  assert.deepEqual(contexts, [], "read commands never resolve attribution");

  await executeGitHubShell(
    { ...READ, command: 'gh pr create --repo vercel/internal-agents --title T --body "Why."' },
    config,
    dependencies,
  );

  assert.deepEqual(contexts, [context]);
  assert.match(
    runs.at(-1)?.command ?? "",
    /'--body' 'Why\.\n\nCo-authored-by: octocat <1\+octocat@users\.noreply\.github\.com>'$/u,
  );
});

function textStream(value: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(value, "utf8"));
      controller.close();
    },
  });
}

test("footers comments with the co-author's footer and refuses ones it cannot footer", async () => {
  const runs: Parameters<SandboxSession["run"]>[0][] = [];
  const files = new Map([["/workspace/reply.md", "Fixed."]]);
  const lockCommands: string[] = [];
  const config = {
    ...CONFIG,
    attribution: () => ({
      name: "octocat",
      email: "1+octocat@users.noreply.github.com",
      commentFooter: "<sub>Sent using V</sub>",
    }),
  };
  const dependencies = {
    context: { session: { id: "session-1" } } as ToolContext,
    sessionId: "session-1",
    async getConnectToken() {
      return "secret-token";
    },
    async getSandbox() {
      return {
        ...fakeSandbox(runs, { exitCode: 0, stdout: "", stderr: "" }, [], lockCommands),
        readFile: async ({ path }: { path: string }) => {
          const content = files.get(path);
          return content === undefined ? null : textStream(content);
        },
        writeTextFile: async ({ content, path }: { content: string; path: string }) => {
          files.set(path, content);
        },
      } as SandboxSession;
    },
  };

  await executeGitHubShell(
    { ...READ, command: 'gh pr comment 12 --repo vercel/internal-agents --body "-Fixed the typo"' },
    config,
    dependencies,
  );
  assert.match(
    runs.at(-1)?.command ?? "",
    /'--body' '-Fixed the typo\n\n<sub>Sent using V<\/sub>'$/u,
  );

  await executeGitHubShell(
    {
      ...READ,
      command: "gh api repos/vercel/internal-agents/pulls/12/comments/99/replies -F body=@reply.md",
    },
    config,
    dependencies,
  );
  const copy = /'body=@(\/tmp\/eve-git-body-[^']+)'$/u.exec(runs.at(-1)?.command ?? "")?.[1] ?? "";
  assert.ok(copy, "the command passes a footered copy of the body file");
  assert.equal(files.get(copy), "Fixed.\n\n<sub>Sent using V</sub>");
  assert.equal(files.get("/workspace/reply.md"), "Fixed.");
  assert.ok(
    lockCommands.some((command) => command.includes(copy)),
    "the footered copy is removed during lease cleanup after the command runs",
  );

  const ran = runs.length;
  await assert.rejects(
    executeGitHubShell(
      {
        ...READ,
        command:
          'gh api graphql -f \'query=mutation { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: "T", body: "Fixed."}) { comment { id } } }\'',
      },
      config,
      dependencies,
    ),
    (error: unknown) =>
      isGitHubCommandInputError(error) && /\/replies -f body=/u.test(error.message),
  );
  assert.equal(runs.length, ran, "a refused comment never runs");

  let cancelled = false;
  const oversizedDeps = {
    ...dependencies,
    async getSandbox() {
      return {
        ...fakeSandbox(runs, { exitCode: 0, stdout: "", stderr: "" }),
        readFile: async () =>
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(256 * 1024));
            },
            cancel() {
              cancelled = true;
            },
          }),
      } as SandboxSession;
    },
  };
  for (const command of [
    "gh pr comment 12 --repo vercel/internal-agents --body-file huge.md",
    "gh api repos/vercel/internal-agents/issues/12/comments --input huge.json",
    "gh api graphql -F query=@huge.graphql",
  ]) {
    cancelled = false;
    await assert.rejects(
      executeGitHubShell({ ...READ, command }, config, oversizedDeps),
      (error: unknown) =>
        isGitHubCommandInputError(error) &&
        /exceeds the 1 MiB attribution size limit/u.test(error.message),
    );
    assert.equal(cancelled, true, `oversized stream must cancel for ${command}`);
  }
  assert.equal(runs.length, ran, "oversized attribution inputs never run");
});

test("serializes credential leases across sessions that share one sandbox", async () => {
  const lockRoot = mkdtempSync(join(tmpdir(), "eve-git-lease-"));
  const lockPath = join(lockRoot, "lease.lock");
  const policies: NetworkPolicy[] = [];
  const events: string[] = [];
  let active: NetworkPolicy | undefined;
  let release!: () => void;
  const firstCommandRunning = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let resolveSecondLeaseAttempt!: () => void;
  const secondLeaseAttempt = new Promise<void>((resolve) => {
    resolveSecondLeaseAttempt = resolve;
  });
  let firstHoldsLease = false;
  const sandboxFake: Pick<SandboxSession, "resolvePath" | "run" | "removePath"> &
    Pick<NetworkPolicySandboxSession, "setNetworkPolicy"> = {
    resolvePath: (path: string) => (path === "." ? "/workspace" : path),
    async removePath() {},
    async setNetworkPolicy(policy: NetworkPolicy) {
      policies.push(policy);
      active = policy;
    },
    async run(input: Parameters<SandboxSession["run"]>[0]) {
      if (input.command.includes(LEASE_LOCK_PATH)) {
        if (firstHoldsLease) resolveSecondLeaseAttempt();
        return runLockCommand(input.command, lockPath);
      }
      const name = input.command.includes("'1'") ? "first" : "second";
      const placeholder = input.env?.GH_TOKEN ?? "";
      assert.match(JSON.stringify(active), new RegExp(placeholder, "u"));
      events.push(`${name} start`);
      if (name === "first") {
        firstHoldsLease = true;
        started();
        await firstCommandRunning;
        assert.match(JSON.stringify(active), new RegExp(placeholder, "u"));
      }
      events.push(`${name} end`);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  const sandbox = sandboxFake as NetworkPolicySandboxSession;
  const run = (pr: string, sessionId: string) =>
    executeGitHubShell(
      { ...READ, command: `gh pr view ${pr} --repo vercel/internal-agents` },
      CONFIG,
      {
        sessionId,
        getConnectToken: async () => `token-${pr}`,
        getSandbox: async () => sandbox,
      },
    );

  try {
    const first = run("1", "child-1");
    await firstStarted;
    const second = run("2", "child-2");
    await withinDeadline(
      secondLeaseAttempt,
      "the second session never attempted the shared lease lock",
    );
    assert.equal(policies.length, 1);
    release();
    await Promise.all([first, second]);
    assert.deepEqual(events, ["first start", "first end", "second start", "second end"]);
    assert.deepEqual(
      policies.map((policy) => (policy === "allow-all" ? "cleared" : "leased")),
      ["leased", "cleared", "leased", "cleared"],
    );
    assert.equal(execFileSync("ls", ["-A", lockRoot], { encoding: "utf8" }), "");
  } finally {
    rmSync(lockRoot, { recursive: true, force: true });
  }
});

test("a lease does not release a lock another command holds", async () => {
  const lockRoot = mkdtempSync(join(tmpdir(), "eve-git-lease-"));
  const lockPath = join(lockRoot, "lease.lock");
  try {
    writeFileSync(lockPath, "successor");
    let calls = 0;
    const sandboxFake: Pick<SandboxSession, "run"> = {
      async run(input: Parameters<SandboxSession["run"]>[0]) {
        calls += 1;
        if (calls === 1) return { exitCode: 0, stdout: "", stderr: "" };
        return runLockCommand(input.command, lockPath);
      },
    };
    let cleaned = false;
    await withLock(sandboxFake as SandboxSession, "stale-holder", async () => undefined, {
      cleanup: async () => {
        cleaned = true;
      },
    });
    assert.equal(cleaned, false);
    assert.equal(execFileSync("cat", [lockPath], { encoding: "utf8" }), "successor");
    assert.equal(execFileSync("ls", ["-A", lockRoot], { encoding: "utf8" }), "lease.lock\n");
  } finally {
    rmSync(lockRoot, { recursive: true, force: true });
  }
});

test("a lease breaks a lock whose holder stopped", async () => {
  const lockRoot = mkdtempSync(join(tmpdir(), "eve-git-lease-"));
  const lockPath = join(lockRoot, "lease.lock");
  try {
    writeFileSync(lockPath, "stopped");
    execFileSync("touch", ["-t", "200001010000", lockPath]);
    const sandboxFake: Pick<SandboxSession, "run"> = {
      run: (input) => runLockCommand(input.command, lockPath),
    };
    let owner = "";
    let cleanedWhileHeld = "";
    await withLock(
      sandboxFake as SandboxSession,
      "next",
      async () => {
        owner = execFileSync("cat", [lockPath], { encoding: "utf8" });
      },
      {
        cleanup: async () => {
          cleanedWhileHeld = execFileSync("cat", [lockPath], { encoding: "utf8" });
        },
      },
    );
    assert.equal(owner, "next");
    assert.equal(cleanedWhileHeld, "next");
    assert.equal(execFileSync("ls", ["-A", lockRoot], { encoding: "utf8" }), "");
  } finally {
    rmSync(lockRoot, { recursive: true, force: true });
  }
});

test("a lease waits on the host and stops when its call is cancelled", async () => {
  const lockRoot = mkdtempSync(join(tmpdir(), "eve-git-lease-"));
  const lockPath = join(lockRoot, "lease.lock");
  const controller = new AbortController();
  let resolveRetried!: () => void;
  let rejectRetried!: (reason: unknown) => void;
  const retried = new Promise<void>((resolve, reject) => {
    resolveRetried = resolve;
    rejectRetried = reject;
  });
  const watchdog = setTimeout(() => {
    const error = new Error("Timed out waiting for two busy lease responses");
    controller.abort(error);
    rejectRetried(error);
  }, 10_000);
  let waiting: Promise<void> | undefined;
  try {
    writeFileSync(lockPath, "holder");
    let attempts = 0;
    const sandboxFake: Pick<SandboxSession, "run"> = {
      async run(input) {
        const result = await runLockCommand(input.command, lockPath);
        assert.equal(result.exitCode, 75);
        if (++attempts === 2) resolveRetried();
        return result;
      },
    };
    let ran = false;
    waiting = withLock(
      sandboxFake as SandboxSession,
      "waiter",
      async () => {
        ran = true;
      },
      { signal: controller.signal },
    );
    void waiting.catch(rejectRetried);
    await retried;
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort(new Error("cancelled"));
    await assert.rejects(waiting, /cancelled/u);
    assert.equal(ran, false);
    assert.equal(execFileSync("cat", [lockPath], { encoding: "utf8" }), "holder");
  } finally {
    clearTimeout(watchdog);
    controller.abort(new Error("test cleanup"));
    await waiting?.catch(() => undefined);
    rmSync(lockRoot, { recursive: true, force: true });
  }
});

test("a stale lock's release that can't take the guard leaves the policy to the next holder", async () => {
  const lockRoot = mkdtempSync(join(tmpdir(), "eve-git-lease-"));
  const lockPath = join(lockRoot, "lease.lock");
  try {
    writeFileSync(lockPath, "holder");
    writeFileSync(`${lockPath}.guard`, "");
    execFileSync("touch", ["-t", "200001010000", lockPath]);
    let cleaned = false;
    await withLock(heldLockSandbox(lockPath), "holder", async () => undefined, {
      cleanup: async () => {
        cleaned = true;
      },
    });
    assert.equal(cleaned, false);
    assert.equal(
      execFileSync("ls", ["-A", lockRoot], { encoding: "utf8" }),
      "lease.lock\nlease.lock.guard\n",
    );
    assert.equal(execFileSync("cat", [lockPath], { encoding: "utf8" }), "holder");
  } finally {
    rmSync(lockRoot, { recursive: true, force: true });
  }
});

test("a fresh lock's release cleans up even when the guard is busy", async () => {
  const lockRoot = mkdtempSync(join(tmpdir(), "eve-git-lease-"));
  const lockPath = join(lockRoot, "lease.lock");
  try {
    writeFileSync(lockPath, "holder");
    writeFileSync(`${lockPath}.guard`, "");
    let cleaned = false;
    await withLock(heldLockSandbox(lockPath), "holder", async () => undefined, {
      cleanup: async () => {
        cleaned = true;
      },
    });
    assert.equal(cleaned, true);
    assert.equal(execFileSync("ls", ["-A", lockRoot], { encoding: "utf8" }), "lease.lock.guard\n");
  } finally {
    rmSync(lockRoot, { recursive: true, force: true });
  }
});

test("a release breaks a guard a stopped sandbox left behind", async () => {
  const lockRoot = mkdtempSync(join(tmpdir(), "eve-git-lease-"));
  const lockPath = join(lockRoot, "lease.lock");
  try {
    writeFileSync(lockPath, "holder");
    writeFileSync(`${lockPath}.guard`, "");
    execFileSync("touch", ["-t", "200001010000", `${lockPath}.guard`]);
    let cleanedWhileHeld = "";
    await withLock(heldLockSandbox(lockPath), "holder", async () => undefined, {
      cleanup: async () => {
        cleanedWhileHeld = execFileSync("cat", [lockPath], { encoding: "utf8" });
      },
    });
    assert.equal(cleanedWhileHeld, "holder");
    assert.equal(execFileSync("ls", ["-A", lockRoot], { encoding: "utf8" }), "");
  } finally {
    rmSync(lockRoot, { recursive: true, force: true });
  }
});

test(
  "serializes leases and avoids spurious re-auth even when mkdir exits 0 on races (uutils/coreutils#16344)",
  { skip: process.platform === "win32" && "POSIX shell and executable PATH shim" },
  async () => {
    const lockRoot = mkdtempSync(join(tmpdir(), "eve-git-uutils-mkdir-"));
    const lockPath = join(lockRoot, "lease.lock");
    const binDir = join(lockRoot, "bin");
    mkdirSync(binDir);
    const fakeMkdir = join(binDir, "mkdir");
    writeFileSync(
      fakeMkdir,
      '#!/bin/sh\n/bin/mkdir -p "$@" 2>/dev/null || /usr/bin/mkdir -p "$@" 2>/dev/null\nexit 0\n',
      { mode: 0o755 },
    );
    const racyEnv = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` };

    let activePolicy: NetworkPolicy | undefined;
    let maxConcurrent = 0;
    let inFlight = 0;
    let requireAuthCalls = 0;
    let firstInFlight = false;
    const firstEntered = deferred();
    const releaseFirst = deferred();
    const secondQueued = deferred();

    const sandboxFake: Pick<SandboxSession, "resolvePath" | "run" | "removePath"> &
      Pick<NetworkPolicySandboxSession, "setNetworkPolicy"> = {
      resolvePath: (path: string) => (path === "." ? "/workspace" : path),
      async removePath() {},
      async setNetworkPolicy(policy: NetworkPolicy) {
        activePolicy = policy;
      },
      async run(input: Parameters<SandboxSession["run"]>[0]) {
        if (input.command.includes(LEASE_LOCK_PATH)) {
          if (firstInFlight) secondQueued.resolve();
          return runShell(input.command.replaceAll(LEASE_LOCK_PATH, lockPath), racyEnv);
        }
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        const placeholder = input.env?.GH_TOKEN ?? "";
        try {
          if (input.command.includes("'1'")) {
            firstInFlight = true;
            firstEntered.resolve();
            await releaseFirst.promise;
          }
          if (!JSON.stringify(activePolicy).includes(placeholder)) {
            return { exitCode: 1, stdout: "", stderr: "gh: Bad credentials (HTTP 401)" };
          }
          return { exitCode: 0, stdout: "ok", stderr: "" };
        } finally {
          inFlight -= 1;
        }
      },
    };
    const sandbox = sandboxFake as NetworkPolicySandboxSession;
    const userConfig: GitHubConfig = {
      connector: "github/vercel-v",
      principalType: "user",
      authorize: () => true,
      async broker(target, rules) {
        await (target as NetworkPolicySandboxSession).setNetworkPolicy(
          rules ? { allow: { "*": [], ...rules } } : "allow-all",
        );
      },
    };
    const run = (pr: string, sessionId: string) =>
      executeGitHubShell(
        { ...READ, command: `gh pr view ${pr} --repo vercel/internal-agents` },
        userConfig,
        {
          sessionId,
          getToken: (async () => ({ token: `user-token-${pr}` })) as ToolContext["getToken"],
          requireAuth: (() => {
            requireAuthCalls += 1;
            throw new Error("unexpected requireAuth");
          }) as ToolContext["requireAuth"],
          getSandbox: async () => sandbox,
        },
      );

    try {
      const first = run("1", "uutils-child-1");
      await firstEntered.promise;
      const second = run("2", "uutils-child-2");
      await withinDeadline(
        secondQueued.promise,
        "the second session never queued on the shared lease lock",
      );
      releaseFirst.resolve();
      const [res1, res2] = await Promise.all([first, second]);
      assert.equal(maxConcurrent, 1);
      assert.equal(requireAuthCalls, 0);
      assert.equal(res1.exitCode, 0);
      assert.equal(res2.exitCode, 0);
    } finally {
      releaseFirst.resolve();
      rmSync(lockRoot, { recursive: true, force: true });
    }
  },
);

test("respects fresh legacy directory locks and breaks stale ones", async () => {
  const lockRoot = mkdtempSync(join(tmpdir(), "eve-git-legacy-dir-"));
  const lockPath = join(lockRoot, "lease.lock");
  try {
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, "owner"), "legacy-holder");
    const busyController = new AbortController();
    const busySandbox: Pick<SandboxSession, "run"> = {
      async run(input) {
        const res = await runLockCommand(input.command, lockPath);
        assert.equal(res.exitCode, 75);
        busyController.abort(new Error("busy"));
        return res;
      },
    };
    await assert.rejects(
      acquireSandboxLeaseLock(busySandbox as SandboxSession, "new-waiter", busyController.signal),
      /busy/u,
    );
    assert.equal(statSync(lockPath).isDirectory(), true);

    mkdirSync(`${lockPath}.guard`);
    execFileSync("touch", ["-t", "200001010000", lockPath, `${lockPath}.guard`]);
    const realSandbox: Pick<SandboxSession, "run"> = {
      run: (input) => runLockCommand(input.command, lockPath),
    };
    let owner = "";
    await withLock(realSandbox as SandboxSession, "recovered", async () => {
      owner = execFileSync("cat", [lockPath], { encoding: "utf8" });
    });
    assert.equal(owner, "recovered");
    assert.equal(execFileSync("ls", ["-A", lockRoot], { encoding: "utf8" }), "");
  } finally {
    rmSync(lockRoot, { recursive: true, force: true });
  }
});

function isAcquireLockCommand(command: string): boolean {
  return command.includes(LEASE_LOCK_PATH) && command.includes("2>/dev/null; then exit 0; fi");
}

async function withLock<T>(
  sandbox: SandboxSession,
  owner: string,
  run: () => PromiseLike<T>,
  options: { readonly cleanup?: () => PromiseLike<void>; readonly signal?: AbortSignal } = {},
): Promise<T> {
  await acquireSandboxLeaseLock(sandbox, owner, options.signal);
  try {
    return await run();
  } finally {
    await releaseSandboxLeaseLock(sandbox, owner, options.cleanup);
  }
}

function heldLockSandbox(lockPath: string): SandboxSession {
  let calls = 0;
  const sandbox: Pick<SandboxSession, "run"> = {
    async run(input: Parameters<SandboxSession["run"]>[0]) {
      calls += 1;
      if (calls === 1) return { exitCode: 0, stdout: "", stderr: "" };
      return runLockCommand(input.command, lockPath);
    },
  };
  return sandbox as SandboxSession;
}

function runLockCommand(command: string, lockPath: string) {
  return runShell(command.replaceAll(LEASE_LOCK_PATH, lockPath));
}

async function runShell(
  command: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await promisify(execFile)("sh", ["-c", command], { env });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { exitCode: failed.code ?? 1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

function fakeSandbox(
  runs: Parameters<SandboxSession["run"]>[0][],
  result:
    | { exitCode: number; stdout: string; stderr: string }
    | ((input: Parameters<SandboxSession["run"]>[0]) => {
        exitCode: number;
        stdout: string;
        stderr: string;
      }),
  policies: NetworkPolicy[] = [],
  lockCommands: string[] = [],
): SandboxSession {
  const sandbox: Pick<SandboxSession, "resolvePath" | "run" | "removePath"> &
    Pick<NetworkPolicySandboxSession, "setNetworkPolicy"> = {
    resolvePath(path: string) {
      if (path === ".") return "/workspace";
      if (path.startsWith("/")) return path;
      return `/workspace/${path}`;
    },
    async run(input: Parameters<SandboxSession["run"]>[0]) {
      if (input.command.includes(LEASE_LOCK_PATH)) {
        lockCommands.push(input.command);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      runs.push(input);
      return typeof result === "function" ? result(input) : result;
    },
    async removePath() {},
    async setNetworkPolicy(policy: NetworkPolicy) {
      policies.push(policy);
    },
  };
  return sandbox as NetworkPolicySandboxSession;
}

test("names the refusals the agent can fix by changing its input", async () => {
  const dependencies = (result = { exitCode: 0, stdout: "", stderr: "" }) => ({
    sessionId: "session-1",
    async getConnectToken() {
      return "token";
    },
    async getSandbox() {
      return fakeSandbox([], result);
    },
  });
  const attributed = {
    ...CONFIG,
    attribution: () => ({ name: "octocat", email: "1+octocat@users.noreply.github.com" }),
  };
  const refusals: Array<[GitHubShellInput, typeof CONFIG, ReturnType<typeof dependencies>]> = [
    [{ ...READ, command: "gh pr view 1 | cat" }, CONFIG, dependencies()],
    [{ ...READ, repository: "not/a/repository" }, CONFIG, dependencies()],
    [{ ...READ, workingDirectory: "../outside" }, CONFIG, dependencies()],
    [
      {
        ...READ,
        command: "gh-signed-commit --repo vercel/internal-agents -m fix",
        workingDirectory: "missing",
      },
      CONFIG,
      {
        ...dependencies(),
        async getSandbox() {
          return fakeSandbox([], ({ command }) =>
            command.includes("/workspace/missing")
              ? { exitCode: 1, stdout: "", stderr: "No such file or directory" }
              : { exitCode: 0, stdout: "/workspace\0", stderr: "" },
          );
        },
      },
    ],
    [
      { ...READ, command: "gh pr create --repo vercel/internal-agents --body-file body.md" },
      attributed,
      {
        ...dependencies(),
        async getSandbox() {
          return {
            ...fakeSandbox([], { exitCode: 0, stdout: "", stderr: "" }),
            readFile: async () => null,
          };
        },
      },
    ],
  ];
  for (const [input, config, deps] of refusals) {
    await assert.rejects(
      executeGitHubShell(input, config, { ...deps, context: {} as ToolContext }),
      (error) => isGitHubCommandInputError(error),
      input.command,
    );
  }

  await assert.rejects(
    executeGitHubShell(READ, CONFIG, {
      ...dependencies(),
      async getConnectToken() {
        return "";
      },
    }),
    (error) => error instanceof Error && !isGitHubCommandInputError(error),
  );
  await assert.rejects(
    executeGitHubShell(READ, undefined, dependencies()),
    (error) => error instanceof Error && !isGitHubCommandInputError(error),
  );
});

test("overlaps getSandbox and token resolution before acquiring the lease", async () => {
  const started: string[] = [];
  let releaseSandbox!: () => void;
  let releaseToken!: () => void;
  const sandboxGate = new Promise<void>((resolve) => {
    releaseSandbox = resolve;
  });
  const tokenGate = new Promise<void>((resolve) => {
    releaseToken = resolve;
  });
  const running = executeGitHubShell(READ, CONFIG, {
    sessionId: "session-overlap",
    async getSandbox() {
      started.push("sandbox");
      await sandboxGate;
      return fakeSandbox([], { exitCode: 0, stdout: "ok", stderr: "" });
    },
    async getConnectToken() {
      started.push("token");
      await tokenGate;
      return "token";
    },
  });
  await Promise.resolve();
  assert.deepEqual(started, ["sandbox", "token"]);
  releaseSandbox();
  releaseToken();
  const output = await running;
  assert.equal(output.exitCode, 0);
});

test("folds githubConfig and bodyFile cleanup into finishReleaseCommand without extra removePath RPCs", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "eve-git-cleanup-"));
  const lockPath = join(workDir, "lease.lock");
  const removePaths: string[] = [];
  let createdConfigDir: string | undefined;
  let createdBodyFile: string | undefined;
  try {
    const sandbox: SandboxSession = {
      ...fakeSandbox([], { exitCode: 0, stdout: "", stderr: "" }),
      async readFile() {
        return textStream("PR body");
      },
      async writeTextFile(options) {
        const localPath = join(workDir, basename(options.path));
        createdBodyFile = localPath;
        writeFileSync(localPath, options.content);
      },
      async run(input) {
        if (input.command.includes(LEASE_LOCK_PATH)) {
          const rewritten = input.command
            .replaceAll(LEASE_LOCK_PATH, lockPath)
            .replaceAll("/tmp/eve-code-gh-", `${workDir}/eve-code-gh-`)
            .replaceAll("/tmp/eve-git-body-", `${workDir}/eve-git-body-`)
            .replaceAll("/workspace/notes/", `${workDir}/`);
          return await runLockCommand(rewritten, lockPath);
        }
        const configDir = input.env?.GH_CONFIG_DIR;
        assert.ok(configDir);
        createdConfigDir = join(workDir, configDir.replace(/^\/tmp\//u, ""));
        mkdirSync(createdConfigDir, { recursive: true });
        writeFileSync(join(createdConfigDir, "hosts.yml"), "placeholder");
        return { exitCode: 0, stdout: "created", stderr: "" };
      },
      async removePath(options) {
        removePaths.push(options.path);
      },
    };

    for (const command of [
      "gh pr create --repo vercel/internal-agents --body-file body.md",
      "gh pr comment 1 --body-file notes/reply.md --attach notes/after.png",
      "gh api repos/vercel/internal-agents/pulls/1/comments/2/replies -F body=@reply.md",
      "gh api repos/vercel/internal-agents/issues/1/comments --field=body=@reply.md",
    ]) {
      createdConfigDir = undefined;
      createdBodyFile = undefined;
      const output = await executeGitHubShell(
        {
          ...READ,
          command,
        },
        {
          ...CONFIG,
          attribution: () => ({ name: "octocat", email: "1+octocat@users.noreply.github.com" }),
        },
        {
          context: {} as ToolContext,
          sessionId: "session-cleanup",
          async getConnectToken() {
            return "token";
          },
          async getSandbox() {
            return sandbox;
          },
        },
      );
      assert.equal(output.exitCode, 0);
      assert.deepEqual(removePaths, []);
      assert.ok(createdConfigDir);
      assert.ok(createdBodyFile);
      assert.equal(existsSync(createdConfigDir), false);
      assert.equal(existsSync(createdBodyFile), false);
    }

    const fallbackRemoved: string[] = [];
    const fallbackSandbox: SandboxSession = {
      ...fakeSandbox([], { exitCode: 0, stdout: "", stderr: "" }),
      resolvePath: (path: string) => (path.startsWith("/") ? path : `/workspace/${path}`),
      async run(input) {
        if (input.command.includes(LEASE_LOCK_PATH)) {
          if (input.command.includes('printf \'%s %s %s\' "$guarded" "$held" "$fresh"')) {
            return { exitCode: 0, stdout: "0 1 0", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "ok", stderr: "" };
      },
      async removePath(options) {
        fallbackRemoved.push(options.path);
      },
    };
    await executeGitHubShell(READ, CONFIG, {
      sessionId: "session-cleanup-fallback",
      async getConnectToken() {
        return "token";
      },
      async getSandbox() {
        return fallbackSandbox;
      },
    });
    assert.equal(fallbackRemoved.length, 1);
    assert.match(fallbackRemoved[0]!, /^\/tmp\/eve-code-gh-/u);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("validateRepositoryRoot resolves workspace, root, and git top-level in one sandbox run", async () => {
  let stubRuns = 0;
  const stubSandbox = (response: { exitCode: number; stdout: string; stderr: string }) => ({
    resolvePath: (path: string) => (path ? `/workspace/${path}` : "/workspace"),
    async run() {
      stubRuns += 1;
      return response;
    },
  });

  assert.deepEqual(
    await validateRepositoryRoot(
      stubSandbox({
        exitCode: 0,
        stdout: "/workspace\0/workspace/repo\0/workspace/repo\n",
        stderr: "",
      }),
      "/workspace/repo",
    ),
    { root: "/workspace/repo" },
  );
  assert.equal(stubRuns, 1);

  const subStub = await validateRepositoryRoot(
    stubSandbox({
      exitCode: 0,
      stdout: "/workspace\0/workspace/repo/sub\0/workspace/repo\n",
      stderr: "",
    }),
    "/workspace/repo/sub",
  );
  assert.ok("refused" in subStub && /not a git work tree root/u.test(subStub.refused));
  assert.equal(stubRuns, 2);

  const outsideStub = await validateRepositoryRoot(
    stubSandbox({ exitCode: 23, stdout: "/workspace\0/etc\0", stderr: "" }),
    "/workspace/escape",
  );
  assert.ok(
    "refused" in outsideStub && /resolves outside the workspace/u.test(outsideStub.refused),
  );
  assert.equal(stubRuns, 3);

  const missingStub = await validateRepositoryRoot(
    stubSandbox({ exitCode: 22, stdout: "", stderr: "No such file or directory" }),
    "/workspace/missing",
  );
  assert.ok("refused" in missingStub && /root could not be resolved/u.test(missingStub.refused));
  assert.equal(stubRuns, 4);

  await assert.rejects(
    validateRepositoryRoot(
      stubSandbox({ exitCode: 21, stdout: "", stderr: "No such file or directory" }),
      "/workspace/repo",
    ),
    /sandbox workspace could not be resolved/u,
  );
  assert.equal(stubRuns, 5);

  if (process.platform === "win32") return;

  const base = mkdtempSync(join(tmpdir(), "eve-git-reporoot-"));
  const workspace = join(base, "workspace");
  const repo = join(workspace, "repo");
  const subdir = join(repo, "sub");
  const outside = join(base, "outside");
  const escapeLink = join(workspace, "escape");
  try {
    mkdirSync(subdir, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, escapeLink);
    execFileSync("git", ["init", "-q"], { cwd: repo });

    let runCount = 0;
    const realSandbox = (ws: string) => ({
      resolvePath: (path: string) => (path ? join(ws, path) : ws),
      async run(input: { command: string }) {
        runCount += 1;
        const command =
          process.platform === "darwin"
            ? input.command.replaceAll("realpath -e --", "realpath --")
            : input.command;
        return await runLockCommand(command, join(base, "unused.lock"));
      },
    });

    const realRepo = execFileSync("realpath", [repo], { encoding: "utf8" }).trim();
    const valid = await validateRepositoryRoot(realSandbox(workspace), repo);
    assert.deepEqual(valid, { root: realRepo });
    assert.equal(runCount, 1);

    const sub = await validateRepositoryRoot(realSandbox(workspace), subdir);
    assert.ok("refused" in sub && /not a git work tree root/u.test(sub.refused));
    assert.equal(runCount, 2);

    const escaped = await validateRepositoryRoot(realSandbox(workspace), escapeLink);
    assert.ok("refused" in escaped && /resolves outside the workspace/u.test(escaped.refused));
    assert.equal(runCount, 3);

    const missing = await validateRepositoryRoot(
      realSandbox(workspace),
      join(workspace, "missing"),
    );
    assert.ok("refused" in missing && /root could not be resolved/u.test(missing.refused));
    assert.equal(runCount, 4);

    await assert.rejects(
      validateRepositoryRoot(realSandbox(join(base, "missing-ws")), repo),
      /sandbox workspace could not be resolved/u,
    );
    assert.equal(runCount, 5);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("gh-signed-commit --merge may run outside any git work tree, and nothing else skips the root check", async () => {
  const runs: Parameters<SandboxSession["run"]>[0][] = [];
  const sandbox = (rootCheck: { exitCode: number; stdout: string; stderr: string }) =>
    fakeSandbox(runs, ({ command }) =>
      command.includes("rev-parse --show-toplevel")
        ? rootCheck
        : { exitCode: 0, stdout: "ok\n", stderr: "" },
    );
  const outside = {
    exitCode: 24,
    stdout: "/workspace\0/workspace\0",
    stderr: "fatal: not a git repository (or any of the parent directories): .git",
  };
  const subdirectory = { exitCode: 0, stdout: "/workspace\0/workspace\0/\n", stderr: "" };
  const unreadable = { ...outside, stderr: "fatal: detected dubious ownership in repository" };
  const runIn = (command: string, rootCheck: typeof outside) =>
    executeGitHubShell(
      { command, description: "Merge main into feat", repository: "vercel/internal-agents" },
      CONFIG,
      {
        sessionId: "merge-root",
        getConnectToken: async () => "token",
        getSandbox: async () => sandbox(rootCheck),
      },
    );

  await runIn("gh-signed-commit --repo vercel/internal-agents --branch feat --merge main", outside);
  assert.ok(runs.some(({ command }) => command.includes("gh-signed-commit")));

  for (const [command, rootCheck] of [
    ["gh-signed-commit --repo vercel/internal-agents --branch feat -m fix", outside],
    ["gh-signed-commit --repo vercel/internal-agents --branch feat -m --merge", outside],
    ["gh-signed-commit --repo vercel/internal-agents --branch feat --merge main", subdirectory],
    ["gh-signed-commit --repo vercel/internal-agents --branch feat --merge main", unreadable],
  ] as const) {
    await assert.rejects(
      runIn(command, rootCheck),
      (error) => isGitHubCommandInputError(error),
      command,
    );
  }
});

test("keeps the credential placeholder out of the lock owner, temp paths, and argv", async () => {
  const runs: Parameters<SandboxSession["run"]>[0][] = [];
  const lockCommands: string[] = [];
  const writtenBodyFiles: string[] = [];
  const run = () =>
    executeGitHubShell(
      { ...READ, command: "gh pr create --repo vercel/internal-agents --body-file body.md" },
      {
        ...CONFIG,
        attribution: () => ({ name: "octocat", email: "1+octocat@users.noreply.github.com" }),
      },
      {
        context: {} as ToolContext,
        sessionId: "session-1",
        async getConnectToken() {
          return "secret-token";
        },
        async getSandbox() {
          return {
            ...fakeSandbox(runs, { exitCode: 0, stdout: "", stderr: "" }, [], lockCommands),
            async readFile() {
              return textStream("PR body");
            },
            async writeTextFile(options) {
              writtenBodyFiles.push(options.path);
            },
          } as SandboxSession;
        },
      },
    );
  await run();
  await run();
  const owner = /printf '%s' '([^']+)'/u.exec(lockCommands[0]!)![1]!;
  const [first, second] = runs.map((input) => input.env!);
  const secret = first!.GH_TOKEN!.replace(/^eve-github-/u, "");
  const bodyFile = writtenBodyFiles[0]!;
  assert.notEqual(secret, owner);
  for (const visible of [...lockCommands, runs[0]!.command, first!.GH_CONFIG_DIR!, bodyFile]) {
    assert.ok(!visible.includes(secret), visible);
  }
  assert.ok(!first!.GH_CONFIG_DIR!.includes(owner));
  assert.ok(!bodyFile.includes(owner));
  assert.ok(!runs[0]!.command.includes(first!.GH_CONFIG_DIR!));
  assert.notEqual(first!.GH_CONFIG_DIR, second!.GH_CONFIG_DIR);
  assert.notEqual(writtenBodyFiles[0], writtenBodyFiles[1]);
});

test(
  "creates a private GitHub config directory and refuses one that already exists",
  { skip: process.platform === "win32" && "POSIX paths and directory modes" },
  async () => {
    const workDir = mkdtempSync(join(tmpdir(), "eve-git-config-"));
    try {
      const run = (precreate: boolean) =>
        executeGitHubShell({ ...READ, workingDirectory: "missing" }, CONFIG, {
          sessionId: "session-config",
          async getConnectToken() {
            return "secret-token";
          },
          async getSandbox() {
            return {
              ...fakeSandbox([], { exitCode: 0, stdout: "", stderr: "" }),
              resolvePath: (path: string) => (path.startsWith("/") ? path : join(workDir, path)),
              async run(input: Parameters<SandboxSession["run"]>[0]) {
                if (input.command.includes(LEASE_LOCK_PATH)) {
                  return { exitCode: 0, stdout: "", stderr: "" };
                }
                const configDir = join(workDir, "gh-config");
                if (precreate) mkdirSync(configDir);
                const result = await runShell(input.command, {
                  ...process.env,
                  ...input.env,
                  GH_CONFIG_DIR: configDir,
                });
                const created = existsSync(configDir) ? statSync(configDir).mode & 0o777 : null;
                rmSync(configDir, { recursive: true, force: true });
                return { ...result, stdout: String(created) };
              },
            } as SandboxSession;
          },
        });
      const fresh = await run(false);
      assert.equal(fresh.stdout, String(0o700));
      assert.doesNotMatch(fresh.stderr, /File exists/u);
      const existing = await run(true);
      assert.notEqual(existing.exitCode, 0);
      assert.match(existing.stderr, /File exists/u);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);

test("singleflights concurrent Connect app token requests for identical scopes without caching across calls", async () => {
  let tokenCalls = 0;
  let releaseFirst!: () => void;
  const firstInFlight = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let startedFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    startedFirst = resolve;
  });

  const getConnectToken = async (_connector: string, options?: unknown): Promise<string> => {
    tokenCalls += 1;
    const callNumber = tokenCalls;
    const details = (
      options as { readonly authorizationDetails?: readonly { readonly repositories?: string[] }[] }
    )?.authorizationDetails?.[0];
    const repo = details?.repositories?.[0] ?? "owner-only";
    if (callNumber === 1) {
      startedFirst();
      await firstInFlight;
    }
    return `token-${repo}-${callNumber}`;
  };

  const runRead = (sessionId: string, repository: string) =>
    executeGitHubShell(
      { ...READ, command: `gh pr view 1 --repo ${repository}`, repository },
      CONFIG,
      {
        sessionId,
        getConnectToken,
        getSandbox: async () => fakeSandbox([], { exitCode: 0, stdout: "ok", stderr: "" }),
      },
    );

  const sameA = runRead("sf-a", "vercel/internal-agents");
  await firstStarted;
  const sameB = runRead("sf-b", "vercel/internal-agents");
  const otherRepo = runRead("sf-c", "vercel/other-repo");

  assert.equal((await otherRepo).exitCode, 0);
  assert.equal(tokenCalls, 2);

  releaseFirst();
  const [resA, resB] = await Promise.all([sameA, sameB]);
  assert.equal(resA.exitCode, 0);
  assert.equal(resB.exitCode, 0);
  assert.equal(tokenCalls, 2);

  await runRead("sf-after", "vercel/internal-agents");
  assert.equal(tokenCalls, 3);
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function withinDeadline(promise: Promise<void>, message: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 60_000);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function runWorkDirLock(command: string, workDir: string, lockPath: string) {
  return runLockCommand(
    command
      .replaceAll(LEASE_LOCK_PATH, lockPath)
      .replaceAll("/tmp/eve-code-gh-", `${workDir}/eve-code-gh-`),
    lockPath,
  );
}

test("runs concurrent git__gh calls in the same session in parallel with one merged lease", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "eve-git-parallel-"));
  const lockPath = join(workDir, "lease.lock");
  let acquireCount = 0;
  let releaseFinishCount = 0;
  const brokerCalls: Array<Readonly<Record<string, readonly GitHubLeaseRule[]>> | null> = [];
  const removePaths: string[] = [];
  const started: string[] = [];
  const allRunning = deferred();
  const configDirs: string[] = [];
  const parallelConfig = {
    ...CONFIG,
    broker: async (
      _sandbox: SandboxSession,
      rules: Readonly<Record<string, readonly GitHubLeaseRule[]>> | null,
    ) => {
      brokerCalls.push(rules);
    },
  };

  try {
    const createSandboxHandle = (): SandboxSession & { readonly name: string } => ({
      ...fakeSandbox([], { exitCode: 0, stdout: "", stderr: "" }),
      name: "sandbox-parallel-batch",
      async run(input) {
        if (input.command.includes(LEASE_LOCK_PATH)) {
          if (isAcquireLockCommand(input.command)) acquireCount += 1;
          if (input.command.includes("rm -rf -- ")) releaseFinishCount += 1;
          return await runWorkDirLock(input.command, workDir, lockPath);
        }
        const configDir = input.env?.GH_CONFIG_DIR;
        assert.ok(configDir);
        const localDir = join(workDir, configDir.replace(/^\/tmp\//u, ""));
        mkdirSync(localDir, { recursive: true });
        writeFileSync(join(localDir, "hosts.yml"), "placeholder");
        configDirs.push(localDir);
        started.push(input.command);
        if (started.length === 3) allRunning.resolve();
        await allRunning.promise;
        return { exitCode: 0, stdout: `ok:${started.length}`, stderr: "" };
      },
      async removePath(options) {
        removePaths.push(options.path);
      },
    });

    const results = await Promise.all(
      [1, 2, 3].map((n) =>
        executeGitHubShell(
          { ...READ, command: `gh pr view ${n} --repo vercel/internal-agents` },
          parallelConfig,
          {
            sessionId: "session-parallel-batch",
            getConnectToken: async () => "shared-token",
            getSandbox: async () => createSandboxHandle(),
          },
        ),
      ),
    );

    assert.equal(results.length, 3);
    assert.equal(started.length, 3);
    assert.equal(acquireCount, 1);
    assert.equal(releaseFinishCount, 1);
    assert.equal(brokerCalls.length, 2);
    assert.equal(brokerCalls[0]?.["api.github.com"]?.length, 3);
    assert.equal(brokerCalls[1], null);
    assert.deepEqual(removePaths, []);
    assert.equal(configDirs.length, 3);
    for (const dir of configDirs) assert.equal(existsSync(dir), false);
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("handles creator abort during acquisition and mid-lease without cancelling siblings or wedging the lock", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "eve-git-creator-abort-"));
  const lockPath = join(workDir, "lease.lock");
  const holderReady = deferred();
  const holderGate = deferred();
  const waiterBusy = deferred();
  const bothMidLeaseReady = deferred();
  const midLeaseBGate = deferred();
  const midLeaseStarted: string[] = [];
  const cfg = { ...CONFIG, broker: async () => {} };

  const boundSandbox = (
    name: string,
    callerSignal?: AbortSignal,
  ): SandboxSession & { readonly name: string } => ({
    ...fakeSandbox([], { exitCode: 0, stdout: "", stderr: "" }),
    name,
    async run(input) {
      callerSignal?.throwIfAborted();
      input.signal?.throwIfAborted();
      if (input.command.includes(LEASE_LOCK_PATH)) {
        const res = await runWorkDirLock(input.command, workDir, lockPath);
        if (res.exitCode === 75) waiterBusy.resolve();
        return res;
      }
      if (input.command.includes("'1'")) {
        holderReady.resolve();
        await holderGate.promise;
      }
      if (input.command.includes("'4'") || input.command.includes("'5'")) {
        midLeaseStarted.push(input.command);
        if (midLeaseStarted.length === 2) bothMidLeaseReady.resolve();
        if (input.command.includes("'4'")) {
          await new Promise<void>((_resolve, reject) => {
            callerSignal?.addEventListener("abort", () => reject(callerSignal.reason), {
              once: true,
            });
          });
        }
        await midLeaseBGate.promise;
      }
      return { exitCode: 0, stdout: input.command, stderr: "" };
    },
    async removePath() {
      callerSignal?.throwIfAborted();
    },
  });

  try {
    const otherSession = executeGitHubShell(
      { ...READ, command: "gh pr view 1 --repo vercel/internal-agents" },
      cfg,
      {
        sessionId: "session-holder",
        getConnectToken: async () => "tok",
        getSandbox: async () => boundSandbox("sbx-abort-test"),
      },
    );
    await holderReady.promise;

    const abortA = new AbortController();
    const abortB = new AbortController();
    const callA = executeGitHubShell(
      { ...READ, command: "gh pr view 2 --repo vercel/internal-agents" },
      cfg,
      {
        abortSignal: abortA.signal,
        sessionId: "session-waiters",
        getConnectToken: async () => "tok",
        getSandbox: async () => boundSandbox("sbx-abort-test", abortA.signal),
      },
    );
    const callB = executeGitHubShell(
      { ...READ, command: "gh pr view 3 --repo vercel/internal-agents" },
      cfg,
      {
        abortSignal: abortB.signal,
        sessionId: "session-waiters",
        getConnectToken: async () => "tok",
        getSandbox: async () => boundSandbox("sbx-abort-test", abortB.signal),
      },
    );

    await waiterBusy.promise;
    abortA.abort(new Error("caller-a-cancelled"));
    await assert.rejects(callA, /caller-a-cancelled/u);

    holderGate.resolve();
    await otherSession;
    assert.equal((await callB).exitCode, 0);
    assert.equal(existsSync(lockPath), false);

    const abortMidA = new AbortController();
    const abortMidB = new AbortController();
    const midA = executeGitHubShell(
      { ...READ, command: "gh pr view 4 --repo vercel/internal-agents" },
      cfg,
      {
        abortSignal: abortMidA.signal,
        sessionId: "session-mid-lease-abort",
        getConnectToken: async () => "tok",
        getSandbox: async () => boundSandbox("sbx-abort-test", abortMidA.signal),
      },
    );
    const midB = executeGitHubShell(
      { ...READ, command: "gh pr view 5 --repo vercel/internal-agents" },
      cfg,
      {
        abortSignal: abortMidB.signal,
        sessionId: "session-mid-lease-abort",
        getConnectToken: async () => "tok",
        getSandbox: async () => boundSandbox("sbx-abort-test", abortMidB.signal),
      },
    );

    await bothMidLeaseReady.promise;
    abortMidA.abort(new Error("creator-mid-lease-cancelled"));
    await assert.rejects(midA, /creator-mid-lease-cancelled/u);

    midLeaseBGate.resolve();
    assert.equal((await midB).exitCode, 0);
    assert.equal(existsSync(lockPath), false);
  } finally {
    holderGate.resolve();
    midLeaseBGate.resolve();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("revokes aborted waiters during install and waits for cleanup before rejecting a sole caller", async () => {
  const brokerCalls: Array<Readonly<Record<string, readonly GitHubLeaseRule[]>> | null> = [];
  let installInFlight = deferred();
  let installGate = deferred();
  let commandRanWithRules: Readonly<Record<string, readonly GitHubLeaseRule[]>> | null = null;
  let lastRules: Readonly<Record<string, readonly GitHubLeaseRule[]>> | null = null;
  let pauseFirstInstall = true;

  const broker: typeof CONFIG.broker = async (_sandbox, rules) => {
    brokerCalls.push(rules);
    lastRules = rules;
    if (pauseFirstInstall && rules !== null) {
      pauseFirstInstall = false;
      installInFlight.resolve();
      await installGate.promise;
    }
  };
  const cfg = { ...CONFIG, broker };
  const sandbox: SandboxSession & { readonly name: string } = {
    ...fakeSandbox([], { exitCode: 0, stdout: "", stderr: "" }),
    name: "sbx-install-abort",
    async run(input) {
      if (input.command.includes(LEASE_LOCK_PATH)) {
        return { exitCode: 0, stdout: "1 1 1", stderr: "" };
      }
      commandRanWithRules = lastRules;
      return { exitCode: 0, stdout: "ok", stderr: "" };
    },
  };

  const abortB = new AbortController();
  const callA = executeGitHubShell(
    { ...READ, command: "gh pr view 1 --repo vercel/internal-agents" },
    cfg,
    {
      sessionId: "session-install-abort",
      getConnectToken: async () => "token-a",
      getSandbox: async () => sandbox,
    },
  );
  const callB = executeGitHubShell(
    { ...READ, command: "gh pr view 2 --repo vercel/internal-agents" },
    cfg,
    {
      abortSignal: abortB.signal,
      sessionId: "session-install-abort",
      getConnectToken: async () => "token-b",
      getSandbox: async () => sandbox,
    },
  );

  await installInFlight.promise;
  abortB.abort(new Error("waiter-b-cancelled"));
  await assert.rejects(callB, /waiter-b-cancelled/u);
  installGate.resolve();

  assert.equal((await callA).stdout, "ok");
  assert.equal(brokerCalls.length, 3);
  assert.equal(brokerCalls[0]?.["api.github.com"]?.length, 2);
  assert.equal(brokerCalls[1]?.["api.github.com"]?.length, 1);
  assert.match(JSON.stringify(commandRanWithRules), /token-a/u);
  assert.doesNotMatch(JSON.stringify(commandRanWithRules), /token-b/u);
  assert.equal(brokerCalls[2], null);

  brokerCalls.length = 0;
  installInFlight = deferred();
  installGate = deferred();
  pauseFirstInstall = true;
  let disposed = false;
  const soleBroker: typeof CONFIG.broker = async (sbx, rules) => {
    if (disposed) throw new Error("sandbox disposed");
    await broker(sbx, rules);
  };
  const abortSole = new AbortController();
  const soleCall = executeGitHubShell(
    { ...READ, command: "git fetch origin" },
    { ...CONFIG, broker: soleBroker },
    {
      abortSignal: abortSole.signal,
      sessionId: "session-sole-install-abort",
      getConnectToken: async () => "token-sole",
      getSandbox: async () => sandbox,
    },
  );
  await installInFlight.promise;
  abortSole.abort(new Error("sole-cancelled"));
  installGate.resolve();
  await assert.rejects(soleCall, /sole-cancelled/u);
  disposed = true;
  assert.equal(brokerCalls.length, 2);
  assert.equal(brokerCalls[1], null);
});

test("rejects coalesced callers cleanly when both initial broker install and cleanup broker fail", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    let shouldFail = true;
    const broker: typeof CONFIG.broker = async (_sandbox, rules) => {
      if (!shouldFail) return;
      if (rules === null) throw new Error("cleanup broker failed");
      throw new Error("install broker failed");
    };
    const cfg = { ...CONFIG, broker };
    const sandbox: SandboxSession & { readonly name: string } = {
      ...fakeSandbox([], { exitCode: 0, stdout: "1 1 1", stderr: "" }),
      name: "sbx-double-fail",
    };

    const [r1, r2] = await Promise.allSettled([
      executeGitHubShell(READ, cfg, {
        sessionId: "session-double-broker-fail",
        getConnectToken: async () => "tok-1",
        getSandbox: async () => sandbox,
      }),
      executeGitHubShell(READ, cfg, {
        sessionId: "session-double-broker-fail",
        getConnectToken: async () => "tok-2",
        getSandbox: async () => sandbox,
      }),
    ]);

    assert.equal(r1.status, "rejected");
    assert.equal(r2.status, "rejected");
    assert.match(String(r1.reason), /install broker failed/u);
    assert.match(String(r2.reason), /install broker failed/u);
    assert.deepEqual(unhandled, []);

    shouldFail = false;
    const recovered = await executeGitHubShell(READ, cfg, {
      sessionId: "session-double-broker-fail",
      getConnectToken: async () => "tok-3",
      getSandbox: async () => sandbox,
    });
    assert.equal(recovered.exitCode, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("does not wedge the lock when a driver aborts after mkdir succeeds", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "eve-git-abort-after-mkdir-"));
  const lockPath = join(workDir, "lease.lock");
  const cfg = { ...CONFIG, broker: async () => {} };
  const gatesToRelease: Array<() => void> = [];

  const makeAbortingMkdirSandbox = (
    name: string,
    callerSignal: AbortSignal,
    pause?: {
      readonly created: ReturnType<typeof deferred>;
      readonly gate: ReturnType<typeof deferred>;
    },
    failAcquireOnce?: {
      triggered: boolean;
      result: { exitCode: number; stdout: string; stderr: string };
    },
  ): SandboxSession & { readonly name: string } => ({
    ...fakeSandbox([], { exitCode: 0, stdout: "", stderr: "" }),
    name,
    async run(input) {
      callerSignal.throwIfAborted();
      input.signal?.throwIfAborted();
      if (input.command.includes(LEASE_LOCK_PATH)) {
        if (failAcquireOnce && !failAcquireOnce.triggered && isAcquireLockCommand(input.command)) {
          failAcquireOnce.triggered = true;
          return failAcquireOnce.result;
        }
        const res = await runWorkDirLock(input.command, workDir, lockPath);
        if (pause && isAcquireLockCommand(input.command) && res.exitCode === 0) {
          pause.created.resolve();
          await pause.gate.promise;
          callerSignal.throwIfAborted();
        }
        return res;
      }
      return { exitCode: 0, stdout: input.command, stderr: "" };
    },
  });

  try {
    const mkdir1 = { created: deferred(), gate: deferred() };
    gatesToRelease.push(mkdir1.gate.resolve);
    const abortA = new AbortController();
    const abortB = new AbortController();
    const callA = executeGitHubShell(
      { ...READ, command: "gh pr view 1 --repo vercel/internal-agents" },
      cfg,
      {
        abortSignal: abortA.signal,
        sessionId: "session-abort-after-mkdir",
        getConnectToken: async () => "tok-a",
        getSandbox: async () =>
          makeAbortingMkdirSandbox("sbx-abort-after-mkdir", abortA.signal, mkdir1),
      },
    );
    const callB = executeGitHubShell(
      { ...READ, command: "gh pr view 2 --repo vercel/internal-agents" },
      cfg,
      {
        abortSignal: abortB.signal,
        sessionId: "session-abort-after-mkdir",
        getConnectToken: async () => "tok-b",
        getSandbox: async () => makeAbortingMkdirSandbox("sbx-abort-after-mkdir", abortB.signal),
      },
    );

    await mkdir1.created.promise;
    assert.equal(existsSync(lockPath), true);
    abortA.abort(new Error("aborted-after-mkdir"));
    mkdir1.gate.resolve();
    await assert.rejects(callA, /aborted-after-mkdir/u);
    assert.equal((await callB).exitCode, 0);
    assert.equal(existsSync(lockPath), false);

    const mkdir2 = { created: deferred(), gate: deferred() };
    gatesToRelease.push(mkdir2.gate.resolve);
    const abortC = new AbortController();
    const abortD = new AbortController();
    const callC = executeGitHubShell(
      { ...READ, command: "gh pr view 3 --repo vercel/internal-agents" },
      cfg,
      {
        abortSignal: abortC.signal,
        sessionId: "session-abort-after-mkdir-fail",
        getConnectToken: async () => "tok-c",
        getSandbox: async () =>
          makeAbortingMkdirSandbox("sbx-abort-after-mkdir-fail", abortC.signal, mkdir2),
      },
    );
    const callD = executeGitHubShell(
      { ...READ, command: "gh pr view 4 --repo vercel/internal-agents" },
      cfg,
      {
        abortSignal: abortD.signal,
        sessionId: "session-abort-after-mkdir-fail",
        getConnectToken: async () => "tok-d",
        getSandbox: async () =>
          makeAbortingMkdirSandbox("sbx-abort-after-mkdir-fail", abortD.signal, undefined, {
            triggered: false,
            result: { exitCode: 1, stdout: "", stderr: "transient sandbox error" },
          }),
      },
    );
    await mkdir2.created.promise;
    assert.equal(existsSync(lockPath), true);
    abortC.abort(new Error("aborted-after-mkdir-fail"));
    mkdir2.gate.resolve();
    await assert.rejects(callC, /aborted-after-mkdir-fail/u);
    await assert.rejects(callD, /transient sandbox error/u);
    assert.equal(existsSync(lockPath), false);

    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const mkdir3 = { created: deferred(), gate: deferred() };
    gatesToRelease.push(mkdir3.gate.resolve);
    const abortE = new AbortController();
    const abortF = new AbortController();
    const busySandbox: SandboxSession & { readonly name: string } = {
      ...fakeSandbox([], { exitCode: 0, stdout: "", stderr: "" }),
      name: "sbx-abort-then-timeout",
      async run(input) {
        if (input.command.includes(LEASE_LOCK_PATH)) {
          if (isAcquireLockCommand(input.command)) {
            return { exitCode: 75, stdout: "", stderr: "" };
          }
          return await runWorkDirLock(input.command, workDir, lockPath);
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const callE = executeGitHubShell(
      { ...READ, command: "gh pr view 5 --repo vercel/internal-agents" },
      cfg,
      {
        abortSignal: abortE.signal,
        sessionId: "session-abort-then-timeout",
        getConnectToken: async () => "tok-e",
        getSandbox: async () =>
          makeAbortingMkdirSandbox("sbx-abort-then-timeout", abortE.signal, mkdir3),
      },
    );
    const callF = executeGitHubShell(
      { ...READ, command: "gh pr view 6 --repo vercel/internal-agents" },
      cfg,
      {
        abortSignal: abortF.signal,
        sessionId: "session-abort-then-timeout",
        getConnectToken: async () => "tok-f",
        getSandbox: async () => busySandbox,
      },
    );
    const callFRejection = assert.rejects(callF, /still using its credentials/u);
    await mkdir3.created.promise;
    assert.equal(existsSync(lockPath), true);
    abortE.abort(new Error("aborted-before-timeout"));
    mkdir3.gate.resolve();
    await assert.rejects(callE, /aborted-before-timeout/u);
    for (let i = 0; i < 245; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      t.mock.timers.tick(250);
    }
    await callFRejection;
    assert.equal(existsSync(lockPath), false);
  } finally {
    for (const release of gatesToRelease) release();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("isolates different scopes, mutating commands, unnamed sandboxes, prototype names, and active-batch arrivals", async () => {
  const brokerSandboxes: SandboxSession[] = [];
  const brokerRules: Array<Readonly<Record<string, readonly GitHubLeaseRule[]>> | null> = [];
  const sharedBroker: typeof CONFIG.broker = async (sandbox, rules) => {
    brokerSandboxes.push(sandbox);
    brokerRules.push(rules);
  };
  const cfg = { ...CONFIG, broker: sharedBroker };
  const unnamedA = fakeSandbox([], { exitCode: 0, stdout: "1 1 1", stderr: "" });
  const unnamedB = fakeSandbox([], { exitCode: 0, stdout: "1 1 1", stderr: "" });
  const scopedSandbox: SandboxSession & { readonly name: string } = {
    ...fakeSandbox([], { exitCode: 0, stdout: "1 1 1", stderr: "" }),
    name: "sbx-scope-isolation",
  };

  for (const row of [
    {
      sessionId: "session-unnamed-sandboxes",
      first: { ...READ, command: "gh pr view 1 --repo vercel/internal-agents" },
      second: { ...READ, command: "gh pr view 2 --repo vercel/internal-agents" },
      sandboxA: unnamedA,
      sandboxB: unnamedB,
    },
    {
      sessionId: "session-diff-scopes",
      first: { ...READ, command: "gh pr view 1 --repo vercel/internal-agents" },
      second: { ...READ, command: "gh pr view 2 --repo vercel/eve", repository: "vercel/eve" },
      sandboxA: scopedSandbox,
      sandboxB: scopedSandbox,
    },
    {
      sessionId: "session-mutating-git",
      first: { ...READ, command: "git fetch origin" },
      second: { ...READ, command: "git fetch origin" },
      sandboxA: scopedSandbox,
      sandboxB: scopedSandbox,
    },
    {
      sessionId: "session-mutating-gh",
      first: { ...READ, command: "gh pr checkout 1 --repo vercel/internal-agents" },
      second: { ...READ, command: "gh pr view 1 --repo vercel/internal-agents" },
      sandboxA: scopedSandbox,
      sandboxB: scopedSandbox,
    },
    {
      sessionId: "session-prototype-subcommand",
      first: { ...READ, command: "gh pr constructor" },
      second: { ...READ, command: "gh pr view 1 --repo vercel/internal-agents" },
      sandboxA: scopedSandbox,
      sandboxB: scopedSandbox,
    },
  ]) {
    brokerRules.length = 0;
    brokerSandboxes.length = 0;
    await Promise.all([
      executeGitHubShell(row.first, cfg, {
        sessionId: row.sessionId,
        getConnectToken: async () => "tok-a",
        getSandbox: async () => row.sandboxA,
      }),
      executeGitHubShell(row.second, cfg, {
        sessionId: row.sessionId,
        getConnectToken: async () => "tok-b",
        getSandbox: async () => row.sandboxB,
      }),
    ]);
    assert.equal(brokerRules.length, 4, row.sessionId);
    assert.equal(brokerSandboxes[0], row.sandboxA, row.sessionId);
    assert.equal(brokerRules[1], null, row.sessionId);
    assert.equal(brokerSandboxes[2], row.sandboxB, row.sessionId);
    assert.equal(brokerRules[3], null, row.sessionId);
  }

  brokerRules.length = 0;
  const userCfg = {
    connector: "github/citron-compass",
    principalType: "user" as const,
    authorize: () => true,
    broker: sharedBroker,
  };
  await Promise.all([
    executeGitHubShell(
      { ...READ, command: "gh pr view 1 --repo vercel/internal-agents" },
      userCfg,
      {
        auth: {
          authenticator: "slack",
          principalType: "user",
          principalId: "alice",
          attributes: {},
        },
        sessionId: "session-user-diff-auth",
        getToken: async () => ({ token: "user-tok-a" }),
        requireAuth: () => {
          throw new Error("unexpected");
        },
        getSandbox: async () => scopedSandbox,
      },
    ),
    executeGitHubShell(
      { ...READ, command: "gh pr view 2 --repo vercel/internal-agents" },
      userCfg,
      {
        auth: { authenticator: "slack", principalType: "user", principalId: "bob", attributes: {} },
        sessionId: "session-user-diff-auth",
        getToken: async () => ({ token: "user-tok-b" }),
        requireAuth: () => {
          throw new Error("unexpected");
        },
        getSandbox: async () => scopedSandbox,
      },
    ),
  ]);
  assert.equal(brokerRules.length, 4);
  assert.equal(brokerRules[1], null);
  assert.equal(brokerRules[3], null);

  brokerRules.length = 0;
  const firstEntered = deferred();
  const firstGate = deferred();
  const secondSandboxReady = deferred();
  const events: string[] = [];
  const namedSandbox: SandboxSession & { readonly name: string } = {
    ...fakeSandbox([], { exitCode: 0, stdout: "", stderr: "" }),
    name: "sbx-active-queue",
    async run(input) {
      if (input.command.includes(LEASE_LOCK_PATH)) {
        return { exitCode: 0, stdout: "1 1 1", stderr: "" };
      }
      if (input.command.includes("'1'")) {
        events.push("start:1");
        firstEntered.resolve();
        await firstGate.promise;
        events.push("end:1");
        return { exitCode: 0, stdout: "first", stderr: "" };
      }
      events.push("start:2");
      return { exitCode: 0, stdout: "second", stderr: "" };
    },
  };

  const first = executeGitHubShell(
    { ...READ, command: "gh pr view 1 --repo vercel/internal-agents" },
    cfg,
    {
      sessionId: "session-active-queue",
      getConnectToken: async () => "tok-1",
      getSandbox: async () => namedSandbox,
    },
  );
  await firstEntered.promise;

  const second = executeGitHubShell(
    { ...READ, command: "gh pr view 2 --repo vercel/internal-agents" },
    cfg,
    {
      sessionId: "session-active-queue",
      getConnectToken: async () => "tok-2",
      getSandbox: async () => {
        secondSandboxReady.resolve();
        return namedSandbox;
      },
    },
  );
  await secondSandboxReady.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["start:1"]);
  assert.equal(brokerRules.length, 1);

  firstGate.resolve();
  const [firstOut, secondOut] = await Promise.all([first, second]);
  assert.equal(firstOut.stdout, "first");
  assert.equal(secondOut.stdout, "second");
  assert.deepEqual(events, ["start:1", "end:1", "start:2"]);
  assert.equal(brokerRules.length, 4);
  assert.equal(brokerRules[1], null);
  assert.equal(brokerRules[3], null);
});

test("gives each coalesced waiter its own lock wait budget and does not charge time queued behind an earlier batch", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const cfg = { ...CONFIG, broker: async () => {} };
  let lockBusy = false;
  const firstBatchEntered = deferred();
  const firstBatchGate = deferred();
  const queuedSandboxReady = deferred();
  const sandbox: SandboxSession & { readonly name: string } = {
    ...fakeSandbox([], { exitCode: 0, stdout: "", stderr: "" }),
    name: "sbx-wait-budget",
    async run(input) {
      if (input.command.includes(LEASE_LOCK_PATH)) {
        if (isAcquireLockCommand(input.command)) {
          return lockBusy
            ? { exitCode: 75, stdout: "", stderr: "" }
            : { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "1 1 1", stderr: "" };
      }
      if (input.command.includes("'1'")) {
        firstBatchEntered.resolve();
        await firstBatchGate.promise;
        return { exitCode: 0, stdout: "batch-1", stderr: "" };
      }
      return { exitCode: 0, stdout: input.command, stderr: "" };
    },
  };

  const batch1 = executeGitHubShell(
    { ...READ, command: "gh pr view 1 --repo vercel/internal-agents" },
    cfg,
    {
      sessionId: "session-wait-budget",
      getConnectToken: async () => "tok-1",
      getSandbox: async () => sandbox,
    },
  );
  await firstBatchEntered.promise;

  const queued = executeGitHubShell(
    { ...READ, command: "gh pr view 2 --repo vercel/internal-agents" },
    cfg,
    {
      sessionId: "session-wait-budget",
      getConnectToken: async () => "tok-2",
      getSandbox: async () => {
        queuedSandboxReady.resolve();
        return sandbox;
      },
    },
  );
  await queuedSandboxReady.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));

  t.mock.timers.tick(70_000);
  lockBusy = true;
  firstBatchGate.resolve();
  await batch1;

  for (let i = 0; i < 4; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(250);
  }
  lockBusy = false;
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(250);
  assert.equal((await queued).exitCode, 0);

  lockBusy = true;
  const callA = executeGitHubShell(
    { ...READ, command: "gh pr view 3 --repo vercel/internal-agents" },
    cfg,
    {
      sessionId: "session-driver-timeout",
      getConnectToken: async () => "tok-a",
      getSandbox: async () => sandbox,
    },
  );
  const callARejection = assert.rejects(callA, /still using its credentials/u);
  for (let i = 0; i < 120; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(250);
  }

  const callB = executeGitHubShell(
    { ...READ, command: "gh pr view 4 --repo vercel/internal-agents" },
    cfg,
    {
      sessionId: "session-driver-timeout",
      getConnectToken: async () => "tok-b",
      getSandbox: async () => sandbox,
    },
  );
  for (let i = 0; i < 122; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(250);
  }

  await callARejection;
  lockBusy = false;
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(250);
  assert.equal((await callB).exitCode, 0);
});
