import { memory } from "./fenced-strategy.js";
import {
  getSessionStrategyInternals,
  registerRuntimeBackend,
  type StrategyInit,
} from "./internal.js";
import { runRuntime } from "./run.js";
import type { EveRuntime, RuntimeOptions } from "./types.js";

export type RuntimeInitExtras = Pick<StrategyInit, "hostPorts" | "toCoreAgent">;

export function createRuntimeWithInit(
  options: RuntimeOptions,
  extras: RuntimeInitExtras,
): EveRuntime {
  if ((options.agent === undefined) === (options.resolveAgent === undefined)) {
    throw new Error(
      `createRuntime() requires exactly one of "agent" or "resolveAgent", got ${options.agent === undefined ? "neither" : "both"}.`,
    );
  }
  const strategy = getSessionStrategyInternals(options.sessions ?? memory());
  const backend = strategy.createBackend({
    agent: options.agent,
    capabilities: options.capabilities ?? { requestInput: true },
    ...(extras.hostPorts !== undefined && { hostPorts: extras.hostPorts }),
    now: () => Date.now(),
    resolveAgent: options.resolveAgent,
    ...(options.resolveModel !== undefined && { resolveModel: options.resolveModel }),
    ...(extras.toCoreAgent !== undefined && { toCoreAgent: extras.toCoreAgent }),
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

export function createRuntime(options: RuntimeOptions): EveRuntime {
  return createRuntimeWithInit(options, {});
}
