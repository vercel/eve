import type { SandboxNetworkPolicy, SandboxSession } from "eve/sandbox";

import type { CredentialPolicyBroker } from "../extension.ts";
import { shellQuote } from "./shell.ts";
import { toolingPaths } from "./tooling.ts";

type NetworkPolicySandboxSession = SandboxSession & {
  setNetworkPolicy(policy: SandboxNetworkPolicy): Promise<void>;
};

/** Options for {@link authenticateGitHub} and {@link authenticateVercel}. */
export interface BrokeredCredentialOptions {
  /** The credential to deliver to the sandbox. */
  readonly token: string;
  /**
   * `firewall` keeps the token outside the sandbox. `command` writes it into
   * git config or the CLI environment for backends without network policies.
   */
  readonly delivery?: "firewall" | "command";
  /** Consumer-owned network-policy merge for hosts and their injected headers. */
  readonly broker?: CredentialPolicyBroker;
}

const headersBySandbox = new WeakMap<SandboxSession, Map<string, Record<string, string>>>();
const policyWrites = new WeakMap<SandboxSession, Promise<void>>();
const environmentWrites = new WeakMap<SandboxSession, Promise<void>>();

/**
 * Makes a GitHub token available to `git` and `gh` in a sandbox.
 * Firewall delivery, the default, injects it as an authorization header for `github.com` and `api.github.com`; `command` delivery writes it into git config and `GH_TOKEN`.
 */
export async function authenticateGitHub(
  sandbox: SandboxSession,
  options: BrokeredCredentialOptions,
): Promise<void> {
  const authorization = `Basic ${Buffer.from(`x-access-token:${options.token}`).toString("base64")}`;
  if (options.delivery === "command") {
    const configured = await sandbox.run({
      command: `git config --global http.https://github.com/.extraheader ${shellQuote(`Authorization: ${authorization}`)}`,
    });
    if (configured.exitCode !== 0) {
      throw new Error(`Failed to configure GitHub authentication for git: ${configured.stderr}`);
    }
    await writeToolEnvironment(sandbox, "GH_TOKEN", options.token);
    return;
  }
  await brokerRules(
    sandbox,
    {
      "github.com": { authorization },
      "api.github.com": { authorization },
    },
    options.broker,
  );
}

/**
 * Makes a Vercel token available to the Vercel CLI in a sandbox.
 * Firewall delivery, the default, injects it as a bearer authorization header for `vercel.com` and `api.vercel.com`; `command` delivery writes it into `VERCEL_TOKEN`.
 */
export async function authenticateVercel(
  sandbox: SandboxSession,
  options: BrokeredCredentialOptions,
): Promise<void> {
  if (options.delivery === "command") {
    await writeToolEnvironment(sandbox, "VERCEL_TOKEN", options.token);
    return;
  }
  const headers = { authorization: `Bearer ${options.token}` };
  await brokerRules(sandbox, { "api.vercel.com": headers, "vercel.com": headers }, options.broker);
}

async function brokerRules(
  sandbox: SandboxSession,
  rules: Record<string, Record<string, string>>,
  broker: CredentialPolicyBroker | undefined,
): Promise<void> {
  if (broker !== undefined) {
    await broker(sandbox, rules);
    return;
  }
  if (!hasMutableNetworkPolicy(sandbox)) {
    throw new Error(
      'eve-code firewall credential delivery requires a sandbox provider with mutable network policy (setNetworkPolicy). Use delivery: "command" or pass a broker callback.',
    );
  }

  const byHost = headersBySandbox.get(sandbox) ?? new Map<string, Record<string, string>>();
  headersBySandbox.set(sandbox, byHost);
  for (const [host, headers] of Object.entries(rules)) {
    byHost.set(host, { ...byHost.get(host), ...headers });
  }
  await serialize(policyWrites, sandbox, async () => {
    const allow: Record<string, { transform: { headers: Record<string, string> }[] }[]> = {
      "*": [],
    };
    for (const [host, headers] of byHost) {
      allow[host] = [{ transform: [{ headers }] }];
    }
    await sandbox.setNetworkPolicy({ allow });
  });
}

async function writeToolEnvironment(
  sandbox: SandboxSession,
  name: "GH_TOKEN" | "VERCEL_TOKEN",
  value: string,
): Promise<void> {
  await serialize(environmentWrites, sandbox, async () => {
    const path = toolingPaths(sandbox).env;
    const existing = (await sandbox.readTextFile({ path })) ?? "";
    const lines = existing
      .split("\n")
      .filter((line) => line.length > 0 && !line.startsWith(`export ${name}=`));
    lines.push(`export ${name}=${shellQuote(value)}`);
    await sandbox.writeTextFile({ path, content: `${lines.join("\n")}\n` });
    const secured = await sandbox.run({ command: `chmod 600 ${shellQuote(path)}` });
    if (secured.exitCode !== 0) {
      throw new Error(`Failed to secure eve-code CLI environment: ${secured.stderr}`);
    }
  });
}

async function serialize(
  writes: WeakMap<SandboxSession, Promise<void>>,
  sandbox: SandboxSession,
  task: () => Promise<void>,
): Promise<void> {
  const pending = (writes.get(sandbox) ?? Promise.resolve()).then(task);
  writes.set(sandbox, pending);
  try {
    await pending;
  } finally {
    if (writes.get(sandbox) === pending) writes.delete(sandbox);
  }
}

function hasMutableNetworkPolicy(sandbox: SandboxSession): sandbox is NetworkPolicySandboxSession {
  return "setNetworkPolicy" in sandbox;
}
