import type {
  ResolvedOidcAuthStrategy,
  RouteStrategyAuthenticationResult,
} from "#channel/auth/types.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { DevelopmentModelCredential } from "#internal/model-auth/development-broker-protocol.js";
import { isPlatformDeclaration, type PlatformDeclaration } from "#platform/declaration.js";
import { createLifetime, type Lifetime } from "#runtime/lifetime.js";
import type { VercelSandbox } from "#platform/vercel/sandbox/provider.js";
import type { WorkspaceAgentTransport } from "#public/definitions/workspace-agent.js";
import type { MemoryDocumentBackend } from "#public/memory/file/backend.js";
import type { ScheduleProvider } from "#public/schedules/subscription.js";
import type { SandboxEnvironment } from "#shared/sandbox-environment.js";
import type { SandboxSession } from "#shared/sandbox-session.js";
import type { SpanProcessor } from "#tracing/eve/otel-configuration.js";

/** The kind of a deployment, as eve uses it to choose defaults. */
export type DeploymentEnvironment = "development" | "preview" | "production";

/** The source facts of a deployment that eve reports in its info route. */
export interface DeploymentRevision {
  /** The time of the deployment, as an ISO 8601 string. */
  readonly deployedAt: string | undefined;
  /** The Git branch that the deployment builds. */
  readonly gitBranch: string | undefined;
  /** The Git commit SHA that the deployment builds. */
  readonly gitSha: string | undefined;
}

/** The place of a deployment, which keys state that its deployments share, such as memory. */
export interface DeploymentScope {
  /** The name of the platform, for example `"cloudflare"`. */
  readonly platform: string;
  /** The ID of the project or the application on the platform. */
  readonly id: string;
  /** The environment of the deployment, for example `"production"`. */
  readonly environment: string;
  /** A finer part of the environment, such as a branch, or `null` when there is none. */
  readonly variant: string | null;
}

export interface Deployment {
  environment(): DeploymentEnvironment | undefined;
  deploymentId(): string | undefined;
  host(): string | undefined;
  scope(): DeploymentScope | undefined;
  invocationData?(): Readonly<Record<string, string>>;
  revision?(): DeploymentRevision | undefined;
}

export interface AuthoredSchedule {
  readonly name: string;
  readonly cron: string;
  readonly timezone?: string;
}

export interface Triggers {
  readonly schedules: ScheduleProvider;
  register?(schedules: readonly AuthoredSchedule[]): void | Promise<void>;
}

type HostedSandboxEnvironment = (typeof VercelSandbox)["environment"];

/** Tells eve where untrusted code runs: the hosted sandbox of the platform. */
export interface Compute {
  /** The name of the sandbox provider. It cannot be a name of a built-in provider. */
  readonly name: string;
  /**
   * Whether `DefaultSandbox` selects this sandbox when the agent selects none. The default is
   * `true`.
   */
  readonly selectByDefault?: boolean;
  /**
   * Whether the sandbox can change the credentials of its outbound requests. The default is
   * `false`.
   */
  readonly credentialTransforms?: boolean;
  /**
   * Whether the platform stops idle sandboxes itself, so eve does not stop them. The default is
   * `false`.
   */
  readonly platformStopsSandboxes?: boolean;
  readonly defaultEnvironment?: SandboxEnvironment<never, SandboxSession>;
  environment(
    ...options: Parameters<HostedSandboxEnvironment>
  ): ReturnType<HostedSandboxEnvironment>;
}

export interface Storage {
  readonly documents?: MemoryDocumentBackend;
}

/** The claims of a verified OIDC token. */
export interface OidcClaims {
  /** The issuer of the token. */
  readonly iss?: string | undefined;
  /** The subject of the token. */
  readonly sub?: string | undefined;
  /** The audience of the token. */
  readonly aud?: string | readonly string[] | undefined;
  /** The ID of the token. */
  readonly jti?: string | undefined;
  /** The time, in seconds, before which the token is not valid. */
  readonly nbf?: number | undefined;
  /** The time, in seconds, when the token expires. */
  readonly exp?: number | undefined;
  /** The time, in seconds, when the issuer made the token. */
  readonly iat?: number | undefined;
  /** The other claims of the token. */
  readonly [claim: string]: unknown;
}

/** The OIDC caller that route auth gives to {@link Identity.verifyOidcCaller}. */
export interface OidcCallerInput {
  /** The issuer that verified the token. */
  readonly issuer: string;
  /** The claims of the verified token. */
  readonly payload: OidcClaims;
  /** The OIDC strategy of the route. */
  readonly strategy: ResolvedOidcAuthStrategy;
}

/**
 * The verdict of {@link Identity.verifyOidcCaller}: accept the caller, refuse it, or let route
 * auth continue with its claim matchers.
 */
export type OidcCallerVerdict =
  | Extract<RouteStrategyAuthenticationResult, { kind: "authenticated" | "caller-not-allowed" }>
  | { readonly kind: "continue"; readonly currentProject: boolean; readonly runtime: boolean };

export interface Identity {
  verifyOidcCaller?(input: OidcCallerInput): OidcCallerVerdict;
}

const DEVELOPMENT_IDENTITY = Symbol("eve.development-identity");

export interface DevelopmentIdentity {
  caller(caller: SessionAuthContext): boolean;
  scope<T>(
    input: { readonly appRoot: string; readonly request: Request },
    run: () => Promise<T>,
  ): Promise<T>;
}

export function withDevelopmentIdentity<T extends Identity>(
  identity: T,
  development: DevelopmentIdentity,
): T {
  return Object.assign(identity, { [DEVELOPMENT_IDENTITY]: development });
}

export function developmentIdentity(identity: Identity): DevelopmentIdentity | undefined {
  return (identity as { readonly [DEVELOPMENT_IDENTITY]?: DevelopmentIdentity })[
    DEVELOPMENT_IDENTITY
  ];
}

export interface Network {
  self?(url: string, isTrustedOrigin: (url: URL) => boolean): Readonly<Record<string, string>>;
  peer?(routePath: string): WorkspaceAgentTransport | undefined;
  token?(): Promise<string>;
  fetchUntrusted?(request: Request): Promise<Response>;
}

export interface Telemetry {
  readonly sessionAttribute?: string;
  spanProcessor?(): SpanProcessor;
}

export interface BuildPrewarm {
  readonly compute: Compute;
  failure?(providerName: string, error: unknown): Error | undefined;
}

export interface Build {
  readonly prewarm?: BuildPrewarm;
  readonly schedules?: {
    readonly kind?: string;
    readonly authored?: boolean;
  };
  readonly entry?: string;
  readonly conditions?: readonly string[];
  readonly outputDirectory?: string;
}

const PLATFORM_OUTPUT = Symbol("eve.platform-output");

export function withPlatformOutput<T extends Build>(build: T, platformOutput: () => boolean): T {
  return Object.assign(build, { [PLATFORM_OUTPUT]: platformOutput });
}

export function usesPlatformOutput(build: Build): boolean {
  return (build as { readonly [PLATFORM_OUTPUT]?: () => boolean })[PLATFORM_OUTPUT]?.() === true;
}

export interface ModelCredentials {
  resolve(rejectedToken?: string): Promise<DevelopmentModelCredential>;
}

interface MadeEntities {
  readonly deployment: Deployment;
  readonly triggers: Triggers | undefined;
  readonly compute: Compute | undefined;
  readonly storage: Storage;
  readonly identity: Identity;
  readonly network: Network;
  readonly telemetry: Telemetry;
  readonly models: ModelCredentials | undefined;
}

export interface Entities extends MadeEntities {
  readonly build: Build;
}

export interface PlatformApp {
  readonly platform: Entities;
  readonly lifetime: Lifetime;
}

type EntityName = keyof MadeEntities;

const ENTITY_NAMES = [
  "deployment",
  "triggers",
  "compute",
  "storage",
  "identity",
  "network",
  "telemetry",
  "models",
] as const satisfies readonly EntityName[];

const DEFAULT_ENTITIES: { readonly [Name in EntityName]: () => MadeEntities[Name] } = {
  deployment: () => {
    throw new Error("A platform declaration must give `deployment`.");
  },
  triggers: () => undefined,
  compute: () => undefined,
  storage: () => ({}),
  identity: () => ({}),
  network: () => ({}),
  telemetry: () => ({}),
  models: () => undefined,
};

const DEFAULT_SANDBOX_PROVIDER_NAMES = new Set(["default", "docker", "just-bash"]);

export function createEntities<Context>(
  declaration: PlatformDeclaration<Context>,
  context: Context,
  lifetime: Lifetime = createLifetime(),
): Entities {
  if (!isPlatformDeclaration(declaration)) {
    throw new Error(
      "eve can only make the entities of a platform declaration. Build the platform with definePlatform({ deployment, ... }).",
    );
  }
  const made = new Map<EntityName, unknown>();
  const making: EntityName[] = [];

  function entity<Name extends EntityName>(name: Name): MadeEntities[Name] {
    if (made.has(name)) return made.get(name) as MadeEntities[Name];
    if (making.includes(name)) {
      const cycle = [...making.slice(making.indexOf(name)), name].join(" → ");
      throw new Error(
        `The entity factories of the platform read in a cycle: ${cycle}. Make one of them read the next entity only when it uses it.`,
      );
    }
    making.push(name);
    try {
      const factory = declaration[name];
      const value = (
        factory === undefined ? DEFAULT_ENTITIES[name]() : factory(app, context)
      ) as MadeEntities[Name];
      if (isPromiseLike(value)) {
        throw new Error(
          `The "${name}" factory of the platform returned a promise. Platform factories are synchronous; move the work into context().`,
        );
      }
      if (name === "compute") assertComputeName(value as Compute | undefined);
      made.set(name, value);
      return value;
    } finally {
      making.pop();
    }
  }

  const getters = Object.fromEntries(
    ENTITY_NAMES.map((name) => [name, { enumerable: true, get: () => entity(name) }]),
  );
  const entities = Object.freeze(
    Object.defineProperties({ build: declaration.build ?? {} }, getters),
  ) as Entities;
  const app: PlatformApp = { platform: entities, lifetime };
  return entities;
}

function assertComputeName(compute: Compute | undefined): void {
  const name = compute?.name;
  if (name !== undefined && (name === "" || DEFAULT_SANDBOX_PROVIDER_NAMES.has(name))) {
    throw new Error(
      `A hosted sandbox can't be named "${name}", because DefaultSandbox records that name for its own providers. Name it after the sandbox service it runs.`,
    );
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}
