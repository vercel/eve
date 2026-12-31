import type { AlsContext } from "#context/container.js";
import type { CoreSubagentDefinition } from "#embed/bare-core-agent.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import type { ResumableStepEnv, ResumableWaitResult } from "#hosts/fenced/durable-tools.js";
import type { ContinuationSummary } from "#kernel/continuation.js";
import { principalOf, type PrincipalAuth } from "#kernel/principal.js";
import type { InteractionRow } from "#protocol/session-projection/tables.js";
import type {
  AgentReasoningDefinition,
  ChildSandboxMode,
  RuntimeModelReference,
} from "#shared/agent-definition.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { TokenUsage } from "#shared/token-usage.js";

export const SUBAGENT_SESSION_MARKER = "::sub::";

export const childIdOf = (parentId: string, name: string): string =>
  `${parentId}${SUBAGENT_SESSION_MARKER}${name}`;

export const rootSessionIdOf = (sessionId: string): string | undefined => {
  const index = sessionId.indexOf(SUBAGENT_SESSION_MARKER);
  return index > 0 ? sessionId.slice(0, index) : undefined;
};

export type ChildApprovalRelay = "human" | "parent";
export type ChildSettlePolicy = "deliver" | "manual";

export type { ChildSandboxMode };

export interface BaseOpenChildSessionOptions {
  readonly displayName?: string;
  readonly metadata?: JsonObject;
  readonly model?: string | RuntimeModelReference;
  readonly onSettle?: ChildSettlePolicy;
  readonly outputSchema?: JsonObject;
  readonly reasoning?: AgentReasoningDefinition;
  readonly relayApprovals?: ChildApprovalRelay;
  readonly resumable?: boolean;
  readonly sandbox?: ChildSandboxMode;
  readonly toolName?: string;
}

export type OpenChildSessionOptions =
  | (BaseOpenChildSessionOptions & {
      readonly agent: CoreSubagentDefinition | string;
      readonly inherit?: never;
      readonly target?: string;
    })
  | (BaseOpenChildSessionOptions & {
      readonly inherit: "parent";
      readonly agent?: never;
    });

export interface ChildSessionApprovalRequest {
  readonly call?: { readonly callId?: string; readonly input?: JsonValue; readonly name: string };
  readonly interactionId: string;
  readonly kind: InteractionRow["request"]["kind"];
  readonly prompt?: string;
  readonly request: InteractionRow["request"];
}

export interface ChildSessionStatus {
  readonly childSessionId: string;
  readonly error?: string;
  readonly metadata?: JsonObject;
  readonly name: string;
  readonly output?: JsonValue;
  readonly pendingApprovals?: readonly ChildSessionApprovalRequest[];
  readonly resumable?: boolean;
  readonly state:
    | "idle"
    | "working"
    | "waiting_approval"
    | "waiting_human"
    | "completed"
    | "failed"
    | "cancelled"
    | "closed";
  readonly target: string;
  readonly toolName?: string;
  readonly usage?: TokenUsage;
  readonly wakeAt?: number;
}

export interface ChildSessionEvent {
  readonly approval?: ChildSessionApprovalRequest;
  readonly childSessionId: string;
  readonly error?: string;
  readonly kind: "settled" | "failed" | "cancelled" | "approval_needed";
  readonly name: string;
  readonly output?: JsonValue;
  readonly target: string;
  readonly usage?: TokenUsage;
}

export interface CoreSubagentDriverOptions {
  readonly capabilities?: import("#shared/session-types.js").SessionCapabilities;
  readonly continuations?: readonly import("#execution/core/continuation-driver.js").ContinuationDriver[];
  readonly hostPorts?: import("#context/core-host.js").HostPorts;
  readonly leaseMs?: number;
  readonly now?: () => number;
  readonly onChildUsage?: (attribution: ChildUsageAttribution) => void;
  readonly route?: readonly string[];
  readonly storage: import("#hosts/fenced/storage.js").SessionStorage;
}

export interface ChildUsageAttribution {
  readonly childSessionId: string;
  readonly delta: TokenUsage;
  readonly parentSessionId: string;
  readonly rootSessionId: string;
}

export interface ChildSessionsPort {
  open(name: string, options: OpenChildSessionOptions): Promise<ChildSessionStatus>;
  send(name: string, message: string): Promise<ChildSessionStatus>;
  cancel(name: string): Promise<void>;
  close(name: string): Promise<void>;
  status(name?: string): Promise<readonly ChildSessionStatus[]>;
  targets?(): Promise<Readonly<Record<string, { readonly description: string }>>>;
  ready(names?: readonly string[]): Promise<readonly ChildSessionEvent[]>;
  approve(
    name: string,
    interactionId: string,
    answer?: { readonly optionId?: string; readonly text?: string },
  ): Promise<ChildSessionStatus>;
  deny(name: string, interactionId: string, reason?: string): Promise<ChildSessionStatus>;
}

export function assertSameSteeringPrincipal(
  name: string,
  ownerAuth: PrincipalAuth | null | undefined,
  callerAuth: PrincipalAuth | null | undefined,
  callerSteeredBy?: readonly (PrincipalAuth | null | undefined)[],
): void {
  const ownerPrincipal = principalOf(ownerAuth);
  if (
    principalOf(callerAuth ?? null) !== ownerPrincipal ||
    (callerSteeredBy !== undefined &&
      callerSteeredBy.some((entry) => principalOf(entry) !== ownerPrincipal))
  ) {
    throw new Error(
      `Cannot steer running task "${name}" from a different principal. Wait for the task to finish or start a new task.`,
    );
  }
}

export interface ChildSessionsHostPort {
  createPort(env: {
    readonly callId: string;
    readonly ctx?: AlsContext;
    readonly runtime?: StepRuntime;
    readonly store?: SessionStore;
  }): ChildSessionsPort;
  inspectChildWaits?(
    runtime: StepRuntime,
    store: SessionStore,
    summaries: readonly ContinuationSummary[],
  ): readonly ContinuationSummary[];
  waitChild(
    env: ResumableStepEnv,
    wait: { readonly child: readonly string[]; readonly wakeAt?: number },
  ): Promise<ResumableWaitResult>;
}
