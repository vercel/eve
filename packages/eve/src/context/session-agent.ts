import { ContextKey, type ContextReader } from "#context/key.js";
import {
  BUNDLE_CONTEXT_KEY_NAME,
  ROOT_RUNTIME_AGENT_NODE_ID,
  SESSION_AGENT_CONTEXT_KEY_NAME,
} from "#context/key-names.js";
import type { HarnessStack } from "#definitions/harness/stack.js";
import type {
  AgentReasoningDefinition,
  AgentWorkflowRetentionDefinition,
  RuntimeModelReference,
  SessionUsageLimit,
} from "#shared/agent-definition.js";
import { eveGlobal } from "#shared/eve-global.js";
import type { ResolvedConnectionDefinition } from "#shared/resolved-connection.js";

export interface SessionAgentSettings {
  readonly compaction?: {
    readonly model?: RuntimeModelReference;
    readonly thresholdPercent?: number;
  };
  readonly eagerToolExecution?: boolean;
  readonly reasoning?: AgentReasoningDefinition;
  readonly limits?: {
    readonly sessionTimeoutMs?: number | false;
    readonly sessionUsage?: SessionUsageLimit;
  };
  readonly modelCallsPerStep?: number;
  readonly retention?: AgentWorkflowRetentionDefinition;
}

export interface CoreBundleReference {
  readonly kind: "bundle";
  readonly source: unknown;
  readonly nodeId?: string;
}

export interface HeldReference {
  readonly kind: "runtime";
  readonly id: string;
}

export type CoreSessionAgentReference = CoreBundleReference | HeldReference;

export interface CoreCompiledAgent {
  readonly turnAgent: {
    readonly model?: RuntimeModelReference;
  };
}

export interface CoreSessionAgent {
  readonly id: string;
  readonly name?: string;
  readonly reference: CoreSessionAgentReference;
  readonly nodeId?: string;
  readonly revision: () => Promise<string>;
  readonly harness: () => Promise<HarnessStack>;
  readonly settings: SessionAgentSettings;
  sandbox(): Promise<unknown>;
  connections(): readonly ResolvedConnectionDefinition[] | undefined;
  readonly compiled?: CoreCompiledAgent;
}

export interface CoreSessionAgentInput {
  readonly id: () => string;
  readonly name?: () => string | undefined;
  readonly nodeId?: () => string | undefined;
  readonly reference: () => CoreSessionAgentReference;
  readonly harness: () => Promise<HarnessStack>;
  readonly settings: () => SessionAgentSettings;
  readonly revision: CoreSessionAgent["revision"];
  readonly sandbox?: CoreSessionAgent["sandbox"];
  readonly connections: CoreSessionAgent["connections"];
  readonly compiled?: CoreCompiledAgent;
}

export const CoreSessionAgentKey = new ContextKey<CoreSessionAgent>(SESSION_AGENT_CONTEXT_KEY_NAME);

export function coreSessionAgent(ctx: Pick<ContextReader, "get">): CoreSessionAgent {
  const agent = ctx.get(CoreSessionAgentKey);
  if (agent === undefined) throw new Error("The session has no agent in its context.");
  return agent;
}

export function runtimeNodeId(agent: Pick<CoreSessionAgent, "nodeId">): string {
  return agent.nodeId ?? ROOT_RUNTIME_AGENT_NODE_ID;
}

export function createCoreSessionAgent(input: CoreSessionAgentInput): CoreSessionAgent {
  let reference: CoreSessionAgentReference | undefined;
  let settings: SessionAgentSettings | undefined;
  let harness: Promise<HarnessStack> | undefined;
  return {
    ...(input.compiled !== undefined && { compiled: input.compiled }),
    connections: input.connections,
    harness: () => {
      if (harness === undefined) {
        const building = input.harness();
        harness = building;
        building.catch(() => {
          if (harness === building) harness = undefined;
        });
      }
      return harness;
    },
    revision: input.revision,
    sandbox: input.sandbox ?? (async () => undefined),
    get id() {
      return input.id();
    },
    get name() {
      return input.name?.();
    },
    get nodeId() {
      return input.nodeId?.();
    },
    get reference() {
      return (reference ??= input.reference());
    },
    get settings() {
      return (settings ??= input.settings());
    },
  };
}

interface SerializedBundleReference {
  readonly nodeId?: string;
  readonly source: unknown;
}

export function writeAgentReference(
  reference: CoreSessionAgentReference,
): readonly [string, unknown] {
  switch (reference.kind) {
    case "bundle": {
      const stored: SerializedBundleReference = {
        nodeId: reference.nodeId,
        source: reference.source,
      };
      return [BUNDLE_CONTEXT_KEY_NAME, stored];
    }
    case "runtime":
      return [SESSION_AGENT_CONTEXT_KEY_NAME, reference];
  }
}

export function readAgentReference(
  data: Readonly<Record<string, unknown>>,
): CoreSessionAgentReference | undefined {
  const bundle = data[BUNDLE_CONTEXT_KEY_NAME] as SerializedBundleReference | undefined;
  if (bundle !== undefined) {
    return { kind: "bundle", nodeId: bundle.nodeId, source: bundle.source };
  }
  return data[SESSION_AGENT_CONTEXT_KEY_NAME] as CoreSessionAgentReference | undefined;
}

interface HeldAgent {
  readonly agent: CoreSessionAgent;
  count: number;
}

const held = eveGlobal("eve.held-session-agents", () => new Map<string, HeldAgent>());

export function holdCoreSessionAgent(agent: CoreSessionAgent): () => void {
  if (agent.reference.kind !== "runtime")
    throw new Error(`Agent "${agent.id}" is compiled from files; only a held agent can be held.`);
  const { id } = agent.reference;
  let hold = held.get(id);
  if (hold?.agent !== agent) {
    hold = { agent, count: 0 };
    held.set(id, hold);
  }
  const thisHold = hold;
  thisHold.count += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    thisHold.count -= 1;
    if (thisHold.count === 0 && held.get(id) === thisHold) held.delete(id);
  };
}

export function resolveHeldCoreSessionAgent(id: string): CoreSessionAgent {
  const agent = held.get(id)?.agent;
  if (agent === undefined) {
    throw new Error(
      `No agent "${id}" is held in this process. A session of a held agent runs only where it is held: hold it (holdSessionAgent) before the session's steps do.`,
    );
  }
  return agent;
}
