import type { Approval } from "#approval/definition.js";
import type { HarnessStack } from "#definitions/harness/stack.js";
import type { CoreSubagentDefinition } from "#embed/bare-core-agent.js";
import type { StackContinuationBuilder } from "#execution/core/continuation-driver.js";
import type { WorkflowProgramOptions } from "#execution/core/workflow-entry-point.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type {
  CoreDurableToolBody,
  DurableToolBody,
  DurableToolOutcome,
} from "#hosts/fenced/durable-tools.js";
import type { ContinuationSteerPolicy } from "#kernel/continuation.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { Route, StepCatalog } from "#shared/step-catalog.js";

export interface DurableBatchCallRecord {
  readonly callId: string;
  readonly id: string;
  readonly input: JsonValue;
  readonly name: string;
  readonly outcome: DurableToolOutcome;
}

export interface DurableCancelView {
  readonly batches: readonly {
    readonly batchId: string;
    readonly calls: readonly DurableBatchCallRecord[];
  }[];
  readonly cursor?: JsonValue;
  readonly input: JsonValue;
}

export interface DurableCancelProjection {
  readonly isError?: boolean;
  readonly output: JsonValue;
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

export interface FullDurableSpec {
  readonly admission?: DurableToolAdmission;
  readonly onCancel?: (view: DurableCancelView) => DurableCancelProjection;
  readonly program?: WorkflowProgramOptions & { readonly tools: true };
  readonly run: DurableToolBody<any>;
}

export type DurableRegistration = {
  readonly kind: "durable";
  readonly onSteer: ContinuationSteerPolicy;
} & (
  | { readonly build?: never; readonly mode: "external"; readonly run?: never }
  | {
      readonly build: StackContinuationBuilder;
      readonly mode: "lean";
      readonly run: CoreDurableToolBody<any>;
    }
  | ({
      readonly build: StackContinuationBuilder;
      readonly mode: "full";
    } & FullDurableSpec)
);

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
  registration?.kind === "durable" && registration.mode === "full"
    ? registration.program
    : undefined;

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
