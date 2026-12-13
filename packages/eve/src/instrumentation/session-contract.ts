import type { ModelMessage, SystemModelMessage, TelemetryOptions } from "ai";
import type { DeliverHookPayload } from "#channel/types.js";
import type { ConversationEnvironment } from "#context/conversation-context.js";
import type { TurnPosition } from "#harness/session-machine/view.js";
import type { HandleEventFn, HarnessSession } from "#harness/types.js";
import type {
  InstrumentationScope,
  InstrumentationTraceContext,
} from "#instrumentation/lifecycle.js";
import type { TraceContext } from "#protocol/session-events/families/session.js";

export interface AttemptPlace {
  readonly runId: string;
  readonly turnId?: string;
  readonly stepIndex?: number;
  readonly attempt: number;
}

export interface StepHandleEventInput {
  readonly deliveryInput?: DeliverHookPayload;
  readonly isFrameworkTool?: (name: string) => boolean;
  readonly functionId?: string;
  readonly environment?: ConversationEnvironment;
  readonly handleEvent?: HandleEventFn;
  readonly scheduleId?: string;
  readonly title?: string;
  readonly relayed?: boolean;
}

export interface StepPreambleInput {
  readonly sequence: number;
  readonly sessionStarted: boolean;
  readonly traceContext?: TraceContext;
  readonly turnId?: string;
}

export interface StepRuntimeContextInput {
  readonly attempt: number;
  readonly emissionState: TurnPosition;
  readonly environment: string;
  readonly modelInput: {
    readonly instructions: string | SystemModelMessage | readonly SystemModelMessage[] | undefined;
    readonly messages: readonly ModelMessage[];
  };
  readonly session: HarnessSession;
}

interface InstrumentedStepSession {
  readonly sessionId: string;
  readonly state?: Readonly<Record<string, unknown>>;
}

export interface InstrumentationStepScope<TSession> {
  readonly gatewayTraceContextHeaders?: () => Record<string, string> | undefined;
  readonly createHandleEvent: (input: StepHandleEventInput) => HandleEventFn | undefined;
  readonly prepareAttempt: (
    input: AttemptPlace & {
      readonly isFrameworkTool?: (name: string) => boolean;
      readonly runtimeContext?: Readonly<Record<string, unknown>>;
    },
  ) => PreparedInstrumentationAttempt;
  readonly preparePreamble: (input: StepPreambleInput) => Promise<TraceContext | undefined>;
  readonly recordError: (error: unknown) => void;
  readonly resolveRuntimeContext: (
    input: StepRuntimeContextInput,
  ) => Record<string, unknown> | undefined;
  readonly session: TSession;
  readonly setTurnId: (turnId: string) => void;
  readonly telemetry: () => TelemetryOptions | undefined;
  readonly traceContext?: InstrumentationTraceContext;
}

export interface PreparedInstrumentationAttempt {
  readonly onLanguageModelCallEnd: (event: {
    readonly callId: string;
    readonly providerMetadata?: Readonly<Record<string, unknown>>;
  }) => void;
  readonly scope: InstrumentationScope;
  readonly telemetry: TelemetryOptions | undefined;
}

export interface SessionInstrumentation {
  readonly installAiSdkWarningLogger: () => void;
  readonly runStep: <TSession extends InstrumentedStepSession, TResult>(
    input: {
      readonly environment: string;
      readonly eveVersion: string;
      readonly hasInput: boolean;
      readonly session: TSession;
    },
    execute: (scope: InstrumentationStepScope<TSession>) => Promise<TResult>,
  ) => Promise<TResult>;
}
