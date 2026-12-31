import {
  ContextContainer,
  contextStorage,
  parentContextOf,
  type AlsContext,
} from "#context/container.js";
import type { SessionAuth, SessionParent, SessionTurn } from "#context/keys.js";
import type { JsonObject } from "#shared/json.js";
import type { SandboxProviderRuntime } from "#sandbox/provider.js";
import { eveGlobal } from "#shared/eve-global.js";
import {
  SANDBOX_ENVIRONMENT_SYMBOL as ENVIRONMENT,
  SANDBOX_PROVIDER_RUNTIME_SYMBOL as PROVIDER_RUNTIME,
  type RuntimeSandboxSession,
  type SandboxEnvironment,
  type SandboxEnvironmentIdentity,
  type SandboxOpenArguments,
  type SandboxSession,
} from "#shared/sandbox-session.js";

const SELECTOR_ENVIRONMENT = Symbol.for("eve.sandbox-selector-environment");

export type { SandboxEnvironment, SandboxEnvironmentIdentity, SandboxOpenArguments };

/** What eve passes to a {@link SandboxSelector}: the session the sandbox is opened for. */
export interface SandboxSelectorContext {
  readonly session: {
    readonly auth: SessionAuth;
    readonly id: string;
    readonly parent?: SessionParent;
    readonly turn: SessionTurn;
  };
  /** Present when opened for a child session that passed `metadata` to `ctx.sessions.open()`. */
  readonly child?: {
    readonly metadata?: JsonObject;
  };
}

/**
 * The function passed to `defineSandbox()` that opens the session's sandbox, usually with
 * `environment.open()`.
 */
export type SandboxSelector = (
  context: SandboxSelectorContext,
) => Promise<RuntimeSandboxSession> | RuntimeSandboxSession;

interface ConstructorRuntime {
  open(input: {
    readonly environment: object;
    readonly options: object | undefined;
    readonly provider: SandboxProviderRuntime;
  }): Promise<RuntimeSandboxSession>;
}

const runtimes = eveGlobal(
  "eve.sandbox-constructor-runtimes",
  () => new WeakMap<AlsContext, ConstructorRuntime>(),
);

function findConstructorRuntime(context: AlsContext | undefined): ConstructorRuntime | undefined {
  let current = context;
  while (current !== undefined) {
    const opener = runtimes.get(current);
    if (opener !== undefined) return opener;
    current = parentContextOf(current);
  }
  return undefined;
}

export function createSandboxEnvironment<
  Options extends object | undefined = object,
  Session extends SandboxSession = SandboxSession,
>(runtime: SandboxProviderRuntime): SandboxEnvironment<Options, Session> {
  const environment: SandboxEnvironment<Options, Session> = {
    [ENVIRONMENT]: true,
    [PROVIDER_RUNTIME]: runtime,
    provider: runtime.providerName,
    async open(...args: SandboxOpenArguments<Options>) {
      const options = args[0] as object | undefined;
      const opener = findConstructorRuntime(contextStorage.getStore());
      if (opener === undefined) {
        throw new Error(
          "Sandbox environments can only open sandboxes inside defineSandbox(). " +
            "Use `ctx.getSandbox()` to reach the session's sandbox from tools and other runtime code.",
        );
      }
      return (await opener.open({
        environment,
        options,
        provider: runtime,
      })) as RuntimeSandboxSession<Session>;
    },
  };
  return environment;
}

export function getSandboxEnvironmentRuntime(
  environment: SandboxEnvironmentIdentity,
): SandboxProviderRuntime {
  return environment[PROVIDER_RUNTIME] as SandboxProviderRuntime;
}

export function bindSandboxEnvironment(
  selector: SandboxSelector,
  environment: SandboxEnvironmentIdentity,
): SandboxSelector {
  Object.defineProperty(selector, SELECTOR_ENVIRONMENT, { value: environment });
  return selector;
}

export function getBoundSandboxEnvironment(value: unknown): SandboxEnvironmentIdentity | undefined {
  const environment =
    typeof value === "function" ? Reflect.get(value, SELECTOR_ENVIRONMENT) : undefined;
  return isSandboxEnvironment(environment) ? environment : undefined;
}

export function isSandboxEnvironment(value: unknown): value is SandboxEnvironmentIdentity {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.get(value, ENVIRONMENT) === true &&
    typeof Reflect.get(value, "provider") === "string" &&
    typeof Reflect.get(value, "open") === "function"
  );
}

export async function runWithSandboxConstructorRuntime<T>(
  runtime: ConstructorRuntime,
  callback: () => Promise<T> | T,
): Promise<T> {
  const existing = contextStorage.getStore();
  const context = existing ?? new ContextContainer();
  const previous = runtimes.get(context);
  runtimes.set(context, runtime);
  try {
    return existing === undefined ? await contextStorage.run(context, callback) : await callback();
  } finally {
    if (previous === undefined) runtimes.delete(context);
    else runtimes.set(context, previous);
  }
}
