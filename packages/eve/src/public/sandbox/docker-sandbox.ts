import type { SandboxIdleTimeoutOption } from "#sandbox/provider.js";
import type { SandboxSession } from "#shared/sandbox-session.js";
import type {
  SandboxNetworkOptions,
  SandboxNetworkPolicy,
} from "#shared/sandbox-network-policy.js";

/** Image pull behavior for Docker sandbox environments. */
export type DockerSandboxPullPolicy = "if-not-present" | "always" | "never";

/** Coarse-grained egress policy for one live Docker sandbox. */
export type DockerSandboxNetworkPolicy = Extract<SandboxNetworkPolicy, "allow-all" | "deny-all">;

/** Live sandbox capabilities exposed by a Docker environment. */
export interface DockerSandboxSession extends SandboxSession {
  /** Applies a coarse egress policy to the live container. */
  setNetworkPolicy(policy: DockerSandboxNetworkPolicy): Promise<void>;
}

/** Options shared by every sandbox created from one Docker environment. */
export interface DockerSandboxEnvironmentOptions extends SandboxIdleTimeoutOption {
  /** Base container image. Defaults to eve's published sandbox image. */
  readonly image?: string;
  /** Environment variables baked into template builds and live containers. */
  readonly env?: Readonly<Record<string, string>>;
  /** Base image pull behavior. @default "if-not-present" */
  readonly pullPolicy?: DockerSandboxPullPolicy;
  /** OCI container runtime passed to `docker run --runtime` (for example `"runsc"` for gVisor). */
  readonly runtime?: string;
  /** Container memory limit passed to `docker run --memory` (for example `"512m"` or `"2g"`). */
  readonly memory?: string;
  /** Container CPU limit passed to `docker run --cpus` (for example `1` or `0.5`). */
  readonly cpus?: number;
  /** Container PID limit passed to `docker run --pids-limit` (for example `256`). */
  readonly pidsLimit?: number;
  /** Idempotent setup captured in the prepared image. */
  readonly prepare?: (sandbox: DockerSandboxSession) => Promise<void> | void;
}

/** Options applied when eve creates one live Docker sandbox. */
export interface DockerSandboxRuntimeOptions extends SandboxNetworkOptions {
  /** Initial network policy for this container. @default "allow-all" */
  readonly networkPolicy?: DockerSandboxNetworkPolicy;
}
