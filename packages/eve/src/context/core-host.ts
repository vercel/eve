import { eveGlobal } from "#shared/eve-global.js";
import { readStampedPackageVersion } from "#shared/stamped-package-version.js";
import { EVE_PACKAGE_NAME } from "#shared/package-name.js";
import type { LanguageModel, ModelMessage, ToolSet, UserContent } from "ai";

import type { ApprovalResponse, ApprovalResponseAuth } from "#approval/definition.js";
import {
  type ContextContainer,
  contextScopeValue,
  withContextScopeValue,
} from "#context/container.js";
import type { ContextAccessor, ContextReader } from "#context/key.js";
import type { ModelProfile } from "#execution/model-port/model-profile.js";
import type { ModelCredentialFailure } from "#execution/model-port/call/errors.js";
import type { CoordinationToolCall } from "#execution/tool-port/coordination.js";
import type { AuthorizationSignal } from "#harness/authorization.js";
import type { Clearance } from "#harness/clearance.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { RuntimeWait } from "#harness/session-machine/view.js";
import type { SignInWaiter } from "#harness/hitl/sign-ins.js";
import type {
  HarnessSession,
  HarnessStepInput,
  HarnessToolLookup,
  SessionPublication,
  SignInCompletions,
} from "#harness/types.js";
import type { CompiledBundle } from "#runtime/sessions/session-agent-key.js";
import type { SessionAgent, SessionAgentReference } from "#runtime/sessions/session-agent.js";
import type {
  ScopedAuthorization,
  ScopedAuthorizationRequiredError,
} from "#shared/authorization-errors.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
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
  hydrateSandboxAttachments(
    messages: readonly ModelMessage[],
    ctx: ContextAccessor,
  ): Promise<ModelMessage[]>;
  moveToolResultFilesToUserMessages(messages: readonly ModelMessage[]): ModelMessage[];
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
  ): Promise<T[]>;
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
  credentialFailureMessage(failure: ModelCredentialFailure, view: SessionView): string;
  prepareModelSignIn(error: ScopedAuthorizationRequiredError): Promise<AuthorizationSignal>;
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
  handleAuthorizationError(error: unknown): Promise<AuthorizationSignal>;
  stepSignInWaiter(ctx: ContextReader, sessionId: string): SignInWaiter | undefined;
}

export interface StepLifecycleScope {
  readonly session: HarnessSession;
  readonly signInCompletions?: SignInCompletions;
  readonly stepInput?: HarnessStepInput;
  checkpoint?(session: HarnessSession): Promise<void>;
  commit(session: HarnessSession): Promise<HarnessSession>;
  requestedEnd?(): { readonly hook: string } | undefined;
  rollback(error: unknown): Promise<void>;
  dispose(): Promise<void>;
  onEnd?(reason: "completed" | "failed" | "cancelled"): Promise<void>;
  idleWakeAt?(): number | undefined;
}

export interface StepLifecyclePort {
  openStep?(input: {
    readonly abortSignal?: AbortSignal;
    readonly agent: SessionAgent;
    readonly ctx: ContextContainer;
    readonly input?: HarnessStepInput;
    readonly now?: () => number;
    readonly session: HarnessSession;
  }): Promise<StepLifecycleScope>;
  onPublish?(input: {
    readonly abortSignal?: AbortSignal;
    readonly cancelTurn?: (cancel: { readonly hook: string; readonly reason?: string }) => void;
    readonly ctx: ContextContainer;
    readonly history: readonly ModelMessage[];
    readonly publication: SessionPublication;
    readonly view: SessionView;
  }): Promise<void>;
}

export interface CoreHost {
  readonly telemetry?: TelemetryHost;
  readonly attachments?: AttachmentStager;
  readonly webSearchProvider?: WebSearchProviderPort;
  readonly modelCredentials?: ModelCredentialsPort;
  readonly sessionAgentResolver?: SessionAgentResolver;
  readonly backgroundTasks?: BackgroundTasksPort;
  readonly authorization?: AuthorizationPort;
  readonly stepLifecycle?: StepLifecyclePort;
}

export type HostPorts = CoreHost;

type DefaultedPort = "attachments" | "backgroundTasks" | "webSearchProvider";

export type ResolvedCoreHost = { readonly [K in DefaultedPort]-?: NonNullable<CoreHost[K]> } & {
  readonly telemetry: ResolvedTelemetryHost;
  readonly modelCredentials?: ModelCredentialsPort;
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

const CORE_HOST_REALM = import.meta.url.endsWith(".ts") ? ":src" : "";
const CORE_HOST_SCOPE = Symbol.for(`eve.core-host${CORE_HOST_REALM}`);

const hostState = eveGlobal(`eve.core-host-state${CORE_HOST_REALM}`, () => ({
  active: {} as CoreHost,
  resolved: {
    ...DEFAULT_CORE_HOST,
    attachments: UNREGISTERED_ATTACHMENTS,
  } as ResolvedCoreHost,
}));

export function resolveCoreHost(host: CoreHost): ResolvedCoreHost {
  return {
    attachments: host.attachments ?? DEFAULT_CORE_HOST.attachments,
    modelCredentials: host.modelCredentials,
    backgroundTasks: host.backgroundTasks ?? DEFAULT_CORE_HOST.backgroundTasks,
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
  hostState.active = {
    ...hostState.active,
    ...patch,
    ...(patch.telemetry !== undefined && {
      telemetry: { ...hostState.active.telemetry, ...patch.telemetry },
    }),
  };
  hostState.resolved = {
    ...resolveCoreHost(hostState.active),
    ...(hostState.active.attachments === undefined && { attachments: UNREGISTERED_ATTACHMENTS }),
  };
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

export function coreHost(): CoreHost {
  return contextScopeValue<ScopedHostState>(CORE_HOST_SCOPE)?.raw ?? hostState.active;
}

export function resolvedCoreHost(): ResolvedCoreHost {
  return contextScopeValue<ScopedHostState>(CORE_HOST_SCOPE)?.resolved ?? hostState.resolved;
}

export function coreAttachments(): AttachmentStager {
  return resolvedCoreHost().attachments;
}
