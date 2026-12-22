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
import { SandboxKey, SessionKey } from "#context/bare-keys.js";
import { ConversationContextKey } from "#context/conversation-context.js";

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
      const deleteSandbox: RuntimeSandboxSession["delete"] = async (options) => {
        if (access.delete === undefined) {
          throw new Error("The active sandbox runtime does not support deletion.");
        }
        await access.delete(options);
      };
      const stop = async () => await access.stop();
      const wrap = (sandboxPort ?? hostOf(ctx).host?.sandbox)?.wrapSandboxLifecycle;
      return wrap !== undefined
        ? wrap(sandbox, deleteSandbox, stop)
        : wrapSandboxFallback(sandbox, deleteSandbox, stop);
    });
  }) as SessionContext["getSandbox"];
}
