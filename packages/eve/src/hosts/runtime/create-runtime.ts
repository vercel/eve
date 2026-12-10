import { memory } from "./fenced-strategy.js";
import { getSessionStrategyInternals, registerRuntimeBackend } from "./internal.js";
import { runRuntime } from "./run.js";
import type { EveRuntime, RuntimeOptions } from "./types.js";

export function createRuntime(options: RuntimeOptions): EveRuntime {
  if ((options.agent === undefined) === (options.resolveAgent === undefined)) {
    throw new Error(
      `createRuntime() requires exactly one of "agent" or "resolveAgent", got ${options.agent === undefined ? "neither" : "both"}.`,
    );
  }
  const strategy = getSessionStrategyInternals(options.sessions ?? memory());
  const backend = strategy.createBackend({
    agent: options.agent,
    capabilities: options.capabilities ?? { requestInput: true },
    now: () => Date.now(),
    resolveAgent: options.resolveAgent,
    ...(options.resolveModel !== undefined && { resolveModel: options.resolveModel }),
  });
  const runtime: EveRuntime = {
    close: () => backend.close(),
    run: (input, runOptions) => runRuntime(backend, input, runOptions),
    session: (sessionId) => backend.session(sessionId),
    wakeDueSessions: () => backend.wakeDueSessions(),
  };
  registerRuntimeBackend(runtime, backend);
  return runtime;
}
