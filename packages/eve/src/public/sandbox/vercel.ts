import type { SandboxNetworkPolicy } from "#shared/sandbox-network-policy.js";
import type { SandboxSession } from "#shared/sandbox-session.js";

/** Options for updating a Vercel Sandbox's live network policy. */
export interface VercelSandboxNetworkPolicyOptions {
  /**
   * Whether to save the policy as the sandbox's stored default for future
   * resumes after an idle stop.
   *
   * Defaults to `true`, updating both the running VM and the stored sandbox
   * default. Pass `false` for short-lived credential leases so only the
   * currently running VM is updated, skipping the persistent sandbox update
   * and leaving the stored default unchanged when the sandbox stops and
   * resumes.
   */
  readonly persist?: boolean;
}

/** Live sandbox capabilities exposed by a Vercel environment. */
export interface VercelSandboxSession extends SandboxSession {
  /** Name of the live Vercel Sandbox (stable across stop/resume for the session). */
  readonly name: string;
  /** Applies a firewall policy to the live Vercel Sandbox. */
  setNetworkPolicy(
    policy: SandboxNetworkPolicy,
    options?: VercelSandboxNetworkPolicyOptions,
  ): Promise<void>;
}

export {
  VercelSandbox,
  type VercelSandboxEnvironmentOptions,
  type VercelSandboxRuntimeOptions,
} from "#platform/vercel/sandbox/provider.js";
export type {
  VercelSandboxCreateOptions,
  VercelSandboxMount,
  VercelSandboxMountMode,
  VercelSandboxMounts,
} from "#public/sandbox/vercel-sandbox.js";
export { VERCEL_EVE_GIT_SANDBOX_IMAGE } from "#execution/sandbox/bindings/eve-image.js";
