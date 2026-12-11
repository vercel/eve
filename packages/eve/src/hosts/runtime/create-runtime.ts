import { NOOP_ATTACHMENTS } from "#context/core-host.js";
import { createRuntimeAttachmentStager } from "./attachments.js";
import { memory } from "./fenced-strategy.js";
import {
  getSessionStrategyInternals,
  registerRuntimeBackend,
  type RuntimeBackend,
  type StrategyInit,
} from "./internal.js";
import { runRuntime } from "./run.js";
import type { EveRuntime, RuntimeOptions } from "./types.js";

export type RuntimeInitExtras = Pick<
  StrategyInit,
  "channelHost" | "channels" | "hostPorts" | "toCoreAgent"
>;

export function createRuntimeWithInit(
  options: RuntimeOptions,
  extras: RuntimeInitExtras,
): EveRuntime {
  if ((options.agent === undefined) === (options.resolveAgent === undefined)) {
    throw new Error(
      `createRuntime() requires exactly one of "agent" or "resolveAgent", got ${options.agent === undefined ? "neither" : "both"}.`,
    );
  }
  if (options.channels !== undefined && extras.channels === undefined) {
    throw new Error(
      'createRuntime({ channels }) is only supported on the server runtime ("eve/experimental/runtime").',
    );
  }
  const strategy = getSessionStrategyInternals(options.sessions ?? memory());
  let backend!: RuntimeBackend;
  const baseAttachments = extras.hostPorts?.attachments ?? NOOP_ATTACHMENTS;
  const hostPorts = {
    ...extras.hostPorts,
    attachments: createRuntimeAttachmentStager(baseAttachments, () => backend?.blobs),
  };
  backend = strategy.createBackend({
    agent: options.agent,
    capabilities: options.capabilities ?? { requestInput: true },
    ...(extras.channelHost !== undefined && { channelHost: extras.channelHost }),
    ...(extras.channels !== undefined && { channels: extras.channels }),
    hostPorts,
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

/**
 * Creates an embedded eve runtime backed by the chosen persistence strategy (`memory()`,
 * `indexedDb()`, or `storage()`).
 */
export function createRuntime(options: RuntimeOptions): EveRuntime {
  return createRuntimeWithInit(options, {});
}
