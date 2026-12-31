import { isEveDevEnvironment } from "#internal/application/dev-environment.js";
import { isVercelEnvironment } from "#shared/vercel-environment.js";
import type { DockerSandboxEnvironmentOptions } from "#sandbox/contracts/docker-sandbox.js";
import type { SandboxSession } from "#public/sandbox/index.js";
import type { JustBashNetworkOptions } from "#sandbox/contracts/just-bash-network.js";
import type { JustBashSandboxCreateOptions } from "#sandbox/contracts/just-bash-sandbox.js";
import {
  defineSandboxProvider,
  SandboxSessionGoneError,
  type SandboxConnection,
  type SandboxIdleTimeoutOption,
  type SandboxJson,
  type SandboxProvider,
  type SandboxProviderImplementation,
} from "#public/sandbox/provider.js";
import type { VercelSandboxCreateOptions } from "#sandbox/contracts/vercel-sandbox.js";
import { withAdoptedSandboxSessionStates, withRecordedSandboxProvider } from "#sandbox/state.js";
import { isObject } from "#shared/guards.js";
import { getSandboxEnvironmentRuntime } from "#context/sandbox-environment.js";
import type {
  SandboxNetworkOptions,
  SandboxNetworkPolicy,
} from "#shared/sandbox-network-policy.js";
import { ToolSessionSandboxUnsupportedError } from "#shared/sandbox-tool-session-error.js";

/**
 * Options for a `DefaultSandbox` environment: a shared `prepare` and `idleTimeoutMs`, plus
 * per-provider options for Vercel Sandbox, Docker, and just-bash, applied to whichever provider
 * is selected.
 */
export interface DefaultSandboxEnvironmentOptions extends SandboxIdleTimeoutOption {
  readonly docker?: Omit<DockerSandboxEnvironmentOptions, "idleTimeoutMs">;
  readonly justBash?: {
    readonly autoInstall?: boolean;
    readonly commandTimeoutMs?: number;
    readonly network?: JustBashNetworkOptions | false;
    readonly prepare?: (sandbox: SandboxSession) => Promise<void> | void;
  };
  readonly prepare?: (sandbox: SandboxSession) => Promise<void> | void;
  readonly vercel?: VercelSandboxCreateOptions;
}

/** Options applied when eve creates one live sandbox from a `DefaultSandbox` environment. */
export type DefaultSandboxRuntimeOptions = SandboxNetworkOptions;

/** Live sandbox capabilities exposed by a `DefaultSandbox` environment. */
export interface DefaultSandboxSession extends SandboxSession {
  /** Returns the network policy currently in force on the live sandbox, when available. */
  getNetworkPolicy?(): Promise<SandboxNetworkPolicy | undefined>;
  /**
   * Applies a network policy to the live sandbox. Docker accepts only
   * `"allow-all"` and `"deny-all"`; just-bash accepts only `"allow-all"`.
   */
  setNetworkPolicy(policy: SandboxNetworkPolicy): Promise<void>;
}

type SelectedProvider = "docker" | "just-bash" | "vercel";

type DefaultSandboxPreparedArtifact =
  | { readonly artifact: SandboxJson; readonly provider: SelectedProvider }
  | { readonly provider: null };

type DefaultSandboxSessionState = {
  readonly provider: SelectedProvider;
  readonly state: SandboxJson;
  readonly stateProtocolVersion: number;
};

type NetworkPolicyExtensions = Pick<DefaultSandboxSession, "getNetworkPolicy" | "setNetworkPolicy">;

const SELECTED_PROVIDERS: readonly SelectedProvider[] = ["docker", "just-bash", "vercel"];

const NO_PROVIDER_MESSAGE =
  "DefaultSandbox has no sandbox provider for this build: it did not run on Vercel, no Docker " +
  "daemon was reachable, and production builds do not fall back to just-bash. Start Docker " +
  "and rebuild, deploy to Vercel, or select a provider explicitly in your sandbox module, such " +
  "as agent/sandbox/sandbox.ts.";

const JUST_BASH_NETWORK_POLICY_MESSAGE =
  'DefaultSandbox selected just-bash, which always allows network access and accepts only the "allow-all" ' +
  "network policy. Start Docker so DefaultSandbox selects it, or select VercelSandbox or " +
  "DockerSandbox explicitly.";

/**
 * Selects Vercel Sandbox on Vercel, Docker when a daemon is reachable, and
 * just-bash in development. Preparation records the choice, so the runtime
 * uses the provider the build selected and never probes the host.
 */
export const DefaultSandbox: SandboxProvider<
  DefaultSandboxEnvironmentOptions,
  DefaultSandboxRuntimeOptions,
  DefaultSandboxSession
> = defineSandboxProvider({
  name: "default",
  environment(options: Omit<DefaultSandboxEnvironmentOptions, "prepare">) {
    const ALLOWED_JUST_BASH_KEYS = new Set([
      "autoInstall",
      "commandTimeoutMs",
      "network",
      "prepare",
    ]);
    if (
      options.justBash &&
      Object.keys(options.justBash).some((key) => !ALLOWED_JUST_BASH_KEYS.has(key))
    ) {
      throw new Error(
        "DefaultSandbox justBash settings support autoInstall, commandTimeoutMs, network, and prepare only. Use JustBashSandbox.environment({ experimental }) for customCommands or filesystem.",
      );
    }
    const providers = new Map<
      SelectedProvider,
      Promise<ReturnType<typeof getSandboxEnvironmentRuntime>>
    >();
    const provider = (name: SelectedProvider) => {
      let runtime = providers.get(name);
      if (runtime === undefined) {
        runtime = createEnvironment(name, options)
          .then((env) => getSandboxEnvironmentRuntime(env))
          .catch((error) => {
            providers.delete(name);
            throw error;
          });
        providers.set(name, runtime);
      }
      return runtime;
    };

    async function requireProvider(name: SelectedProvider, kind: "session" | "tool-session") {
      const inner = await provider(name);
      if (kind === "tool-session" && inner.implementation.toolSessions !== true) {
        throw new ToolSessionSandboxUnsupportedError(name);
      }
      return inner;
    }

    async function recordedProvider(state: SandboxJson | null, artifact: SandboxJson | undefined) {
      const recorded = isDefaultSandboxSessionState(state) ? state : null;
      const name =
        recorded?.provider ??
        (isDefaultSandboxPreparedArtifact(artifact) ? artifact.provider : null);
      if (name === null) return undefined;
      const inner = await provider(name);
      const innerState =
        recorded?.stateProtocolVersion === inner.stateProtocolVersion ? recorded.state : null;
      return { implementation: inner.implementation, state: innerState };
    }

    const implementation: SandboxProviderImplementation<
      DefaultSandboxRuntimeOptions,
      DefaultSandboxPreparedArtifact,
      DefaultSandboxSessionState,
      NetworkPolicyExtensions
    > = {
      async onSessionEnd(context, state, endOptions) {
        const inner = await recordedProvider(state, undefined);
        await inner?.implementation.onSessionEnd(context, inner.state, endOptions);
      },
      async onSessionIdle(context, state, idleOptions) {
        const inner = await recordedProvider(state, undefined);
        await inner?.implementation.onSessionIdle?.(context, inner.state, idleOptions);
      },
      async prepare(context) {
        const name = await selectProvider();
        if (name === null) {
          context.log(NO_PROVIDER_MESSAGE);
          return { provider: null };
        }
        return {
          artifact: await (await provider(name)).implementation.prepare(context),
          provider: name,
        };
      },
      async start(context, openOptions, artifact) {
        if (artifact.provider === null) throw new Error(NO_PROVIDER_MESSAGE);
        const inner = await requireProvider(artifact.provider, context.kind);
        const result = await inner.implementation.start(
          context,
          innerOpenOptions(artifact.provider, openOptions),
          artifact.artifact,
        );
        return {
          connection: withNetworkPolicy(result.connection),
          state: {
            provider: artifact.provider,
            state: result.state,
            stateProtocolVersion: inner.stateProtocolVersion,
          },
        };
      },
      async resume(context, artifact, state) {
        if (artifact.provider === null || artifact.provider !== state.provider) {
          throw new SandboxSessionGoneError(
            `The session's ${state.provider} sandbox cannot resume because this build selected ${artifact.provider ?? "no provider"}.`,
          );
        }
        const inner = await requireProvider(state.provider, context.kind);
        if (state.stateProtocolVersion !== inner.stateProtocolVersion) {
          throw new SandboxSessionGoneError(
            `The session's ${state.provider} sandbox state uses protocol ${state.stateProtocolVersion}, not ${inner.stateProtocolVersion}.`,
          );
        }
        return withNetworkPolicy(
          await inner.implementation.resume(context, artifact.artifact, state.state),
        );
      },
      toolSessions: true,
    };

    withRecordedSandboxProvider(implementation, recordedProvider, (state) => {
      const recorded = isDefaultSandboxSessionState(state) ? state : null;
      return recorded === null || recorded.provider !== "just-bash";
    });
    return withAdoptedSandboxSessionStates(implementation, (record) => {
      const name = record.providerName;
      if (!isSelectedProvider(name)) return undefined;
      return {
        provider: name,
        state: record.state,
        stateProtocolVersion: record.stateProtocolVersion,
      };
    });
  },
});

async function selectProvider(): Promise<SelectedProvider | null> {
  if (isVercelEnvironment()) return "vercel";
  const { isLinuxDockerDaemonAvailableSync } = await import("#sandbox/runtime/bindings/local.js");
  if (isLinuxDockerDaemonAvailableSync()) return "docker";
  return isEveDevEnvironment() ? "just-bash" : null;
}

async function createEnvironment(
  name: SelectedProvider,
  options: Omit<DefaultSandboxEnvironmentOptions, "prepare">,
) {
  switch (name) {
    case "docker": {
      const { createDockerSandboxProvider, DOCKER_PROVIDER_NAME } =
        await import("#sandbox/runtime/bindings/local.js");
      return defineSandboxProvider({
        name: DOCKER_PROVIDER_NAME,
        environment: (dockerOptions: Omit<DockerSandboxEnvironmentOptions, "idleTimeoutMs">) =>
          createDockerSandboxProvider(dockerOptions),
      }).environment(options.docker ?? {});
    }
    case "just-bash": {
      const { createJustBashSandboxProvider, JUST_BASH_PROVIDER_NAME } =
        await import("#sandbox/runtime/bindings/local.js");
      return defineSandboxProvider({
        name: JUST_BASH_PROVIDER_NAME,
        environment: (justBashOptions: JustBashSandboxCreateOptions) =>
          createJustBashSandboxProvider(justBashOptions),
      }).environment(options.justBash ?? {});
    }
    case "vercel":
      return (await import("#sandbox/providers/vercel.js")).VercelSandbox.environment(
        options.vercel ?? {},
      );
  }
}

function innerOpenOptions(
  name: SelectedProvider,
  options: Readonly<DefaultSandboxRuntimeOptions> | undefined,
): Readonly<DefaultSandboxRuntimeOptions> | undefined {
  if (name !== "just-bash") return options;
  if (options?.networkPolicy !== undefined && options.networkPolicy !== "allow-all") {
    throw new Error(JUST_BASH_NETWORK_POLICY_MESSAGE);
  }
  return undefined;
}

function withNetworkPolicy(connection: SandboxConnection<object>) {
  const extensions: object = connection.extensions ?? {};
  if (typeof Reflect.get(extensions, "setNetworkPolicy") === "function") {
    return connection as SandboxConnection<NetworkPolicyExtensions>;
  }
  return {
    ...connection,
    extensions: {
      ...extensions,
      getNetworkPolicy: async () => "allow-all" as const,
      setNetworkPolicy: rejectJustBashNetworkPolicy,
    },
  } as SandboxConnection<NetworkPolicyExtensions>;
}

async function rejectJustBashNetworkPolicy(policy: SandboxNetworkPolicy): Promise<void> {
  if (policy !== "allow-all") throw new Error(JUST_BASH_NETWORK_POLICY_MESSAGE);
}

function isSelectedProvider(value: unknown): value is SelectedProvider {
  return SELECTED_PROVIDERS.some((name) => name === value);
}

function isDefaultSandboxSessionState(
  value: SandboxJson | null,
): value is DefaultSandboxSessionState {
  return (
    isObject(value) &&
    isSelectedProvider(value.provider) &&
    typeof value.stateProtocolVersion === "number" &&
    "state" in value
  );
}

function isDefaultSandboxPreparedArtifact(
  value: SandboxJson | undefined,
): value is DefaultSandboxPreparedArtifact {
  return (
    isObject(value) &&
    (value.provider === null || (isSelectedProvider(value.provider) && "artifact" in value))
  );
}
