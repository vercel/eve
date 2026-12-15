import type { InstrumentationChannel } from "#shared/instrumentation-channel.js";
import type { SessionAuthContext } from "#channel/types.js";
import type {
  AgentReasoningDefinition,
  AgentStaticModelDefinition,
} from "#definitions/authoring/agent.js";

import { assertGitRef, assertRepositoryPart } from "../identifiers.js";

/** Principal and channel that requested a deployed source modification. */
export interface SelfModificationAuthorizationContext {
  readonly channel: InstrumentationChannel;
  readonly principal: SessionAuthContext | null;
}

/** Decides whether a principal may use deployed self-modification. */
export type SelfModificationAuthorization = (
  context: SelfModificationAuthorizationContext,
) => boolean | Promise<boolean>;

/** A GitHub repository identified by its owner and name. */
export interface GitHubRepository {
  readonly owner: string;
  readonly repo: string;
}

/**
 * What a requested GitHub credential is for: `checkout` to clone the source repository into the
 * sandbox, or `publish` to publish the change as a draft pull request.
 */
export type GitHubCredentialCapability = "checkout" | "publish";

/**
 * What eve passes to {@link GitHubCredentialProvider.resolve}: the repository and the
 * capability the token must grant.
 */
export interface GitHubCredentialRequest {
  readonly capability: GitHubCredentialCapability;
  readonly repository: GitHubRepository;
}

/** Application-supplied GitHub credentials for deployed self-modification. */
export interface GitHubCredentialProvider {
  resolve(request: GitHubCredentialRequest): Promise<string>;
}

/** Values accepted by the `eve/extensions/self-modification/remote` extension mount. */
export interface DeployedSelfModificationConfig {
  readonly source: {
    readonly git: {
      /** GitHub repository in github.com/owner/repository form. */
      readonly repository: string;
      /** Application directory relative to the repository root. */
      readonly directory: string;
    };
  };
  readonly target: { readonly branch: string };
  /** Fail-closed policy for principals that may create draft proposals. */
  readonly authorize: SelfModificationAuthorization;
  readonly credentials?:
    | GitHubCredentialProvider
    | {
        /**
         * Reads `EVE_SELF_MODIFICATION_GITHUB_TOKEN` from the trusted deployment
         * environment; never injects it into the sandbox.
         */
        readonly pat: true;
      };
  /** Model used by the deployed self-modification subagent; defaults to the parent model. */
  readonly model?: AgentStaticModelDefinition;
  readonly reasoning?: AgentReasoningDefinition;
}

export interface ResolvedDeployedSelfModificationConfig {
  readonly authorize: SelfModificationAuthorization;
  readonly credentials: ResolvedGitHubCredentials;
  readonly directory: string;
  readonly repository: GitHubRepository;
  readonly targetBranch: string;
}

export type ResolvedGitHubCredentials =
  | { readonly kind: "pat" }
  | { readonly kind: "provider"; readonly provider: GitHubCredentialProvider };

export function resolveDeployedSelfModificationConfig(
  config: DeployedSelfModificationConfig,
): ResolvedDeployedSelfModificationConfig {
  if (!isRecord(config)) {
    throw new Error("Deployed self-modification configuration must be an object.");
  }
  const { source, target, authorize, credentials } = config;
  if (source === undefined || target === undefined || authorize === undefined) {
    throw new Error(
      "Deployed self-modification requires source, target, and authorization configuration.",
    );
  }
  if (!isRecord(source)) throw new Error("Deployed self-modification source must be an object.");
  if (!isRecord(source.git)) {
    throw new Error("Deployed self-modification source.git must be an object.");
  }
  if (!isRecord(target)) throw new Error("Deployed self-modification target must be an object.");
  if (typeof authorize !== "function") {
    throw new Error("Deployed self-modification authorize must be a function.");
  }

  const { git } = source;
  if (typeof git.repository !== "string" || typeof git.directory !== "string") {
    throw new Error(
      "Deployed self-modification source.git.repository and source.git.directory must be strings.",
    );
  }
  if (typeof target.branch !== "string") {
    throw new Error("Deployed self-modification target.branch must be a string.");
  }
  return {
    authorize: authorize as SelfModificationAuthorization,
    credentials: parseCredentials(credentials),
    directory: parseDirectory(git.directory),
    repository: parseGitHubRepository(git.repository),
    targetBranch: parseBranch(target.branch),
  };
}

function parseCredentials(value: unknown): ResolvedGitHubCredentials {
  if (!isRecord(value)) {
    throw new Error(
      "Deployed self-modification credentials must explicitly configure a credential provider or `{ pat: true }`.",
    );
  }
  const hasProvider = value.resolve !== undefined;
  const hasPat = value.pat !== undefined;
  if (hasProvider && hasPat) {
    throw new Error(
      "Deployed self-modification credentials must configure either a credential provider or pat, not both.",
    );
  }
  if (hasPat) {
    if (value.pat !== true) {
      throw new Error("Deployed self-modification credentials.pat must be true.");
    }
    return { kind: "pat" };
  }
  if (!isGitHubCredentialProvider(value)) {
    throw new Error(
      "Deployed self-modification credentials must be an object with a resolve function.",
    );
  }
  return { kind: "provider", provider: value };
}

function isGitHubCredentialProvider(value: unknown): value is GitHubCredentialProvider {
  return isRecord(value) && typeof value.resolve === "function";
}

function parseGitHubRepository(repository: string): GitHubRepository {
  const match = /^github\.com\/([^/]+)\/([^/]+)$/u.exec(repository);
  if (match?.[1] === undefined || match[2] === undefined) {
    throw new Error(
      "Deployed self-modification source.git.repository must use github.com/owner/repo form.",
    );
  }
  assertRepositoryPart(match[1], "repository owner");
  assertRepositoryPart(match[2], "repository name");
  return { owner: match[1], repo: match[2] };
}

function parseDirectory(directory: string): string {
  if (
    directory !== "." &&
    (directory.length === 0 ||
      directory.startsWith("/") ||
      directory.includes("\\") ||
      directory.split("/").some((part) => part === "" || part === "." || part === ".."))
  ) {
    throw new Error(
      "Deployed self-modification source.git.directory must be a safe repository-relative path.",
    );
  }
  return directory;
}

function parseBranch(branch: string): string {
  assertGitRef(branch, "target branch");
  if (branch.startsWith("refs/")) {
    throw new Error(
      "Deployed self-modification target.branch must be a branch name, not a full Git ref.",
    );
  }
  return branch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
