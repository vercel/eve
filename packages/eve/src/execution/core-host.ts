import { readStampedPackageVersion } from "#internal/application/stamped-package-version.js";
import { EVE_PACKAGE_NAME } from "#internal/package-name.js";
import type { LanguageModel, ModelMessage, ProviderMetadata, ToolSet, UserContent } from "ai";
import type { StandardSchemaV1 } from "#compiled/@standard-schema/spec/index.js";

import type { ApprovalResponse, ApprovalResponseAuth } from "#approval/definition.js";
import { contextScopeValue, withContextScopeValue } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import type { ModelChoice } from "#definitions/harness/stack.js";
import type { ModelProfile } from "#execution/model-port/model-profile.js";
import type { SessionStore, StepRuntime } from "#execution/step-session.js";
import type { CoordinationToolCall } from "#execution/tool-port/coordination.js";
import type { Clearance } from "#harness/clearance.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { Transition } from "#harness/session-machine/commit.js";
import type { RuntimeWait } from "#harness/session-machine/view.js";
import type { SignInWaiter } from "#harness/hitl/sign-ins.js";
import type { HarnessSession, HarnessToolLookup, StepResult } from "#harness/types.js";
import type { CompiledBundle } from "#runtime/sessions/session-agent-key.js";
import type { SessionAgent, SessionAgentReference } from "#runtime/sessions/session-agent.js";
import type {
  ScopedAuthorization,
  ScopedAuthorizationRequiredError,
} from "#shared/authorization-errors.js";
import type { JsonObject } from "#shared/json.js";
import type { SandboxSession } from "#shared/sandbox-session.js";
import type { WebSearchSelection } from "#shared/web-search.js";
import type { PromotedTaskCall } from "#tools/task-handoff.js";
import type { ToolModelOutputContext } from "#tools/model-output.js";

export interface TelemetryHost {
  recordErrorOnActiveSpan(message: string, fields?: Readonly<Record<string, unknown>>): void;
  packageUserAgent?(): string;
}

export interface ResolvedTelemetryHost {
  recordErrorOnActiveSpan(message: string, fields?: Readonly<Record<string, unknown>>): void;
  packageUserAgent(): string;
}

export interface AttachmentStager {
  readonly bindSandboxAbortSignal?: <TSession extends SandboxSession>(
    session: TSession,
    abortSignal: AbortSignal,
  ) => TSession;
  readonly forwardSessionFastPaths?: <Target extends object>(
    source: object,
    target: Target,
    wrapSignal?: (signal: AbortSignal | undefined) => AbortSignal,
  ) => Target;
  hydrateSandboxAttachments(messages: readonly ModelMessage[]): Promise<ModelMessage[]>;
  moveToolResultFilesToUserMessages(messages: readonly ModelMessage[]): ModelMessage[];
  stageAttachmentsToSandbox(message: string | UserContent): Promise<string | UserContent>;
  stageHistoryAttachments(messages: readonly HarnessModelMessage[]): Promise<HarnessModelMessage[]>;
  stageToolResultMedia<T extends ModelMessage>(messages: readonly T[]): Promise<T[]>;
}

export type RawJsonSchemaValidatorFactory = (
  schema: JsonObject,
  check: ((value: unknown) => string | undefined) | undefined,
) => (value: unknown) => StandardSchemaV1.Result<unknown>;

export interface ProviderToolAdapter {
  readonly backend: string;
  readonly frameworkToolName: string;
  readonly upstreamTypes: readonly string[];
  createTool(): Promise<ToolSet[string]> | ToolSet[string];
}

export interface WebSearchProviderPort {
  resolveWebSearchBackend(profile: ModelProfile, selection?: WebSearchSelection): string | null;
  resolveWebSearchProviderTool(backend: string): Promise<ToolSet[string]>;
}

export interface CredentialedModelPort {
  readonly model: LanguageModel;
  readonly renew?: (rejection: unknown) => Promise<void>;
  readonly scoped?: ScopedAuthorization;
}

export interface ModelCredentialsPort {
  credentialedModel(resolved: unknown): Promise<CredentialedModelPort>;
  failModelCredential(
    runtime: StepRuntime,
    store: SessionStore,
    code: string,
    cause: unknown,
    scoped?: ScopedAuthorization,
  ): Promise<StepResult>;
  pauseForModelSignIn(
    runtime: StepRuntime,
    store: SessionStore,
    error: ScopedAuthorizationRequiredError,
    beforePark?: () => Promise<void>,
  ): Promise<StepResult>;
}

export interface SessionAgentResolver {
  resolveSessionAgent(reference: SessionAgentReference): Promise<SessionAgent>;
  adoptLegacyStateLayout(
    data: Record<string, unknown>,
    bundle: CompiledBundle,
  ): Promise<Record<string, unknown>>;
}

export interface BackgroundDispatch {
  readonly calls: readonly CoordinationToolCall[];
  readonly clearances: Readonly<Record<string, Clearance>>;
  readonly owner?: string;
  readonly promoted?: readonly PromotedTaskCall[];
  readonly tools: HarnessToolLookup;
  readonly turnId: string;
}

export interface BackgroundDispatchResult {
  readonly requests: RuntimeWait["tasks"];
  readonly session: HarnessSession;
}

export interface BackgroundTasksPort {
  appendTaskContext(input: {
    readonly messages: readonly HarnessModelMessage[];
    readonly outputContext: (toolName: string, callId: string) => ToolModelOutputContext;
    readonly session: HarnessSession;
    readonly tools: HarnessToolLookup | (() => Promise<HarnessToolLookup>);
  }): Promise<{
    readonly messages: readonly HarnessModelMessage[];
    readonly session: HarnessSession;
  }>;
  clearTaskResults(session: HarnessSession): HarnessSession;
  dispatchCalls(session: HarnessSession, dispatch: BackgroundDispatch): BackgroundDispatchResult;
  renderFinalOutputWhileWorkingError(workingTasks: readonly string[]): string;
  workingTaskIds(session: HarnessSession): readonly string[];
}

export interface HitlExtrasPort {
  applyEndingSignIns(
    ctx: ContextReader,
    store: Pick<SessionStore, "apply" | "session" | "view">,
    change: Transition,
    messages?: readonly ModelMessage[],
  ): Promise<void>;
  buildApprovalResponseAuth(input: {
    readonly responder: ApprovalResponse["principal"];
    readonly scope: string;
  }): ApprovalResponseAuth;
  handleApprovalResponsePolicyError(error: unknown): Promise<unknown>;
  stepSignInWaiter(ctx: ContextReader, sessionId: string): SignInWaiter | undefined;
}

export interface DecideRunnerOutput {
  readonly answers: Readonly<Record<string, unknown>>;
  readonly providerMetadata?: ProviderMetadata;
  readonly usage: {
    readonly inputTokens: number | undefined;
    readonly outputTokens: number | undefined;
    readonly totalTokens: number | undefined;
  };
}

export type DecideRunner = (options: unknown, purpose: string) => Promise<DecideRunnerOutput>;

export interface CoreHost {
  readonly telemetry?: TelemetryHost;
  readonly attachments?: AttachmentStager;
  readonly providerTools?: ReadonlyMap<string, ProviderToolAdapter>;
  readonly webSearchProvider?: WebSearchProviderPort;
  readonly modelCredentials?: ModelCredentialsPort;
  readonly resolveDynamicModel?: (
    result: unknown,
    ctx: ContextReader,
  ) => Promise<{ readonly choice: ModelChoice; readonly live?: ModelChoice }>;
  readonly sessionAgentResolver?: SessionAgentResolver;
  readonly backgroundTasks?: BackgroundTasksPort;
  readonly hitlExtras?: HitlExtrasPort;
  readonly rawJsonSchemaValidator?: RawJsonSchemaValidatorFactory;
  readonly decideRunner?: DecideRunner;
}

export type HostPorts = CoreHost;

type DefaultedPort =
  | "attachments"
  | "backgroundTasks"
  | "decideRunner"
  | "providerTools"
  | "webSearchProvider";

export type ResolvedCoreHost = { readonly [K in DefaultedPort]-?: NonNullable<CoreHost[K]> } & {
  readonly telemetry: ResolvedTelemetryHost;
};

export type ResolvedHostPorts = ResolvedCoreHost;

export class CoreHostNotRegisteredError extends Error {
  readonly port: keyof CoreHost;

  constructor(port: keyof CoreHost, detail: string) {
    super(`CoreHost port "${port}" is not registered: ${detail}`);
    this.name = "CoreHostNotRegisteredError";
    this.port = port;
  }
}

function failClosed(port: keyof CoreHost, detail: string): never {
  throw new CoreHostNotRegisteredError(port, detail);
}

const DEFAULT_TELEMETRY: ResolvedTelemetryHost = {
  packageUserAgent: () => `${EVE_PACKAGE_NAME}/${readStampedPackageVersion() ?? "0.0.0"}`,
  recordErrorOnActiveSpan: () => {},
};

const WEB_SEARCH_UNREGISTERED =
  "Provider-native web search tools require the full eve host or a registered webSearchProvider.";

const ATTACHMENTS_UNREGISTERED =
  "Sandbox attachment staging requires the full eve host or an explicit HostPorts.attachments port.";

const UNREGISTERED_ATTACHMENTS: AttachmentStager = {
  hydrateSandboxAttachments: () => failClosed("attachments", ATTACHMENTS_UNREGISTERED),
  moveToolResultFilesToUserMessages: () => failClosed("attachments", ATTACHMENTS_UNREGISTERED),
  stageAttachmentsToSandbox: () => failClosed("attachments", ATTACHMENTS_UNREGISTERED),
  stageHistoryAttachments: () => failClosed("attachments", ATTACHMENTS_UNREGISTERED),
  stageToolResultMedia: () => failClosed("attachments", ATTACHMENTS_UNREGISTERED),
};

export const NOOP_ATTACHMENTS: AttachmentStager = {
  hydrateSandboxAttachments: async (messages) => [...messages],
  moveToolResultFilesToUserMessages: (messages) => [...messages],
  stageAttachmentsToSandbox: async (message) => message,
  stageHistoryAttachments: async (messages) => [...messages],
  stageToolResultMedia: async (messages) => [...messages],
};

const DEFAULT_CORE_HOST: ResolvedCoreHost = {
  attachments: NOOP_ATTACHMENTS,
  backgroundTasks: {
    appendTaskContext: async (input) => ({ messages: [], session: input.session }),
    clearTaskResults: (session) => session,
    dispatchCalls: (session, dispatch) =>
      dispatch.calls.length === 0 && (dispatch.promoted?.length ?? 0) === 0
        ? { requests: [], session }
        : failClosed("backgroundTasks", "Workflow task dispatch requires the full eve host."),
    renderFinalOutputWhileWorkingError: (workingTasks) =>
      `Background tasks are still running (${workingTasks.join(", ")}).`,
    workingTaskIds: () => [],
  },
  decideRunner: () =>
    failClosed("decideRunner", "decide() requires the full eve host or a registered decideRunner."),
  providerTools: new Map(),
  telemetry: DEFAULT_TELEMETRY,
  webSearchProvider: {
    resolveWebSearchBackend: () => failClosed("webSearchProvider", WEB_SEARCH_UNREGISTERED),
    resolveWebSearchProviderTool: () => failClosed("webSearchProvider", WEB_SEARCH_UNREGISTERED),
  },
};

interface ScopedHostState {
  readonly raw: CoreHost;
  readonly resolved: ResolvedCoreHost;
}

const CORE_HOST_SCOPE = Symbol.for("eve.core-host");

let activeHost: CoreHost = {};
let resolvedHost: ResolvedCoreHost = {
  ...DEFAULT_CORE_HOST,
  attachments: UNREGISTERED_ATTACHMENTS,
};

export function resolveCoreHost(host: CoreHost): ResolvedCoreHost {
  return {
    attachments: host.attachments ?? DEFAULT_CORE_HOST.attachments,
    backgroundTasks: host.backgroundTasks ?? DEFAULT_CORE_HOST.backgroundTasks,
    decideRunner: host.decideRunner ?? DEFAULT_CORE_HOST.decideRunner,
    providerTools: host.providerTools ?? DEFAULT_CORE_HOST.providerTools,
    telemetry:
      host.telemetry === undefined
        ? DEFAULT_TELEMETRY
        : {
            packageUserAgent: host.telemetry.packageUserAgent ?? DEFAULT_TELEMETRY.packageUserAgent,
            recordErrorOnActiveSpan: host.telemetry.recordErrorOnActiveSpan,
          },
    webSearchProvider: host.webSearchProvider ?? DEFAULT_CORE_HOST.webSearchProvider,
  };
}

export function registerCoreHost(patch: Partial<CoreHost>): void {
  activeHost = {
    ...activeHost,
    ...patch,
    ...(patch.telemetry !== undefined && {
      telemetry: { ...activeHost.telemetry, ...patch.telemetry },
    }),
    ...(patch.providerTools !== undefined && {
      providerTools: new Map([...(activeHost.providerTools ?? []), ...patch.providerTools]),
    }),
  };
  resolvedHost = {
    ...resolveCoreHost(activeHost),
    ...(activeHost.attachments === undefined && { attachments: UNREGISTERED_ATTACHMENTS }),
  };
}

export function withCoreHost<T>(host: HostPorts, run: () => T): T {
  return withContextScopeValue(
    CORE_HOST_SCOPE,
    { raw: host, resolved: resolveCoreHost(host) } satisfies ScopedHostState,
    run,
  );
}

export function coreHost(): CoreHost {
  return contextScopeValue<ScopedHostState>(CORE_HOST_SCOPE)?.raw ?? activeHost;
}

export function resolvedCoreHost(): ResolvedCoreHost {
  return contextScopeValue<ScopedHostState>(CORE_HOST_SCOPE)?.resolved ?? resolvedHost;
}

export function coreAttachments(): AttachmentStager {
  return resolvedCoreHost().attachments;
}
