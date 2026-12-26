import type {
  SandboxNetworkOptions,
  SandboxNetworkPolicy,
} from "#shared/sandbox-network-policy.js";
import type { SandboxPortUrlOptions, SandboxSession } from "#shared/sandbox-session.js";

/**
 * Options accepted by Vercel sandbox environment constructors. Forwarded to Vercel
 * Sandbox creation for every fresh sandbox the framework creates
 * (template during preparation, session at first creation).
 * Skipped on resume (`Sandbox.get`) since no create happens there.
 *
 * Fresh templates receive `networkPolicy` after framework-owned base setup,
 * before authored environment preparation runs. Session sandboxes receive
 * it at creation time, including when no template snapshot is used. Base
 * setup only checks local runtime paths and does not need network access.
 * Reopening a session keeps its live policy, including changes made through
 * `setNetworkPolicy()`.
 *
 * Framework-injected fields (`name`, `onResume`, `persistent`, `signal`)
 * are excluded: the framework owns those and overrides any
 * author-supplied values.
 *
 * `runtime` is excluded: when `image` is not supplied, eve defaults to its
 * published `vcr.vercel.com/vercel/eve/base` image, pinned to the tag the
 * installed eve release ships with or `EVE_SANDBOX_IMAGE_TAG`. Both are
 * mutually exclusive with a stock runtime.
 *
 * `image` is honored for fresh templates and template-less sessions. A
 * snapshot `source` takes precedence because the Vercel SDK makes it mutually
 * exclusive with `image`.
 *
 * `source` is honored only on the template creation during preparation, so
 * an author-supplied snapshot, git revision, or tarball becomes the
 * base layer for the template. Framework setup, preparation, and seed
 * files all run on top, and the resulting
 * framework-owned snapshot is what every later session derives from,
 * so `source` is stripped from the session-create path. eve does not
 * detect external snapshot changes; to pick up a rebuilt external
 * snapshot, force a template rebuild (e.g. by changing the sandbox
 * definition so its template key changes).
 */
export type VercelSandboxCreateOptions = SandboxNetworkOptions & {
  readonly [key: `__${string}`]: unknown;
  readonly token?: string;
  readonly teamId?: string;
  readonly projectId?: string;
  readonly fetch?: typeof fetch;
  readonly ports?: number[];
  readonly timeout?: number;
  readonly resources?: { vcpus: number };
  readonly env?: Record<string, string>;
  readonly tags?: Record<string, string>;
  readonly region?: string;
  readonly failoverRegions?: string[];
  readonly snapshotExpiration?: number;
  readonly keepLastSnapshots?: { count: number; expiration?: number; deleteEvicted?: boolean };
  /**
   * Vercel-managed credentials that the Sandbox proxy adds to outbound
   * requests. `npm: true` lets the sandbox install the team's private npm
   * packages. The network policy must allow the npm registries, at creation
   * and in every `setNetworkPolicy()` call.
   */
  readonly credentials?: { readonly npm?: true };
} & (
    | {
        image?: string;
        source?:
          | {
              type: "git";
              url: string;
              username?: never;
              password?: never;
              depth?: number;
              revision?: string;
            }
          | {
              type: "git";
              url: string;
              username: string;
              password: string;
              depth?: number;
              revision?: string;
            }
          | { type: "tarball"; url: string };
      }
    | { image?: never; source: { type: "snapshot"; snapshotId: string } }
  );

/** Access mode for a Drive mounted into a Vercel Sandbox. */
export type VercelSandboxMountMode = "read-write" | "snapshot";

/**
 * A Drive mounted at one absolute path in a Vercel Sandbox: a `Drive` from
 * `@vercel/sandbox`, mounted read-write, or a `{ drive, mode }` reference to
 * a Drive by name, such as the one `drive.snapshot()` returns.
 */
export type VercelSandboxMount =
  | { readonly name: string }
  | { readonly drive: string; readonly mode: "read-write"; readonly snapshot?: never }
  | { readonly drive: string; readonly mode: "snapshot"; readonly snapshot?: string };

/** Drive mounts keyed by absolute sandbox path. */
export type VercelSandboxMounts = Readonly<Record<string, VercelSandboxMount>>;

/** Options accepted when creating one live Vercel sandbox from an environment. */
export type VercelSandboxRuntimeOptions = Omit<
  VercelSandboxCreateOptions,
  "fetch" | "image" | "projectId" | "source" | "tags" | "teamId" | "token"
> &
  SandboxNetworkOptions & { readonly mounts?: VercelSandboxMounts };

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
  /** Exposed port numbers configured on the live Vercel Sandbox. */
  readonly ports: readonly number[];
  /** Returns the firewall policy currently in force on the live Vercel Sandbox, when configured. */
  getNetworkPolicy(): Promise<SandboxNetworkPolicy | undefined>;
  /** Resolves the public URL for an exposed port on the live Vercel Sandbox. */
  getPortUrl(options: SandboxPortUrlOptions): string;
  /** Applies a firewall policy to the live Vercel Sandbox. */
  setNetworkPolicy(
    policy: SandboxNetworkPolicy,
    options?: VercelSandboxNetworkPolicyOptions,
  ): Promise<void>;
}
