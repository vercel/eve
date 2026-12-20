import type { Approval } from "#approval/definition.js";
import type { HarnessStack } from "#definitions/harness/stack.js";
import type { CoreSubagentDefinition } from "#embed/bare-core-agent.js";
import type { StackContinuationBuilder } from "#execution/core/continuation-driver.js";
/** The method a workflow tool defines, which decides how its calls run. */
export type WorkflowToolEntryPoint = "execute" | "task" | "serve";

export const WORKFLOW_TOOL_ENTRY_POINTS: readonly WorkflowToolEntryPoint[] = [
  "execute",
  "task",
  "serve",
];

export interface WorkflowProgramOptions {
  readonly exclude?: readonly string[];
  readonly maxSubagents: number;
  readonly tools?: true;
}
import type { SessionContext } from "#context/session-context.js";
import type { ChildSessionEvent, ChildSessionsPort } from "#execution/core/sessions-port.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { ContinuationSteerPolicy } from "#kernel/continuation.js";
import type { ToolDirectory } from "#shared/harness-definition.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { Route, StepCatalog } from "#shared/step-catalog.js";
import type { TokenUsage } from "#shared/token-usage.js";
import type { ToolDefinition } from "#tools/definition.js";
import type { ToolSchema } from "#tools/schema.js";

export interface DurableToolRequest {
  readonly id: string;
  readonly input: JsonValue;
  readonly kind?: "call";
  readonly name: string;
  readonly outputSchema?: JsonObject;
}

export type DurableToolOutcome =
  | { readonly ok: true; readonly value: JsonValue }
  | {
      readonly code?: string;
      readonly message: string;
      readonly ok: false;
      readonly outcome?:
        | "abandoned"
        | "cancelled"
        | "denied"
        | "failed"
        | "interrupted"
        | "rejected";
    };

export interface ToolQuestion {
  readonly allowFreeform?: boolean;
  readonly options?: readonly {
    readonly description?: string;
    readonly id: string;
    readonly label: string;
  }[];
  readonly prompt: string;
}

export type DurableToolQuestion = ToolQuestion;

export interface DurableToolAskOutcome {
  readonly optionId?: string;
  readonly text?: string;
  readonly unavailable?: true;
}

export interface DurableToolCallBatchOptions {
  readonly maxConcurrency?: number;
  readonly maxSubagents?: number;
  readonly timeoutMs?: number;
}

export type ToolWait =
  | { readonly wakeAt: number }
  | { readonly ask: ToolQuestion; readonly wakeHook?: string }
  | { readonly asks: readonly ToolQuestion[]; readonly wakeHook?: string }
  | {
      readonly hook: string;
      readonly hooks?: readonly string[];
      readonly interactionIds?: readonly string[];
    }
  | {
      readonly callTools: readonly DurableToolRequest[];
      readonly options?: DurableToolCallBatchOptions;
    }
  | { readonly child: readonly string[]; readonly wakeAt?: number };

export type ToolWakeEvent =
  | { readonly kind: "resume" }
  | { readonly kind: "wake"; readonly now: number }
  | {
      readonly kind: "answer";
      readonly answer: DurableToolAskOutcome;
      readonly answers?: readonly DurableToolAskOutcome[];
    }
  | { readonly kind: "hook"; readonly payload?: JsonValue }
  | {
      readonly kind: "tools";
      readonly outcomes: readonly DurableToolOutcome[];
      readonly timedOut?: true;
    }
  | {
      readonly kind: "child";
      readonly childEvents: readonly ChildSessionEvent[];
      readonly timedOut?: true;
    };

export type ToolTransition<TState extends JsonValue = JsonValue, TOutput = JsonValue> =
  | { readonly done: TOutput; readonly isError?: boolean; readonly usage?: TokenUsage }
  | { readonly wait: ToolWait; readonly state: TState }
  | {
      readonly detach: {
        readonly receipt: string;
        readonly state: TState;
        readonly wait?: ToolWait;
      };
    };

export interface ResumableToolContext {
  readonly callId: string;
  readonly getSandbox?: SessionContext["getSandbox"];
  readonly now: () => number;
  readonly pendingBatchCalls?: readonly DurableBatchCallRecord[];
  readonly progress?: (update: JsonValue) => Promise<void>;
  readonly runOpenTool?: (
    name: string,
    input: unknown,
  ) => Promise<{ readonly value: JsonValue } | undefined>;
  readonly sessionId?: string;
  readonly sessions?: ChildSessionsPort;
  readonly signal: AbortSignal;
  readonly steeringSignal?: AbortSignal;
  readonly toolDirectory: ToolDirectory;
  readonly toolPolicy?: (name: string) => "excluded" | "gated" | "open";
}

export interface ResumableToolSpec<
  TInput = unknown,
  TState extends JsonValue = JsonValue,
  TOutput = JsonValue,
> {
  readonly onCancel?: (
    state: TState,
    ctx: ResumableToolContext,
  ) =>
    | Promise<JsonValue | DurableCancelProjection | void>
    | JsonValue
    | DurableCancelProjection
    | void;
  readonly resume: (
    state: TState,
    event: ToolWakeEvent,
    ctx: ResumableToolContext,
  ) => Promise<ToolTransition<TState, TOutput>> | ToolTransition<TState, TOutput>;
  readonly start: (
    input: TInput,
    ctx: ResumableToolContext,
  ) => Promise<ToolTransition<TState, TOutput>> | ToolTransition<TState, TOutput>;
}

export type DurableToolPolicy = ContinuationSteerPolicy;

export type ResumableToolConfig<
  TInput = unknown,
  TState extends JsonValue = JsonValue,
  TOutput = JsonValue,
> = Omit<ToolDefinition<TInput, TOutput>, "execute" | "inputSchema" | "outputSchema"> & {
  readonly admission?: DurableToolAdmission;
  readonly delegation?: DelegateRegistration["delegation"];
  readonly detaches?: true;
  readonly inputSchema: ToolSchema | JsonObject;
  readonly onCancel?: ResumableToolSpec<TInput, TState, TOutput>["onCancel"];
  readonly onSteer?: ContinuationSteerPolicy;
  readonly outputSchema?: ToolSchema | JsonObject;
  readonly program?: WorkflowProgramOptions & { readonly tools: true };
  readonly resume?: ResumableToolSpec<TInput, TState, TOutput>["resume"];
  readonly start?: ResumableToolSpec<TInput, TState, TOutput>["start"];
  readonly visibility?: "deferred" | "eager";
};

export interface DurableBatchCallRecord {
  readonly callId: string;
  readonly id: string;
  readonly input: JsonValue;
  readonly name: string;
  readonly outcome: DurableToolOutcome;
}

export interface DurableCancelProjection {
  readonly isError?: boolean;
  readonly output: JsonValue;
  readonly usage?: import("#shared/token-usage.js").TokenUsage;
}

export interface DurableToolAdmission {
  readonly checkEntry?: (
    catalog: StepCatalog,
    name: string,
    input: unknown,
  ) =>
    | {
        readonly entry: HarnessToolDefinition;
        readonly input: unknown;
        readonly isAgent?: boolean;
        readonly outputSchema?: JsonObject;
      }
    | { readonly code?: string; readonly issue: string };
  readonly formatInputIssue?: (
    catalog: StepCatalog,
    entry: HarnessToolDefinition,
    message: string,
  ) => string;
  readonly resolveOutputSchema?: (
    catalog: StepCatalog,
    name: string,
    entry: HarnessToolDefinition | undefined,
    value: JsonValue,
  ) => Promise<HarnessToolDefinition["outputSchema"]>;
}

export interface DurableRegistration {
  readonly admission?: DurableToolAdmission;
  readonly batch?: true;
  readonly build?: StackContinuationBuilder;
  readonly delegation?: DelegateRegistration["delegation"];
  readonly detaches?: true;
  readonly external?: true;
  readonly kind: "durable";
  readonly onSteer: ContinuationSteerPolicy;
  readonly program?: WorkflowProgramOptions & { readonly tools: true };
  readonly spec?: ResumableToolSpec<any, any, any>;
}

export interface DelegateRegistration {
  readonly build?: StackContinuationBuilder;
  readonly delegation: {
    readonly parentApproval?: Approval;
    readonly targets: Readonly<Record<string, CoreSubagentDefinition>>;
  };
  readonly kind: "delegate";
}

export interface RouteRegistration {
  readonly build?: never;
  readonly kind: "route";
  readonly route: Route;
}

export type ToolRegistration = DurableRegistration | DelegateRegistration | RouteRegistration;

export interface RegisteredToolEntry {
  readonly definition: HarnessToolDefinition;
  readonly name: string;
  readonly registration: ToolRegistration;
}

export const FRAMEWORK_TOOL: unique symbol = /*#__PURE__*/ Symbol.for("eve.framework-tool");
export const TOOL_REGISTRATION: unique symbol = /*#__PURE__*/ Symbol.for("eve:tool-registration");

export const isDelegateRegistration = (registration: ToolRegistration | undefined): boolean =>
  registration?.kind === "delegate" ||
  (registration?.kind === "durable" && registration.delegation !== undefined);

export const registrationOf = (value: object): ToolRegistration | undefined =>
  (value as { readonly registration?: ToolRegistration }).registration ??
  (value as { readonly [TOOL_REGISTRATION]?: ToolRegistration })[TOOL_REGISTRATION];

export const withRegistration = (
  registration: ToolRegistration,
): { readonly [TOOL_REGISTRATION]: ToolRegistration } => ({
  [TOOL_REGISTRATION]: registration,
});

export const programOf = (
  registration: ToolRegistration | undefined,
): WorkflowProgramOptions | undefined =>
  registration?.kind === "durable" ? registration.program : undefined;

export const liveRegistrationFields = (
  registration: ToolRegistration | undefined,
): {
  readonly [TOOL_REGISTRATION]?: ToolRegistration;
  readonly registration?: ToolRegistration;
  readonly workflowProgram?: WorkflowProgramOptions;
} => {
  const workflowProgram = programOf(registration);
  return {
    ...(registration !== undefined && { [TOOL_REGISTRATION]: registration, registration }),
    ...(workflowProgram !== undefined && { workflowProgram }),
  };
};

export function* registrations(stack: HarnessStack): IterableIterator<RegisteredToolEntry> {
  for (const layer of stack.layers) {
    if (layer.staticTools === undefined) continue;
    for (const [name, { definition }] of layer.staticTools) {
      const registration = registrationOf(definition);
      if (registration !== undefined) yield { definition, name, registration };
    }
  }
}
