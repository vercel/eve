import type { DurableEngine } from "#execution/durable.js";
import {
  definePlatform as defineInternalPlatform,
  inheritsVercelBuild,
  type PlatformDeclaration as InternalPlatformDeclaration,
  type PlatformDeclarationHandle,
  type PlatformFields,
} from "#platform/declaration.js";
import {
  createCustomEngine,
  durable as createStorageDurable,
  memory as createMemoryDurable,
  runCustomEngineSession,
  vercelDeclaration,
  type DurableSessionEngine,
  type EngineSessionHost,
  type SessionStorage,
  type SessionStorageOptions,
} from "#platform/engine.js";
import type {
  Build,
  Deployment,
  DeploymentEnvironment,
  DeploymentRevision,
  DeploymentScope,
  OidcCallerInput,
  OidcCallerVerdict,
  OidcClaims,
} from "#platform/entities.js";
import { workflowEngine, type WorkflowEngineOptions } from "#platform/workflow-engine.js";
import type { MemoryDocumentBackend } from "#public/memory/file/backend.js";
import type { ScheduleProvider } from "#public/schedules/subscription.js";
import { registerCleanup } from "#runtime/lifetime.js";
import { wakeStartedSession } from "#runtime/start.js";
import type { SandboxEnvironment } from "#shared/sandbox-environment.js";
import type { SandboxSession } from "#shared/sandbox-session.js";

/** Experimental deployment environment type. */
export type ExperimentalDeploymentEnvironment = DeploymentEnvironment;
/** Experimental deployment revision metadata. */
export type ExperimentalDeploymentRevision = DeploymentRevision;
/** Experimental deployment scope metadata. */
export type ExperimentalDeploymentScope = DeploymentScope;
/** Experimental inbound OIDC caller input. */
export type ExperimentalOidcCallerInput = OidcCallerInput;
/** Experimental inbound OIDC caller verdict. */
export type ExperimentalOidcCallerVerdict = OidcCallerVerdict;
/** Experimental verified OIDC claims. */
export type ExperimentalOidcClaims = OidcClaims;
/** Experimental adapter for custom replay engines. */
export type ExperimentalDurableSessionEngine = DurableSessionEngine;
/** Experimental host passed to {@link experimental_runSession}. */
export type ExperimentalEngineSessionHost = EngineSessionHost;
/** Experimental string key-value storage for {@link experimental_store}. */
export type ExperimentalSessionStorage = SessionStorage;
/** Experimental options passed to {@link ExperimentalSessionStorage} operations. */
export type ExperimentalSessionStorageOptions = SessionStorageOptions;

const SESSION_STRATEGY: unique symbol = Symbol.for("eve.public-session-strategy");
const sessionEngines = new WeakMap<object, DurableEngine<unknown>>();
const baseDeclarations = new WeakMap<object, InternalPlatformDeclaration<unknown>>();

/** Target runtime for a custom entry build. */
export type ExperimentalPlatformTarget = "node" | "web";

/** Options for {@link experimental_workflow}. */
export type ExperimentalWorkflowOptions = WorkflowEngineOptions;

/** Build-time packaging options read by `eve build`. Never runs at runtime. */
export interface ExperimentalPlatformBuild {
  /** Custom HTTP entrypoint file (relative to project root) when the host owns ingress. */
  readonly entry?: string;
  /** Target runtime for custom entry builds. `"web"` selects non-Node twins. Default `"node"`. */
  readonly target?: ExperimentalPlatformTarget;
  /** Build output directory (relative to project root). Default `".output"`. */
  readonly outDir?: string;
}

/** Lifecycle helpers passed to `experimental_definePlatform({ runtime(lifecycle) })`. */
export interface ExperimentalPlatformLifecycle {
  /** Registers a cleanup callback that runs when the application shuts down. */
  onClose(cleanup: () => void | Promise<void>): void;
  /**
   * Wakes a session inside this running app. Call from a queue consumer (BullMQ, SQS, Pub/Sub),
   * scheduler, or custom wake loop — works on both eve's default Node server and custom entries.
   */
  wakeSession(sessionId: string): Promise<void>;
}

/** Deployment metadata reported by eve. Every field is optional. */
export interface ExperimentalPlatformDeployment {
  /** Which environment the application runs in. */
  readonly environment?: ExperimentalDeploymentEnvironment;
  /** Identifier of the active deployment. */
  readonly deploymentId?: string;
  /** Host where the application receives requests, without protocol. */
  readonly host?: string;
  /** Organization or project that owns the deployment. */
  readonly scope?: ExperimentalDeploymentScope;
  /** Source revision of the active deployment. */
  readonly revision?: ExperimentalDeploymentRevision;
}

/**
 * A session execution strategy created by {@link experimental_store}, {@link experimental_memory},
 * {@link experimental_workflow}, or {@link experimental_engine}.
 */
export interface ExperimentalSessionStrategy {
  readonly [SESSION_STRATEGY]: true;
}

/**
 * A platform declaration from {@link experimental_definePlatform}, exported as the default export
 * of `agent/platform.ts` (or `platform.ts` in flat projects).
 */
export interface ExperimentalPlatformDeclaration extends PlatformDeclarationHandle {}

/** Runtime capabilities returned by `experimental_definePlatform({ runtime })`. Every field is optional. */
export interface ExperimentalPlatformRuntime {
  /** How sessions execute and persist (`experimental_store(kv)`, `experimental_memory()`, `experimental_workflow()`, or `experimental_engine()`). */
  readonly sessions?: ExperimentalSessionStrategy;
  /** Default backend for `fileMemory()` (S3, R2, Postgres, etc.). */
  readonly documents?: MemoryDocumentBackend;
  /** Default sandbox environment for `defineSandbox()` (Docker + gVisor, Firecracker, Vercel, etc.). */
  readonly sandbox?: SandboxEnvironment<never, SandboxSession>;
  /** Default provider for `defineDynamicSchedules()`. */
  readonly schedules?: ScheduleProvider;
  /** Deployment metadata reported by eve. */
  readonly deployment?: ExperimentalPlatformDeployment;
  /** Outbound fetch for untrusted URLs (when `undici` is unavailable). */
  readonly fetch?: typeof fetch;
  /** Inbound platform OIDC caller verification. */
  readonly verifyOidc?: (input: ExperimentalOidcCallerInput) => ExperimentalOidcCallerVerdict;
}

/** Configuration for {@link experimental_definePlatform}. Every field is optional. */
export interface ExperimentalPlatformConfig {
  /** Optional base platform to inherit from (for example {@link experimental_vercel}). */
  readonly extends?: ExperimentalPlatformDeclaration;
  /** Build-time packaging. Read by `eve build`; never runs at runtime. */
  readonly build?: ExperimentalPlatformBuild;
  /**
   * Static session strategy when known at build time (required for `experimental_workflow({ world })`,
   * optional for `experimental_memory()`). Omit to configure `sessions` inside `runtime()`, or
   * omit both to use eve's default Workflow engine.
   */
  readonly sessions?: ExperimentalSessionStrategy;
  /**
   * Runtime setup. Called once when the app boots (never during `eve build`). Use normal local
   * variables (DB pools, host env bindings, etc.), `onClose()` for cleanup, and `wakeSession()`
   * to wake sessions from queue consumers or timers.
   */
  runtime?(
    lifecycle: ExperimentalPlatformLifecycle,
  ): ExperimentalPlatformRuntime | Promise<ExperimentalPlatformRuntime>;
}

interface ResolvedContext {
  readonly baseContext: unknown;
  readonly runtime: ExperimentalPlatformRuntime;
}

function unwrapEngine(strategy: ExperimentalSessionStrategy): DurableEngine<unknown> {
  const found = sessionEngines.get(strategy);
  if (found === undefined) {
    throw new Error(
      "Invalid session strategy in experimental_definePlatform(). Pass the result of experimental_store(), experimental_memory(), experimental_workflow(), or experimental_engine().",
    );
  }
  return found;
}

function wrapStrategy(durableEngine: DurableEngine<unknown>): ExperimentalSessionStrategy {
  const handle: ExperimentalSessionStrategy = Object.freeze({ [SESSION_STRATEGY]: true as const });
  sessionEngines.set(handle, durableEngine);
  return handle;
}

function toInternalDeployment(
  meta: ExperimentalPlatformDeployment | undefined,
  base: Deployment | undefined,
): Deployment {
  return {
    environment: () => meta?.environment ?? base?.environment(),
    deploymentId: () => meta?.deploymentId ?? base?.deploymentId(),
    host: () => meta?.host ?? base?.host(),
    scope: () => meta?.scope ?? base?.scope(),
    revision:
      meta?.revision !== undefined
        ? () => meta.revision!
        : base?.revision === undefined
          ? undefined
          : () => base.revision!(),
    invocationData: base?.invocationData,
  };
}

function toInternalBuild(
  build: ExperimentalPlatformBuild | undefined,
  base: Build | undefined,
  hasRuntime: boolean,
): Build | undefined {
  if (build === undefined && !hasRuntime) return base;
  const conditions =
    build?.target === "web"
      ? (["workerd", "worker", "browser"] as const)
      : build?.target === "node"
        ? undefined
        : base?.conditions;
  const schedules = base?.schedules ?? (hasRuntime ? { kind: "platform" } : undefined);
  const merged: Build = {
    ...base,
    entry: build?.entry ?? base?.entry,
    conditions,
    outputDirectory: build?.outDir ?? base?.outputDirectory,
    schedules,
  };
  return merged;
}

/** eve's built-in Vercel platform, exported for composition via `experimental_definePlatform({ extends: experimental_vercel })`. */
export const experimental_vercel: ExperimentalPlatformDeclaration = vercelDeclaration;
baseDeclarations.set(
  experimental_vercel,
  vercelDeclaration as InternalPlatformDeclaration<unknown>,
);

/**
 * Declares the platform that an eve application runs on. Export the result as the default export of
 * `agent/platform.ts` (or `platform.ts` in flat projects). Without that file, eve uses its built-in
 * Vercel platform.
 */
export function experimental_definePlatform(
  config: ExperimentalPlatformConfig = {},
): ExperimentalPlatformDeclaration {
  const base = config.extends === undefined ? undefined : baseDeclarations.get(config.extends);
  const build = toInternalBuild(config.build, base?.build, config.runtime !== undefined);
  const staticStrategy = config.sessions;

  const fields: PlatformFields<ResolvedContext> = {
    async context(lifetime) {
      const baseContext = base?.context === undefined ? undefined : await base.context(lifetime);
      const lifecycle: ExperimentalPlatformLifecycle = {
        onClose: (cleanup) => {
          if (lifetime !== undefined) registerCleanup(lifetime, cleanup);
        },
        wakeSession: (sessionId) => wakeStartedSession(sessionId),
      };
      const runtime = config.runtime === undefined ? {} : await config.runtime(lifecycle);
      return { baseContext, runtime };
    },
    deployment(app, ctx) {
      const baseDeployment = base?.deployment(app, ctx.baseContext);
      return toInternalDeployment(ctx.runtime.deployment, baseDeployment);
    },
    durable(ctx) {
      const runtimeStrategy = ctx?.runtime.sessions;
      if (runtimeStrategy !== undefined) return unwrapEngine(runtimeStrategy);
      if (staticStrategy !== undefined) return unwrapEngine(staticStrategy);
      return base?.durable?.(ctx?.baseContext);
    },
    storage(app, ctx) {
      const baseStorage = base?.storage?.(app, ctx.baseContext);
      if (ctx.runtime.documents !== undefined) {
        return { documents: ctx.runtime.documents };
      }
      return baseStorage ?? {};
    },
    compute(app, ctx) {
      if (ctx.runtime.sandbox !== undefined) {
        const env = ctx.runtime.sandbox;
        return {
          name: "platform",
          selectByDefault: true,
          defaultEnvironment: env,
          environment: () => env as never,
        };
      }
      if (base?.compute !== undefined) {
        return base.compute(app, ctx.baseContext);
      }
      return {
        name: "platform",
        selectByDefault: false,
        environment: () => {
          throw new Error("No sandbox environment is configured on this platform.");
        },
      };
    },
    triggers(app, ctx) {
      if (ctx.runtime.schedules !== undefined) {
        return { schedules: ctx.runtime.schedules };
      }
      if (base?.triggers !== undefined) {
        return base.triggers(app, ctx.baseContext);
      }
      return undefined;
    },
    network(app, ctx) {
      const baseNetwork = base?.network?.(app, ctx.baseContext);
      if (ctx.runtime.fetch !== undefined) {
        return { ...baseNetwork, fetchUntrusted: ctx.runtime.fetch };
      }
      if (config.build?.target === "web") {
        return {
          ...baseNetwork,
          fetchUntrusted: (...args: Parameters<typeof fetch>) => fetch(...args),
        };
      }
      return baseNetwork ?? {};
    },
    identity(app, ctx) {
      const baseIdentity = base?.identity?.(app, ctx.baseContext);
      if (ctx.runtime.verifyOidc !== undefined) {
        return { ...baseIdentity, verifyOidcCaller: ctx.runtime.verifyOidc };
      }
      return baseIdentity ?? {};
    },
  };

  if (base?.telemetry !== undefined) {
    fields.telemetry = (app, ctx) => base.telemetry!(app, ctx.baseContext);
  }
  if (base?.models !== undefined) {
    fields.models = (app, ctx) => base.models!(app, ctx.baseContext);
  }
  if (build !== undefined) {
    fields.build = build;
  }

  const extendsVercel =
    config.extends === experimental_vercel ||
    (config.extends !== undefined && inheritsVercelBuild(config.extends));
  const internal = defineInternalPlatform<ResolvedContext>(fields, {
    inheritsVercelBuild: extendsVercel,
  });
  baseDeclarations.set(internal, internal as InternalPlatformDeclaration<unknown>);
  return internal;
}

/**
 * Creates a durable session strategy backed by any 3-method string {@link ExperimentalSessionStorage}
 * (`get`, `set`, `delete`, plus optional `setIfAbsent` and `wake`).
 */
export function experimental_store(kv: ExperimentalSessionStorage): ExperimentalSessionStrategy {
  return wrapStrategy(createStorageDurable(kv));
}

/**
 * Creates a zero-config in-memory session strategy for browsers, ephemeral workers, and tests.
 * Sessions do not survive a process restart.
 */
export function experimental_memory(): ExperimentalSessionStrategy {
  return wrapStrategy(createMemoryDurable());
}

/**
 * Creates a durable session strategy backed by the Workflow engine and an optional World package.
 */
export function experimental_workflow(
  options?: ExperimentalWorkflowOptions,
): ExperimentalSessionStrategy {
  return wrapStrategy(workflowEngine(options));
}

/**
 * Creates a durable session strategy backed by a custom replay engine (Temporal, Restate, Inngest).
 */
export function experimental_engine(
  adapter: ExperimentalDurableSessionEngine,
): ExperimentalSessionStrategy {
  return wrapStrategy(createCustomEngine(adapter));
}

/**
 * Runs an eve session program inside a custom replay engine's workflow or handler using a
 * 4-method {@link ExperimentalEngineSessionHost} (`step`, `waitForEvent`, `now`, `emit`).
 */
export function experimental_runSession(
  sessionId: string,
  input: unknown,
  host: ExperimentalEngineSessionHost,
): Promise<void> {
  return runCustomEngineSession(sessionId, input, host);
}
