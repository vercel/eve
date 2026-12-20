import { hostOf, type SandboxLifecyclePort } from "#context/core-host.js";
import type { SessionContext } from "#context/session-context.js";
import type {
  RuntimeSandboxSession,
  SandboxEnvironmentIdentity,
  SandboxSession,
} from "#shared/sandbox-session.js";
import { readSessionSchedule } from "#context/session-schedule.js";
import { type AlsContext, loadContext } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import { SandboxKey, SessionKey } from "#context/keys.js";
import { ConversationContextKey } from "#context/conversation-context.js";
import { LiveStepScopeKey } from "#execution/core/step-session.js";

export function buildCallbackContext(
  ctx: Pick<AlsContext, "get" | "require"> = loadContext(),
  sandbox?: SandboxLifecyclePort,
): SessionContext {
  const session = ctx.require(SessionKey);
  const conversation = ctx.get(ConversationContextKey);

  return {
    session: {
      id: session.sessionId,
      auth: session.auth,
      turn: session.turn,
      parent: session.parent,
      schedule: readSessionSchedule(ctx),
      predecessor: session.predecessor,
    },
    ...(conversation !== undefined && { conversation }),

    getSandbox: sandboxOf(ctx, sandbox),
  };
}

function wrapSandboxFallback(
  sandbox: SandboxSession,
  deleteSandbox: RuntimeSandboxSession["delete"],
  stop: () => Promise<void>,
): RuntimeSandboxSession {
  return new Proxy(sandbox, {
    get(target, prop) {
      if (prop === "delete") return deleteSandbox;
      if (prop === "stop") return stop;
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      const desc = Reflect.getOwnPropertyDescriptor(target, prop);
      return desc !== undefined && !desc.configurable && !desc.writable
        ? value
        : value.bind(target);
    },
    has(target, prop) {
      return prop === "delete" || prop === "stop" || prop in target;
    },
  }) as RuntimeSandboxSession;
}

const wrappedSandboxCache = new WeakMap<SandboxSession, WeakMap<object, RuntimeSandboxSession>>();
const abortBoundSandboxCache = new WeakMap<object, WeakMap<AbortSignal, RuntimeSandboxSession>>();

export function sandboxOf(
  ctx: Pick<ContextReader, "get">,
  sandboxPort?: SandboxLifecyclePort,
): SessionContext["getSandbox"] {
  return ((environment?: SandboxEnvironmentIdentity): Promise<RuntimeSandboxSession> => {
    const access = ctx.get(SandboxKey);
    if (access === undefined) {
      throw new Error(
        "eve sandbox runtime access is unavailable in the current async context. " +
          "Call ctx.getSandbox() only from authored runtime functions such as tools, hooks, dynamic values, and channel events.",
      );
    }
    if (environment !== undefined && access.environment !== environment) {
      throw new Error("The requested sandbox environment is not active for the current session.");
    }
    return access.get().then((sandbox) => {
      if (sandbox === null) {
        throw new Error("The sandbox is not available in the current authored runtime context.");
      }
      const byAccess = wrappedSandboxCache.get(sandbox);
      const cached = byAccess?.get(access);
      if (cached !== undefined) return cached;
      const deleteSandbox: RuntimeSandboxSession["delete"] = async (options) => {
        if (access.delete === undefined) {
          throw new Error("The active sandbox runtime does not support deletion.");
        }
        await access.delete(options);
      };
      const stop = async () => await access.stop();
      const wrap = (sandboxPort ?? hostOf(ctx).host?.sandbox)?.wrapSandboxLifecycle;
      const wrapped =
        wrap !== undefined
          ? wrap(sandbox, deleteSandbox, stop)
          : wrapSandboxFallback(sandbox, deleteSandbox, stop);
      let nextByAccess = byAccess;
      if (nextByAccess === undefined) {
        nextByAccess = new WeakMap();
        wrappedSandboxCache.set(sandbox, nextByAccess);
      }
      nextByAccess.set(access, wrapped);
      return wrapped;
    });
  }) as SessionContext["getSandbox"];
}

export function boundSandboxOf(
  ctx: Pick<ContextReader, "get"> | undefined,
  signal: AbortSignal,
): SessionContext["getSandbox"] | undefined {
  if (!ctx?.get(SessionKey)) return undefined;
  const base = sandboxOf(ctx);
  const bind = hostOf(ctx).host?.sandbox?.bindSandboxAbortSignal;
  return (async (env?: Parameters<SessionContext["getSandbox"]>[0]) => {
    const s = await (env === undefined ? base() : base(env));
    if (!bind) return s;
    const bySignal = abortBoundSandboxCache.get(s);
    const cached = bySignal?.get(signal);
    if (cached !== undefined) return cached;
    const bound = bind(s, signal);
    let nextBySignal = bySignal;
    if (nextBySignal === undefined) {
      nextBySignal = new WeakMap();
      abortBoundSandboxCache.set(s, nextBySignal);
    }
    nextBySignal.set(signal, bound);
    return bound;
  }) as SessionContext["getSandbox"];
}

export function boundSessionsOf(
  ctx: AlsContext | undefined,
  callId: string,
  extra?: {
    readonly runtime?: import("#execution/core/step-session.js").StepRuntime;
    readonly store?: import("#execution/core/step-session.js").SessionStore;
  },
): import("#execution/core/sessions-port.js").ChildSessionsPort | undefined {
  const scope = ctx?.get(LiveStepScopeKey);
  const runtime = extra?.runtime ?? scope?.runtime;
  const store = extra?.store ?? scope?.store;
  const port = runtime?.hostPorts?.host?.sessions ?? (ctx ? hostOf(ctx).host?.sessions : undefined);
  return port?.createPort({ callId, ctx, ...(runtime && { runtime }), ...(store && { store }) });
}
