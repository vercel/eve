import { forwardSessionFastPaths } from "#sandbox/runtime/internal-shell.js";
import type { RuntimeSandboxSession, SandboxSession } from "#shared/sandbox-session.js";

const SANDBOX_FRAMEWORK_TOOLS = new Set([
  "bash",
  "edit_file",
  "glob",
  "grep",
  "read_file",
  "write_file",
]);

export function isSandboxFrameworkTool(name: string): boolean {
  return SANDBOX_FRAMEWORK_TOOLS.has(name);
}

export function withRuntimeSandboxLifecycle<Session extends SandboxSession>(
  sandbox: Session,
  deleteSandbox: RuntimeSandboxSession["delete"],
  stop: () => Promise<void>,
): Session & Pick<RuntimeSandboxSession, "delete" | "stop"> {
  const wrapped = new Proxy(Object.create(null) as object, {
    get(_proxyTarget, property) {
      if (property === "delete") return deleteSandbox;
      if (property === "stop") return stop;
      const value = Reflect.get(sandbox, property, sandbox);
      return typeof value === "function" ? value.bind(sandbox) : value;
    },
    getOwnPropertyDescriptor(_proxyTarget, property) {
      if (property === "delete" || property === "stop") {
        return { configurable: true, enumerable: true, writable: false };
      }
      const descriptor = Reflect.getOwnPropertyDescriptor(sandbox, property);
      return descriptor === undefined ? undefined : { ...descriptor, configurable: true };
    },
    has(_proxyTarget, property) {
      return property === "delete" || property === "stop" || Reflect.has(sandbox, property);
    },
    ownKeys() {
      return [...new Set([...Reflect.ownKeys(sandbox), "delete", "stop"])];
    },
  }) as Session & Pick<RuntimeSandboxSession, "delete" | "stop">;
  return forwardSessionFastPaths(sandbox, wrapped);
}
