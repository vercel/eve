import { eveGlobal } from "#shared/eve-global.js";
import { readStampedPackageVersion } from "#shared/stamped-package-version.js";
import { EVE_PACKAGE_NAME } from "#shared/package-name.js";
import type { LanguageModel, ModelMessage, ToolSet, UserContent } from "ai";

import type { ApprovalResponse, ApprovalResponseAuth } from "#approval/definition.js";
import {
  activeAlsContext,
  type ContextContainer,
  contextScopeValue,
  withContextScopeValue,
} from "#context/container.js";
import { ContextKey, type ContextAccessor, type ContextReader } from "#context/key.js";
import type { ModelProfile, NativeCompactionProfile } from "#execution/model-port/prompt-cache.js";
import type { ModelCredentialFailure } from "#execution/model-port/call/errors.js";
import type { AuthorizationSignal } from "#harness/authorization.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { SignInWaiter } from "#harness/hitl/sign-ins.js";
import type {
  HarnessSession,
  HarnessStepInput,
  SessionPublication,
  SignInCompletions,
} from "#harness/types.js";
import type {
  ScopedAuthorization,
  ScopedAuthorizationRequiredError,
} from "#shared/authorization-errors.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { RuntimeIdentity } from "#protocol/session-events/families/session.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { RenderAttachment } from "#shared/harness-definition.js";
import type { Answer } from "#shared/input.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { RuntimeSandboxSession, SandboxSession } from "#shared/sandbox-session.js";
import type { RemoteAgentBinding, SessionAuthContext } from "#shared/session-types.js";
import type { WebSearchSelection } from "#shared/web-search.js";
import type { ApprovedCall, ToolContext } from "#tools/definition.js";

export interface TelemetryHost {
  inspectError?(error: unknown): string;
  recordErrorOnActiveSpan(message: string, fields?: Readonly<Record<string, unknown>>): void;
  redactsErrorContent?(): boolean;
  packageUserAgent?(): string;
  redactSpanAttributes?(
    key: string,
    value: string | number | boolean | readonly string[] | readonly number[] | readonly boolean[],
    context: { readonly spanName: string },
  ):
    | string
    | number
    | boolean
    | readonly string[]
    | readonly number[]
    | readonly boolean[]
    | undefined;
}

export interface ResolvedTelemetryHost extends TelemetryHost {
  packageUserAgent(): string;
}

export interface SandboxLifecyclePort {
  readonly bindSandboxAbortSignal?: <TSession extends SandboxSession>(
    session: TSession,
    abortSignal: AbortSignal,
  ) => TSession;
  readonly forwardSessionFastPaths?: <Target extends object>(
    source: object,
    target: Target,
    wrapSignal?: (signal: AbortSignal | undefined) => AbortSignal,
  ) => Target;
  readonly isSandboxFrameworkTool?: (toolName: string) => boolean;
  readonly wrapSandboxLifecycle?: <Session extends SandboxSession>(
    sandbox: Session,
    deleteSandbox: RuntimeSandboxSession["delete"],
    stop: () => Promise<void>,
  ) => Session & Pick<RuntimeSandboxSession, "delete" | "stop">;
}

export interface AttachmentStager {
  hydrateSandboxAttachments(
    messages: readonly ModelMessage[],
    ctx: ContextAccessor,
    render: RenderAttachment,
  ): Promise<ModelMessage[]>;
  stageAttachmentsToSandbox(
    message: string | UserContent,
    ctx: ContextAccessor,
  ): Promise<string | UserContent>;
  stageHistoryAttachments(
    messages: readonly HarnessModelMessage[],
    ctx: ContextAccessor,
  ): Promise<HarnessModelMessage[]>;
  stageToolResultMedia<T extends ModelMessage>(
    messages: readonly T[],
    ctx: ContextAccessor,
    options?: { readonly mode?: "sandbox" | "inline" },
  ): Promise<T[]>;
}

export interface WebSearchProviderPort {
  resolveWebSearchBackend(profile: ModelProfile, selection?: WebSearchSelection): string | null;
  resolveWebSearchProviderTool(
    backend: string,
    selection?: WebSearchSelection,
  ): Promise<ToolSet[string]>;
}

export interface CredentialedModel {
  readonly model: LanguageModel;
  readonly renew?: (rejection: unknown) => Promise<void>;
  readonly scoped?: ScopedAuthorization;
}

export interface ModelCredentialsPort {
  credentialedModel(resolved: unknown): Promise<CredentialedModel>;
  credentialFailureMessage(failure: ModelCredentialFailure, view: SessionView): string;
  prepareModelSignIn(error: ScopedAuthorizationRequiredError): Promise<AuthorizationSignal>;
}

export interface ToolAuthHandle {
  readonly approval?: ApprovedCall;
  readonly getToken: ToolContext["getToken"];
  readonly requireAuth: ToolContext["requireAuth"];
  readonly run?: (execute: () => unknown) => Promise<unknown> | AsyncIterable<unknown>;
}

export interface AuthorizationCallbacksResult {
  readonly cleanup?: () => void;
  readonly session: HarnessSession;
  readonly signInCompletions?: SignInCompletions;
  readonly stepInput: HarnessStepInput | undefined;
}

export interface AuthorizationPort {
  settleEndingSignIns(
    ctx: ContextReader,
    sessionId: string,
    view: SessionView,
    events: readonly SessionEvent[],
  ): Promise<void>;
  buildApprovalResponseAuth(input: {
    readonly responder: ApprovalResponse["principal"];
    readonly scope: string;
  }): ApprovalResponseAuth;
  consumeCallbacks?(input: {
    readonly ctx: ContextContainer;
    readonly input: HarnessStepInput | undefined;
    readonly session: HarnessSession;
  }): AuthorizationCallbacksResult;
  createToolAuth?(input: {
    readonly responder?: SessionAuthContext;
    readonly scope: string;
  }): ToolAuthHandle;
  handleAuthorizationError(error: unknown): Promise<AuthorizationSignal>;
  stepSignInWaiter(ctx: ContextReader, sessionId: string): SignInWaiter | undefined;
}

export interface StepLifecycleScope {
  readonly instrumentation?: import("#harness/types.js").SessionInstrumentation;
  readonly session: HarnessSession;
  readonly signInCompletions?: SignInCompletions;
  readonly stepInput?: HarnessStepInput;
  checkpoint?(session: HarnessSession): Promise<void>;
  commit?(session: HarnessSession): Promise<HarnessSession>;
  requestedEnd?(): { readonly hook: string } | undefined;
  rollback?(error: unknown): Promise<void>;
  dispose?(): Promise<void>;
  onEnd?(reason: "completed" | "failed" | "cancelled"): Promise<void>;
  idleWakeAt?(): number | undefined;
  wrapHandleEvent?(
    handleEvent: (
      publication: import("#harness/types.js").SessionPublication,
      messages?: readonly import("ai").ModelMessage[],
    ) => Promise<void>,
  ): (
    publication: import("#harness/types.js").SessionPublication,
    messages?: readonly import("ai").ModelMessage[],
  ) => Promise<void> | void;
}

export interface StepLifecyclePort {
  seedContext?(ctx: ContextContainer): void;
  openStep?(input: {
    readonly abortSignal?: AbortSignal;
    readonly ctx: ContextContainer;
    readonly harness: import("#definitions/harness/stack-model.js").HarnessStack;
    readonly input?: HarnessStepInput;
    readonly now?: () => number;
    readonly session: HarnessSession;
  }): Promise<StepLifecycleScope>;
  onPublish?(input: {
    readonly abortSignal?: AbortSignal;
    readonly cancelTurn?: (cancel: { readonly hook: string; readonly reason?: string }) => void;
    readonly ctx: ContextContainer;
    readonly harness: import("#definitions/harness/stack-model.js").HarnessStack;
    readonly history: readonly ModelMessage[];
    readonly publication: SessionPublication;
    readonly view: SessionView;
  }): Promise<void>;
}

export interface NativeCompactionPort {
  nativeFor(model: {
    readonly provider: string;
    readonly modelId: string;
  }): NativeCompactionProfile | undefined;
  prepareNative(
    profile: ModelProfile,
    request: {
      readonly messages: readonly ModelMessage[];
      readonly providerOptions: Record<string, JsonObject> | undefined;
    },
  ): {
    readonly messages: ModelMessage[];
    readonly providerOptions: Record<string, JsonObject> | undefined;
  };
  warnUnreadable(
    profile: ModelProfile,
    messages: readonly ModelMessage[],
    model: { readonly provider: string; readonly modelId: string },
  ): string | undefined;
}

export interface ModelErrorsPort {
  describeGatewayFailure?(
    signals: import("#execution/model-port/semantic-errors/index.js").ErrorSignals,
    known: import("#execution/model-port/semantic-errors/index.js").SemanticErrorSummary | null,
  ): {
    readonly details?: JsonObject;
    readonly gatewayTerminal?: boolean;
    readonly maskedByok?: {
      readonly message?: string;
      readonly transient: boolean;
    };
    readonly rejection?: {
      readonly message: string;
      readonly name: string;
    } | null;
    readonly retryableGatewayType?: boolean;
  };
  extractWorkflowStreamWriteDetails?(error: unknown): JsonObject | null;
}

export interface GatewayModelPort {
  attributionHeaders?(
    profile: ModelProfile,
    runtimeIdentity: RuntimeIdentity | undefined,
  ): Record<string, string> | undefined;
  withTraceContext?(
    model: LanguageModel,
    profile: ModelProfile,
    createTraceContextHeaders?: () => Record<string, string> | undefined,
  ): LanguageModel;
}

export interface ProviderHostPort {
  readonly gateway?: GatewayModelPort;
  readonly modelErrors?: ModelErrorsPort;
  readonly nativeCompaction?: NativeCompactionPort;
  readonly normalizeProviderToolHistory?: (input: {
    readonly messages: readonly ModelMessage[];
    readonly providerExecutedOutcomeIds: ReadonlySet<string>;
    readonly profile?: { readonly gateway: boolean; readonly provider: string };
  }) => { readonly messages: ModelMessage[]; readonly outcomeEndsResponse: boolean };
  readonly webSearchProvider?: WebSearchProviderPort;
}

export interface AuthHostPort {
  readonly authorization?: AuthorizationPort;
  readonly modelCredentials?: ModelCredentialsPort;
}

export interface WorkflowRunAddress {
  readonly hookToken: string;
  readonly runId: string;
}

export type WorkflowRunEntry =
  | { readonly entryPoint: "execute" }
  | { readonly entryPoint: "task"; readonly taskId: string }
  | { readonly entryPoint: "serve"; readonly taskId: string };

export interface WorkflowRunStartRequest {
  readonly auth: import("#kernel/continuation.js").DetachedTaskAuthSnapshot;
  readonly callId: string;
  readonly capabilities?: import("#shared/session-types.js").SessionCapabilities;
  readonly delegated?: boolean;
  readonly entry: WorkflowRunEntry;
  readonly executeInput?: JsonValue;
  readonly hookToken: string;
  readonly input: JsonObject;
  readonly sequence: number;
  readonly sessionId?: string;
  readonly stepIndex: number;
  readonly toolName: string;
  readonly turnId: string;
  readonly workflowId: string;
}

export type RemoteAnswerDeliveryResult =
  | { readonly kind: "delivered"; readonly receipt?: string }
  | { readonly kind: "gone" };

export interface WorkflowRunsPort {
  start(request: WorkflowRunStartRequest): Promise<WorkflowRunAddress>;
  send(address: WorkflowRunAddress, command: JsonObject): Promise<boolean>;
  sendRemoteAnswer?(
    address: WorkflowRunAddress,
    input: {
      readonly idempotencyKey?: string;
      readonly remote: RemoteAgentBinding & { readonly sessionId: string };
      readonly responderAuth?: SessionAuthContext | null;
      readonly response: Answer;
    },
  ): Promise<RemoteAnswerDeliveryResult>;
  interrupt(address: WorkflowRunAddress): Promise<void>;
  stop(
    targets: readonly { readonly address: WorkflowRunAddress; readonly ends: boolean }[],
    stop: { readonly kind: "cancel" | "end"; readonly reason: string },
    options?: { readonly waitForEnd?: boolean },
  ): Promise<readonly string[] | void>;
}

export interface ExecutionHostPort {
  readonly attachments?: AttachmentStager;
  readonly sandbox?: SandboxLifecyclePort;
  readonly sessions?: import("#execution/core/sessions-port.js").ChildSessionsHostPort;
  readonly stepLifecycle?: StepLifecyclePort;
  readonly workflowRuns?: WorkflowRunsPort;
}

export interface CoreHost {
  readonly provider?: ProviderHostPort;
  readonly auth?: AuthHostPort;
  readonly host?: ExecutionHostPort;
  readonly telemetry?: TelemetryHost;
}

export type HostPorts = CoreHost;

export interface ResolvedProviderHostPort extends ProviderHostPort {
  readonly webSearchProvider: WebSearchProviderPort;
}

export interface ResolvedExecutionHostPort extends ExecutionHostPort {
  readonly attachments: AttachmentStager;
}

export interface ResolvedCoreHost {
  readonly provider: ResolvedProviderHostPort;
  readonly auth?: AuthHostPort;
  readonly host: ResolvedExecutionHostPort;
  readonly telemetry: ResolvedTelemetryHost;
}

export type ResolvedHostPorts = ResolvedCoreHost;

export class CoreHostNotRegisteredError extends Error {
  readonly port: keyof CoreHost;

  constructor(port: keyof CoreHost, detail: string) {
    super(`CoreHost port "${port}" is not registered: ${detail}`);
    this.name = "CoreHostNotRegisteredError";
    this.port = port;
  }
}

const DEFAULT_TELEMETRY: ResolvedTelemetryHost = {
  packageUserAgent: () => `${EVE_PACKAGE_NAME}/${readStampedPackageVersion() ?? "0.0.0"}`,
  recordErrorOnActiveSpan: () => {},
};

const copyMessages = async <T>(messages: readonly T[]): Promise<T[]> => [...messages];

export const NOOP_ATTACHMENTS: AttachmentStager = {
  hydrateSandboxAttachments: copyMessages,
  stageAttachmentsToSandbox: async (message) => message,
  stageHistoryAttachments: copyMessages,
  stageToolResultMedia: copyMessages,
};

const failWebSearch = (): never => {
  throw new CoreHostNotRegisteredError(
    "provider",
    "Provider-native web search tools require the full eve host or a registered provider.webSearchProvider.",
  );
};

const DEFAULT_WEB_SEARCH_PROVIDER: WebSearchProviderPort = {
  resolveWebSearchBackend: failWebSearch,
  resolveWebSearchProviderTool: failWebSearch,
};

interface ScopedHostState {
  readonly raw: CoreHost;
  readonly resolved: ResolvedCoreHost;
}

export function coreHostRealmFor(frame: unknown): string {
  return typeof frame === "string" && /\.ts(?::\d|$)/.test(frame) ? ":src" : "";
}

function currentModuleFrame(): string | undefined {
  const stack = new Error().stack;
  if (typeof stack !== "string") return undefined;
  const lines = stack.split("\n");
  return lines[0]?.startsWith("Error") ? lines[1] : lines[0];
}

export const CORE_HOST_REALM = coreHostRealmFor(currentModuleFrame());
const CORE_HOST_SCOPE = Symbol.for(`eve.core-host${CORE_HOST_REALM}`);

function resolveTelemetry(t: TelemetryHost | undefined): ResolvedTelemetryHost {
  if (t === undefined) return DEFAULT_TELEMETRY;
  const out: ResolvedTelemetryHost = {
    packageUserAgent: (t.packageUserAgent ?? DEFAULT_TELEMETRY.packageUserAgent).bind(t),
    recordErrorOnActiveSpan: t.recordErrorOnActiveSpan.bind(t),
  };
  if (t.inspectError) out.inspectError = t.inspectError.bind(t);
  if (t.redactsErrorContent) out.redactsErrorContent = t.redactsErrorContent.bind(t);
  if (t.redactSpanAttributes) out.redactSpanAttributes = t.redactSpanAttributes.bind(t);
  return out;
}

export function resolveCoreHost(host: CoreHost): ResolvedCoreHost {
  return {
    ...(host.auth !== undefined && { auth: host.auth }),
    host: { ...host.host, attachments: host.host?.attachments ?? NOOP_ATTACHMENTS },
    provider: {
      ...host.provider,
      webSearchProvider: host.provider?.webSearchProvider ?? DEFAULT_WEB_SEARCH_PROVIDER,
    },
    telemetry: resolveTelemetry(host.telemetry),
  };
}

const hostState = eveGlobal(`eve.core-host-state${CORE_HOST_REALM}`, () => ({
  active: {} as CoreHost,
  resolved: resolveCoreHost({}),
}));

export function mergeCoreHost(base: CoreHost | undefined, patch: Partial<CoreHost>): CoreHost {
  const out: Record<string, unknown> = {};
  for (const key of ["provider", "auth", "host", "telemetry"] as const) {
    const a = base?.[key];
    const b = patch[key];
    if (a || b) out[key] = a && b ? { ...a, ...b } : (b ?? a);
  }
  return out as CoreHost;
}

export function registerCoreHost(patch: Partial<CoreHost>): void {
  hostState.active = mergeCoreHost(hostState.active, patch);
  hostState.resolved = resolveCoreHost(hostState.active);
}

const scopedHostStates = new WeakMap<HostPorts, ScopedHostState>();

function scopedHostStateOf(host: HostPorts): ScopedHostState {
  const cached = scopedHostStates.get(host);
  if (cached !== undefined) return cached;
  const created: ScopedHostState = { raw: host, resolved: resolveCoreHost(host) };
  scopedHostStates.set(host, created);
  return created;
}

export function withCoreHost<T>(host: HostPorts, run: () => T): T {
  const current = contextScopeValue<ScopedHostState>(CORE_HOST_SCOPE);
  if (current?.raw === host) return run();
  return withContextScopeValue(CORE_HOST_SCOPE, scopedHostStateOf(host), run);
}

function selectCoreHostState(ctx?: Pick<ContextReader, "get">): ScopedHostState {
  const explicit = ctx?.get(CoreHostKey);
  if (explicit !== undefined) return { raw: explicit, resolved: explicit };
  const scoped = contextScopeValue<ScopedHostState>(CORE_HOST_SCOPE);
  if (scoped !== undefined) return scoped;
  const active = ctx === undefined ? activeAlsContext()?.get(CoreHostKey) : undefined;
  if (active !== undefined) return { raw: active, resolved: active };
  return { raw: hostState.active, resolved: hostState.resolved };
}

export function coreHost(ctx?: Pick<ContextReader, "get">): CoreHost {
  return selectCoreHostState(ctx).raw;
}

export const CoreHostKey = /*#__PURE__*/ new ContextKey<ResolvedCoreHost>("eve.coreHost", {
  persistence: "virtual",
});

export function hostOf(ctx?: Pick<ContextReader, "get">): CoreHost {
  return selectCoreHostState(ctx).raw;
}

export function resolvedCoreHost(ctx?: Pick<ContextReader, "get">): ResolvedCoreHost {
  return selectCoreHostState(ctx).resolved;
}
