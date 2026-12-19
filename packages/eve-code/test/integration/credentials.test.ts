import assert from "node:assert/strict";
import test from "node:test";

import type { SandboxNetworkPolicy, SandboxSession } from "eve/sandbox";

type NetworkPolicySandboxSession = SandboxSession & {
  setNetworkPolicy(policy: SandboxNetworkPolicy): Promise<void>;
};

import { authenticateGitHub, authenticateVercel } from "../../extension/lib/credentials.ts";

test("default firewall authentication merges GitHub and Vercel hosts", async () => {
  const policies: unknown[] = [];
  const sandbox = fakeSandbox({ setPolicy: (policy) => policies.push(policy) });

  await authenticateGitHub(sandbox, { token: "github-token" });
  await authenticateVercel(sandbox, { token: "vercel-token" });

  const final = policies.at(-1) as { allow: Record<string, unknown> };
  assert.deepEqual(Object.keys(final.allow).sort(), [
    "*",
    "api.github.com",
    "api.vercel.com",
    "github.com",
    "vercel.com",
  ]);
  assert.deepEqual(final.allow["api.vercel.com"], [
    { transform: [{ headers: { authorization: "Bearer vercel-token" } }] },
  ]);
});

test("custom broker receives complete rules for each credential", async () => {
  const received: Record<string, Record<string, string>>[] = [];
  const sandbox = fakeSandbox({});
  const broker = async (
    _sandbox: SandboxSession,
    rules: Record<string, Record<string, string>>,
  ) => {
    received.push(rules);
  };

  await authenticateGitHub(sandbox, { token: "github-token", broker });
  await authenticateVercel(sandbox, { token: "vercel-token", broker });

  assert.deepEqual(Object.keys(received[0] ?? {}).sort(), ["api.github.com", "github.com"]);
  assert.deepEqual(Object.keys(received[1] ?? {}).sort(), ["api.vercel.com", "vercel.com"]);
});

test("firewall delivery fails precisely without mutable network policy", async () => {
  const sandbox = fakeSandbox({});

  assert.equal("setNetworkPolicy" in sandbox, false);

  for (const authenticate of [authenticateGitHub, authenticateVercel]) {
    await assert.rejects(
      authenticate(sandbox, { token: "token" }),
      /requires a sandbox provider with mutable network policy \(setNetworkPolicy\)\. Use delivery: "command" or pass a broker callback\./u,
    );
  }
});

test("command delivery configures git and writes both CLI tokens", async () => {
  const commands: string[] = [];
  const writes = new Map<string, string>();
  const sandbox = fakeSandbox({ commands, writes });

  await authenticateGitHub(sandbox, { token: "github-token", delivery: "command" });
  await authenticateVercel(sandbox, { token: "vercel-token", delivery: "command" });

  assert.match(commands[0] ?? "", /git config --global.*extraheader/u);
  const environment = writes.get("/workspace/.eve-code/env") ?? "";
  assert.ok(environment.includes("export GH_TOKEN='github-token'"));
  assert.ok(environment.includes("export VERCEL_TOKEN='vercel-token'"));
});

test("authenticateGitHub supports GitHub Enterprise Server and *.ghe.com hosts in command and firewall modes", async () => {
  const commands: string[] = [];
  const writes = new Map<string, string>();
  const commandSandbox = fakeSandbox({ commands, writes });

  await authenticateGitHub(commandSandbox, {
    delivery: "command",
    host: "github.acme.internal",
    token: "ghes-tok",
  });

  assert.match(commands[0] ?? "", /http\.https:\/\/github\.acme\.internal\/\.extraheader/u);
  const environment = writes.get("/workspace/.eve-code/env") ?? "";
  assert.ok(environment.includes("export GH_TOKEN='ghes-tok'"));
  assert.ok(environment.includes("export GH_HOST='github.acme.internal'"));
  assert.ok(environment.includes("export GH_ENTERPRISE_TOKEN='ghes-tok'"));

  const ghesRules: Record<string, Record<string, string>>[] = [];
  await authenticateGitHub(fakeSandbox({}), {
    broker: async (_sandbox, rules) => {
      ghesRules.push(rules);
    },
    host: "github.acme.internal",
    token: "ghes-tok",
  });
  assert.deepEqual(Object.keys(ghesRules[0] ?? {}), ["github.acme.internal"]);

  const drRules: Record<string, Record<string, string>>[] = [];
  await authenticateGitHub(fakeSandbox({}), {
    broker: async (_sandbox, rules) => {
      drRules.push(rules);
    },
    host: "acme.ghe.com",
    token: "dr-tok",
  });
  assert.deepEqual(Object.keys(drRules[0] ?? {}).sort(), ["acme.ghe.com", "api.acme.ghe.com"]);
});

function fakeSandbox(input: {
  commands?: string[];
  writes?: Map<string, string>;
  setPolicy?: (policy: unknown) => void;
}): SandboxSession {
  const writes = input.writes ?? new Map<string, string>();
  const sandbox: Pick<SandboxSession, "resolvePath" | "readTextFile" | "writeTextFile" | "run"> &
    Partial<Pick<NetworkPolicySandboxSession, "setNetworkPolicy">> = {
    resolvePath(path: string) {
      return `/workspace/${path}`.replace(/\/$/u, "");
    },
    async readTextFile({ path }: { path: string }) {
      return writes.get(path) ?? null;
    },
    async writeTextFile({ path, content }: { path: string; content: string }) {
      writes.set(path, content);
    },
    async run({ command }: { command: string }) {
      input.commands?.push(command);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  if (input.setPolicy !== undefined) {
    sandbox.setNetworkPolicy = async (policy) => input.setPolicy?.(policy);
  }
  return sandbox as SandboxSession;
}
