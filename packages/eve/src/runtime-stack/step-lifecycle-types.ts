import type {
  ResolvedChannelDefinition,
  ResolvedConnectionDefinition,
  ResolvedScheduleCollection,
} from "#agent-config/types.js";
import type { StepLifecyclePort } from "#context/core-host.js";
import type { ContextReader } from "#context/key.js";
import type { AgentSandbox } from "#execution/session/session-agent.js";
import type { AuthorizationCallbackInput } from "#harness/types.js";
import type { SandboxState } from "#sandbox/state.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";
import type { SessionParent } from "#shared/session-types.js";
import type { InProcessToolStubHost } from "#tool-stubs/in-process-host.js";

export interface RuntimeStepLifecycleOptions {
  readonly callbackBaseUrl?: string;
  readonly defaultZeroRetention?: boolean;
  readonly deliverAuthorizationCallback?: (
    sessionId: string,
    callback: AuthorizationCallbackInput,
  ) => Promise<void>;
  readonly endSession?: (sessionId: string) => Promise<void>;
  readonly onSessionEnd?: (sessionId: string) => void;
  readonly parentSandboxFor?: (
    sessionId: string,
  ) => { readonly parentSessionId: string; readonly parentSandboxState?: SandboxState } | undefined;
  readonly parentSessionFor?: (sessionId: string) => SessionParent | undefined;
  readonly retention?: (sessionId?: string) => AgentWorkflowRetentionDefinition | undefined;
  readonly sessionTimeoutMs?: (sessionId?: string) => number | false | undefined;
  readonly toolStubs?: InProcessToolStubHost;
}

export interface InlineNodeResources {
  readonly agentId?: string;
  readonly agentName?: string;
  readonly catalogScopeId?: string;
  readonly channels?: readonly ResolvedChannelDefinition[];
  readonly connections?: () => readonly ResolvedConnectionDefinition[] | undefined;
  readonly defaultModelId?: string;
  readonly nodeId?: string;
  readonly sandbox?: () => Promise<AgentSandbox | undefined>;
  readonly scheduleCollections?: readonly ResolvedScheduleCollection[];
}

export interface RuntimeStepLifecycle {
  readonly port: StepLifecyclePort;
  readonly toolStubs: InProcessToolStubHost;
  activeContextFor(sessionId: string): ContextReader | undefined;
  bindNode(resources: InlineNodeResources): StepLifecyclePort;
  consumePendingExpiry(sessionId: string): boolean;
  nodeResources(): InlineNodeResources | undefined;
  nodeResourcesFor(sessionId: string): InlineNodeResources | undefined;
  setCallbackBaseUrl(baseUrl: string, sessionId?: string): void;
  close(): Promise<void>;
}
