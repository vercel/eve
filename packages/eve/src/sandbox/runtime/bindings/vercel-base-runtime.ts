import { createVercelTimeout } from "#sandbox/runtime/bindings/vercel-timeout.js";
import { buildDockerBaseSetupScript } from "#sandbox/runtime/bindings/docker-base-setup.js";
import type { VercelSandboxCreateParams } from "#sandbox/runtime/bindings/vercel-create-sdk.js";
import type {
  VercelCreateOptions,
  VercelSandbox,
} from "#sandbox/runtime/bindings/vercel-sdk-types.js";
import type { VercelSandboxNetworkPolicyOptions } from "#sandbox/contracts/vercel-sandbox.js";
import {
  isSandboxNetworkPolicy,
  type SandboxNetworkPolicy,
} from "#shared/sandbox-network-policy.js";

export async function ensureVercelSandboxBaseRuntime(sandbox: VercelSandbox): Promise<void> {
  const timeout = createVercelTimeout(sandbox);
  try {
    await timeout.run(() =>
      runSandboxInitializationStep(sandbox, {
        failureMessage: "Failed to initialize Vercel sandbox base runtime.",
        script: buildDockerBaseSetupScript(),
      }),
    );
  } finally {
    await timeout.close();
  }
}

export async function applyInitialVercelNetworkPolicy(
  sandbox: VercelSandbox,
  networkPolicy: VercelCreateOptions["networkPolicy"],
): Promise<void> {
  if (networkPolicy !== undefined) {
    await sandbox.update({ networkPolicy });
  }
}

export function withBaseSetupNetworkPolicy(
  createOptions: VercelSandboxCreateParams,
): VercelSandboxCreateParams {
  return { ...createOptions, networkPolicy: "allow-all" };
}

export function createVercelNetworkPolicySetter(
  sandbox: VercelSandbox,
): (policy: SandboxNetworkPolicy, options?: VercelSandboxNetworkPolicyOptions) => Promise<void> {
  return async (policy, options) => {
    const networkPolicy = toVercelNetworkPolicy(policy);
    if (options?.persist === false) {
      await sandbox.updateNetworkPolicy(networkPolicy);
      return;
    }
    await sandbox.update({ networkPolicy });
  };
}

export function toVercelNetworkPolicy(
  policy: SandboxNetworkPolicy,
): NonNullable<VercelCreateOptions["networkPolicy"]> {
  return policy as NonNullable<VercelCreateOptions["networkPolicy"]>;
}

export function fromVercelNetworkPolicy(
  policy: VercelCreateOptions["networkPolicy"],
): SandboxNetworkPolicy | undefined {
  return isSandboxNetworkPolicy(policy) ? policy : undefined;
}

export function readVercelSandboxNetworkPolicy(
  sandbox: VercelSandbox,
): SandboxNetworkPolicy | undefined {
  const sessionPolicy =
    typeof sandbox.currentSession === "function"
      ? sandbox.currentSession()?.networkPolicy
      : undefined;
  return fromVercelNetworkPolicy(sessionPolicy ?? sandbox.networkPolicy);
}

async function runSandboxInitializationStep(
  sandbox: VercelSandbox,
  input: { readonly failureMessage: string; readonly script: string },
): Promise<void> {
  const result = await runInitializationCommand(sandbox, input.script);
  if (result === null) {
    return;
  }

  const sudoResult = await runInitializationCommandWithSudo(sandbox, input.script);
  if (sudoResult === null) {
    return;
  }

  const output = [result, sudoResult].filter(Boolean).join("\n");
  throw new Error(`${input.failureMessage}${output ? `\n${output}` : ""}`);
}

async function runInitializationCommand(
  sandbox: VercelSandbox,
  script: string,
): Promise<string | null> {
  return await readInitializationFailure(
    await sandbox.runCommand({
      args: ["-lc", script],
      cmd: "bash",
    }),
  );
}

async function runInitializationCommandWithSudo(
  sandbox: VercelSandbox,
  script: string,
): Promise<string | null> {
  return await readInitializationFailure(
    await sandbox.runCommand({
      args: ["-n", "bash", "-lc", script],
      cmd: "sudo",
    }),
  );
}

async function readInitializationFailure(
  result: Awaited<ReturnType<VercelSandbox["runCommand"]>>,
): Promise<string | null> {
  if (result.exitCode === 0) {
    return null;
  }

  const stdout = await result.stdout();
  const stderr = await result.stderr();
  return [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
}
