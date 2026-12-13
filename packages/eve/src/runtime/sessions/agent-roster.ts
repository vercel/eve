import type { DurableDynamicSubagentSelection } from "#context/keys.js";
import type { AgentSessionRuntimeOverrides } from "#execution/agent-sessions/runtime-overrides.js";
import type { RuntimeSubagentRegistry } from "#runtime/graph-types.js";
import type { SessionRuntimeConfig } from "#runtime/sessions/session-config.js";
import type {
  RuntimeAgentDispatchRequest,
  RuntimeRemoteAgentDispatchRequest,
  RuntimeSubagentDispatchRequest,
} from "#shared/action-types.js";
import type {
  DynamicRemoteAgentConfig,
  DynamicSubagentAgentConfig,
} from "#shared/dynamic-agent-config.js";
import type { JsonObject } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";
import type { AgentSessionOptions } from "#tools/workflow-definition.js";

export interface AgentRoster {
  resolveAction(callId: string, input: AgentActionInput): RuntimeAgentDispatchRequest;
  remoteAgentNames(): readonly string[];
  startTarget(action: RuntimeAgentDispatchRequest, isRootSession: boolean): SubagentStartTarget;
  childRuntime(
    target: LocalStartTarget,
    overrides: AgentSessionRuntimeOverrides | undefined,
  ): SessionRuntimeConfig;
  runtimeOverrides(
    name: string,
    selection: AgentSessionOptions,
    toolName?: string,
  ): Promise<AgentSessionRuntimeOverrides>;
  readonly graph?: SubagentSandboxGraph;
  readonly remote?: RuntimeSubagentRegistry;
}

export type DynamicSubagentSelections = Readonly<Record<string, DurableDynamicSubagentSelection>>;

export interface AgentActionInput {
  readonly message: MessageContent<string | URL>;
  readonly outputSchema?: JsonObject;
  readonly target: string;
}

export type SubagentStartTarget =
  | {
      readonly kind: "local";
      readonly action: RuntimeSubagentDispatchRequest;
      readonly dynamicSubagentAgentConfig?: DynamicSubagentAgentConfig;
      readonly source: SubagentInputSource;
    }
  | {
      readonly kind: "remote";
      readonly action: RuntimeRemoteAgentDispatchRequest;
      readonly dynamicRemoteAgent?: DynamicRemoteAgentConfig;
    };

export type LocalStartTarget = Extract<SubagentStartTarget, { readonly kind: "local" }>;

export type SubagentInputSource =
  | {
      readonly description: string;
      readonly type: "local";
    }
  | {
      readonly type: "runtime";
    };

export interface SubagentSandboxGraph {
  readonly nodesByNodeId: ReadonlyMap<
    string,
    {
      readonly sandboxRegistry: {
        readonly sandbox: {
          readonly definition: { readonly kind: "independent" | "parent" };
        } | null;
      };
    }
  >;
}
