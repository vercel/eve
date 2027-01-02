import type { RuntimeAgentDefinition } from "./blueprint.js";
import type { InstructionsDefinition } from "#definitions/authoring/instructions.js";
import type { PublicAgentStaticModelDefinition } from "#shared/agent-definition.js";
import { mergeCoreHost, NOOP_ATTACHMENTS } from "#context/core-host.js";
import { createRuntimeAttachmentStager } from "./attachments.js";
import { memory } from "./fenced-strategy.js";
import {
  getSessionStrategyInternals,
  registerRuntimeBackend,
  type RuntimeBackend,
  type StrategyInit,
} from "./internal.js";
import { runRuntime } from "./run.js";
import type { AgentOptions, AgentResolver, EveRuntime, RuntimeAgentInput } from "./types.js";

export type RuntimeInitExtras = Pick<
  StrategyInit,
  | "channelHost"
  | "channels"
  | "continuations"
  | "hostPorts"
  | "nonOwning"
  | "shouldExpireOnEnd"
  | "toCoreAgent"
>;

export function createRuntimeWithInit(
  input: RuntimeAgentInput | AgentResolver,
  options: AgentOptions,
  extras: RuntimeInitExtras,
): EveRuntime {
  const isResolver = typeof input === "function";
  if (!isResolver && (typeof input !== "object" || input === null)) {
    throw new Error(
      "createAgent() requires an agent configuration, loaded agent, or (sessionId) => agent resolver function.",
    );
  }
  if (options.channels !== undefined && extras.channels === undefined) {
    throw new Error(
      'createAgent(config, { channels }) is only supported on the server runtime ("eve/experimental/agent").',
    );
  }
  const strategy = getSessionStrategyInternals(options.storage ?? memory());
  let backend!: RuntimeBackend;
  const baseAttachments = extras.hostPorts?.host?.attachments ?? NOOP_ATTACHMENTS;
  const hostPorts = mergeCoreHost(extras.hostPorts ?? {}, {
    host: {
      attachments: createRuntimeAttachmentStager(baseAttachments, () => backend?.blobs),
    },
  });
  backend = strategy.createBackend({
    agent: isResolver ? undefined : input,
    resolveAgent: isResolver ? input : undefined,
    capabilities: options.capabilities ?? { requestInput: true },
    ...(extras.channelHost !== undefined && { channelHost: extras.channelHost }),
    ...(extras.channels !== undefined && { channels: extras.channels }),
    ...(extras.continuations !== undefined && { continuations: extras.continuations }),
    hostPorts,
    ...(extras.nonOwning === true && { nonOwning: true }),
    now: () => Date.now(),
    ...(options.resolveModel !== undefined && { resolveModel: options.resolveModel }),
    ...(extras.shouldExpireOnEnd !== undefined && {
      shouldExpireOnEnd: extras.shouldExpireOnEnd,
    }),
    ...(extras.toCoreAgent !== undefined && { toCoreAgent: extras.toCoreAgent }),
  });
  const runtime: EveRuntime = {
    close: () => backend.close(),
    run: (runInput, runOptions) => runRuntime(backend, runInput, runOptions),
    session: (sessionId) => backend.session(sessionId),
    wakeDueSessions: () => backend.wakeDueSessions(),
  };
  registerRuntimeBackend(runtime, backend);
  return runtime;
}

/** Static configuration for an agent that runs in the browser. */
export interface BrowserAgentConfig extends Pick<
  RuntimeAgentDefinition,
  | "description"
  | "harness"
  | "tools"
  | "approval"
  | "compaction"
  | "defaultTools"
  | "limits"
  | "reasoning"
  | "tool"
  | "modelContextWindowTokens"
  | "modelOptions"
> {
  /** Static model or model ID resolved by the application. */
  readonly model: PublicAgentStaticModelDefinition;
  /** Static instructions for this agent. */
  readonly instructions?:
    | string
    | InstructionsDefinition
    | readonly (string | InstructionsDefinition)[];
  /** Child agents share the browser's execution capabilities. */
  readonly subagents?: Readonly<Record<string, BrowserAgentConfig>>;
}

/** Resolves a browser agent by root session ID. */
export type BrowserAgentResolver = (
  sessionId: string,
) => BrowserAgentConfig | Promise<BrowserAgentConfig>;

/** Browser storage, client capabilities, and model resolution. */
export type BrowserAgentOptions = Pick<AgentOptions, "storage" | "capabilities" | "resolveModel">;

/** Creates an embedded browser agent. Storage defaults to memory. */
export function createAgent(
  input: BrowserAgentConfig | BrowserAgentResolver,
  options: BrowserAgentOptions = {},
): EveRuntime {
  return createRuntimeWithInit(input, options, {});
}
