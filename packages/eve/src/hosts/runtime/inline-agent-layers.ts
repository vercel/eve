import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { LanguageModel } from "ai";

import { strictestApproval, withAgentApprovalOnEntries } from "#approval/agent.js";
import type { ApprovalPolicy } from "#approval/definition.js";
import type { StepLifecyclePort, StepLifecycleScope } from "#context/core-host.js";
import { ContextKey } from "#context/key.js";
import { createLogger } from "#context/logging.js";
import {
  AgentIdentityKey,
  ChannelInstrumentationKey,
  ConnectionRegistryKey,
  SandboxKey,
  SandboxTerminalCleanupKey,
  SessionIdKey,
  SessionKey,
} from "#context/keys.js";
import { McpToolCatalogAgentScopeKey } from "#connections/runtime/mcp-tool-catalog-cache.js";
import {
  connectionProvider,
  createStepConnectionRegistry,
} from "#execution/session/step-scope/providers/connection.js";
import {
  createStepSandboxAccess,
  sandboxProvider,
} from "#execution/session/step-scope/providers/sandbox.js";
import { sessionProvider } from "#execution/session/step-scope/providers/session.js";
import {
  getBoundSandboxEnvironment,
  getSandboxEnvironmentRuntime,
  isSandboxEnvironment,
  type SandboxEnvironmentIdentity,
  type SandboxSelector,
} from "#context/sandbox-environment.js";
import { isDefinedAgent, type DefinedAgent } from "#definitions/authoring/agent.js";
import type {
  InternalAgentDefinition as AgentDefinition,
  InlineInstructionsDefinition,
  InlineMemoryDefinition,
  InlineSandboxDefinition,
  InlineSkillsDefinition,
  InlineSubagentDefinition,
} from "./blueprint.js";
import { assertHookForm } from "#definitions/authoring/hook.js";
import {
  defineInstructions,
  type InstructionsDefinition,
} from "#definitions/authoring/instructions.js";
import { defineSandbox } from "#definitions/authoring/sandbox.js";
import {
  authoredEvaluate,
  cachedSlot,
  digestOf,
  dynamicSlotLayer,
  installStack,
  mergeAnnouncements,
  mergeSkills,
  readDefinitionsState,
  runEffects,
} from "#definitions/cached-slot.js";
import { catalogLayerFor } from "#compiler/stack/catalog.js";
import { approvalsLayer } from "#compiler/stack/compiled-stack.js";
import { connectionLayer, connectionsLayer } from "#compiler/stack/connections.js";
import {
  DynamicModelSelectionError,
  section,
  SECTION_ORDER,
  type HarnessLayer,
  type ModelChoice,
} from "#definitions/harness/stack.js";
import { hookLayer } from "#compiler/stack/hooks.js";
import { dynamicInstructionsLayer } from "#compiler/stack/instructions.js";
import { skillLayer } from "#compiler/stack/skills.js";
import { dynamicEvaluate, isDynamicSentinel } from "#dynamic/definition.js";
import {
  bindCoreAgentStepLifecycle,
  coreAgentStepLifecycleOf,
  type CoreAgentInput,
  type CoreSubagentDefinition,
} from "#embed/core-agent.js";
import { matchAuthorizationCallbacks } from "#execution/authorization-callback-match.js";
import { CallbackBaseUrlKey } from "#execution/hitl/authorization-attempts.js";
import { ResumeSignInKey } from "#execution/hitl/sign-in-callbacks.js";
import type { WrittenEvent } from "#protocol/session-event.js";
import { formatAvailableSkillsSection, skillFilePath } from "#execution/skills/instructions.js";
import { PendingAuthorizationResultKey } from "#harness/authorization.js";
import { readHitlState } from "#harness/hitl/index.js";
import { SIGN_IN_DECLINED } from "#harness/hitl/sign-ins.js";
import { signInInteractionId } from "#harness/interaction-facts.js";
import { eventsOf } from "#harness/publication.js";
import { saveTransition, sessionView } from "#harness/session-machine/commit.js";
import { currentProjection } from "#harness/session-machine/current.js";
import { matchSignIns } from "#harness/session-machine/host-transitions.js";
import type { AuthorizationCallbackInput, SignInCompletions } from "#harness/types.js";
import { memoryLayer, memoryToolsLayer } from "#compiler/stack/compiled-agent.js";
import { isDefinedModel } from "#models/definition.js";
import type { RuntimeModelReference } from "#shared/agent-definition.js";
import {
  isRuntimeLanguageModel,
  resolveRuntimeModelReference,
  resolveRuntimeModelSelection,
  toAiSdkLanguageModel,
} from "#runtime/agent/resolve-model.js";
import {
  createRuntimeSandboxRegistry,
  owningSandboxDefinition,
  type RuntimeSandboxRegistry,
} from "#runtime/sandbox/registry.js";
import type { AgentSandbox } from "#runtime/sessions/session-agent.js";
import { resolveConnectionValue } from "#runtime/resolve-resources.js";
import type {
  MemoryDefinition,
  ResolvedConnectionDefinition,
  ResolvedDynamicDefinition,
  ResolvedHookDefinition,
  ResolvedMemoryDefinition,
  ResolvedSandboxDefinition,
} from "#runtime/types.js";
import { createSandboxProviderFiles } from "#sandbox/runtime/provider-files.js";
import { createSandboxProviderIdentity } from "#sandbox/runtime/provider-identity.js";
import { createConnectionSession } from "#sandbox/runtime/session.js";
import {
  createSandboxPreparedArtifactsManifest,
  type SandboxPreparedArtifactsManifest,
} from "#shared/sandbox-prepared-artifacts.js";
import { WORKSPACE_ROOT } from "#sandbox/workspace-types.js";
import { sandboxConnectionPool } from "#sandbox/runtime/connection-pool.js";
import {
  normalizeSkillPackage,
  writeSkillPackagesToSandbox,
  type MaterializableSkillPackage,
} from "#sandbox/skill-package.js";
import { MODEL_HOST_SKILL_ROOT, MODEL_SKILL_ROOT } from "#sandbox/skill-paths.js";
import type { SandboxProviderRuntime } from "#sandbox/provider.js";
import {
  clearSandboxRunning,
  isRetiredSandboxSessionState,
  type SandboxState,
} from "#sandbox/state.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { openRequests } from "#protocol/session-projection/reader.js";
import {
  isDynamicModelDefinition,
  type PublicAgentDynamicModelResult,
  type PublicAgentModelSelectionDefinition,
} from "#shared/agent-definition.js";
import { parseJsonValue } from "#shared/json.js";
import type { NamedSkillDefinition, SkillPackageDefinition } from "#shared/skill-definition.js";
import type { ToolDefinition } from "#tools/definition.js";
import { bash } from "#tools/provided/bash.js";
import { editFile } from "#tools/provided/edit-file.js";
import { glob } from "#tools/provided/glob.js";
import { grep } from "#tools/provided/grep.js";
import { readFile } from "#tools/provided/read-file.js";
import { writeFile } from "#tools/provided/write-file.js";

import { extractSessionIdFromAuthHookToken } from "./oauth-callback.js";

const PersistedSandboxStateKey = new ContextKey<SandboxState | null>("eve.runtime.sandboxState");
const PersistedEffectLineKey = new ContextKey<number>("eve.runtime.effectLineSeq");
const SandboxIdleDeadlineKey = new ContextKey<number>("eve.runtime.sandboxIdleDeadline");
const IDLE_STOP_TIMEOUT_MS = 120_000;
const inlineLog = createLogger("hosts.runtime.inline");

async function withinIdleStopTimeout(stop: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(
        `The sandbox provider did not stop the idle sandbox within ${IDLE_STOP_TIMEOUT_MS / 1000} seconds.`,
      );
      controller.abort(error);
      reject(error);
    }, IDLE_STOP_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    await Promise.race([stop(controller.signal), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

const SANDBOX_TOOL_NAMES = new Set([
  "bash",
  "read_file",
  "write_file",
  "edit_file",
  "glob",
  "grep",
]);

const STATIC_WORKSPACE_ROOT_PROVIDERS = new Set(["default", "docker", "just-bash", "vercel"]);

const EMPTY_MODEL_METADATA = async () => ({
  fetchedAt: null,
  kind: "eve-model-metadata" as const,
  models: [],
  providerAliases: {},
  version: 1 as const,
});

const DEFAULT_SANDBOX_TOOLS: Readonly<Record<string, ToolDefinition<any, any>>> = {
  bash,
  edit_file: editFile,
  glob,
  grep,
  read_file: readFile,
  write_file: writeFile,
};

interface TrackedSandboxSession {
  readonly ownerNodeId: string;
  readonly provider: SandboxProviderRuntime;
  readonly sessionId: string;
}

export interface RuntimeStepLifecycleOptions {
  readonly callbackBaseUrl?: string;
  readonly deliverAuthorizationCallback?: (
    sessionId: string,
    callback: AuthorizationCallbackInput,
  ) => Promise<void>;
}

export interface InlineNodeResources {
  readonly agentId?: string;
  readonly agentName?: string;
  readonly catalogScopeId?: string;
  readonly connections?: () => readonly ResolvedConnectionDefinition[] | undefined;
  readonly defaultModelId?: string;
  readonly nodeId?: string;
  readonly sandbox?: () => Promise<AgentSandbox | undefined>;
}

export interface RuntimeStepLifecycle {
  readonly port: StepLifecyclePort;
  bindNode(resources: InlineNodeResources): StepLifecyclePort;
  setCallbackBaseUrl(baseUrl: string, sessionId?: string): void;
  close(): Promise<void>;
}

const MAX_SESSION_CALLBACK_BASE_URLS = 2048;
const MAX_TRACKED_SANDBOXES = 2048;

function defaultEnvCallbackBaseUrl(): string | undefined {
  const configured = process.env.EVE_CALLBACK_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  const vercelUrl = process.env.VERCEL_URL?.trim();
  if (vercelUrl) return `https://${vercelUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`;
  return undefined;
}

export function createRuntimeStepLifecycle(
  options: RuntimeStepLifecycleOptions = {},
): RuntimeStepLifecycle {
  const trackedSandboxes = new Map<string, TrackedSandboxSession>();
  const idleSandboxTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const sessionCallbackBaseUrls = new Map<string, string>();
  const clearIdleTimer = (key: string | undefined) => {
    if (key === undefined) return;
    const existing = idleSandboxTimers.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      idleSandboxTimers.delete(key);
    }
  };
  const explicitBaseUrl = options.callbackBaseUrl?.trim().replace(/\/+$/, "");

  const resolveCallbackBaseUrl = (sessionId: string | undefined): string | undefined =>
    (explicitBaseUrl && explicitBaseUrl.length > 0 ? explicitBaseUrl : undefined) ??
    defaultEnvCallbackBaseUrl() ??
    (sessionId !== undefined ? sessionCallbackBaseUrls.get(sessionId) : undefined);

  const openStepWith = async (
    stepArgs: Parameters<NonNullable<StepLifecyclePort["openStep"]>>[0],
    resources?: InlineNodeResources,
  ): Promise<StepLifecycleScope> => {
    const { ctx, harness, input, now, session } = stepArgs;
    const stepNow = now ?? (() => Date.now());
    if (ctx.get(ChannelInstrumentationKey) === undefined) {
      ctx.set(ChannelInstrumentationKey, { kind: "runtime", metadata: {} });
    }
    const activeSessionId = ctx.get(SessionIdKey);
    const callbackBaseUrl = resolveCallbackBaseUrl(activeSessionId);
    if (callbackBaseUrl !== undefined && ctx.get(CallbackBaseUrlKey) === undefined) {
      ctx.set(CallbackBaseUrlKey, callbackBaseUrl);
    }
    if (options.deliverAuthorizationCallback !== undefined) {
      ctx.setVirtualContext(ResumeSignInKey, async (token, payload) => {
        const targetSessionId = extractSessionIdFromAuthHookToken(token);
        if (targetSessionId === undefined) return;
        for (const entry of payload.payloads) {
          const cb = entry.authorizationCallback as AuthorizationCallbackInput | undefined;
          if (cb === undefined || cb === null || typeof cb.attemptId !== "string") continue;
          await options.deliverAuthorizationCallback!(targetSessionId, {
            attemptId: cb.attemptId,
            callback: cb.callback,
            connectionName: cb.connectionName,
          });
        }
      });
    }

    const persistedSandbox = ctx.get(PersistedSandboxStateKey);
    let hydratedSession =
      session.sandboxState !== undefined || persistedSandbox == null
        ? session
        : { ...session, sandboxState: persistedSandbox };

    let signInCompletions: SignInCompletions | undefined;
    let stepInput = input;
    if (
      stepInput?.authorizationCallbacks !== undefined &&
      stepInput.authorizationCallbacks.length > 0
    ) {
      const { signIns } = readHitlState(hydratedSession.state);
      if (signIns.length > 0) {
        const { matches } = matchAuthorizationCallbacks(
          signIns,
          stepInput.authorizationCallbacks.map((cb) => ({ authorizationCallback: cb })),
        );
        if (matches.length > 0) {
          ctx.set(
            PendingAuthorizationResultKey,
            matches.map((match) => match.result),
          );
          const transition = matchSignIns(
            sessionView(currentProjection(ctx), hydratedSession.state),
            { attemptIds: matches.map((match) => match.result.attemptId) },
          );
          hydratedSession = saveTransition(hydratedSession, transition);
          signInCompletions = {
            challenges: matches.map((match) => match.challenge),
            declined: new Set(
              matches.flatMap(({ result }) =>
                result.callback.params.error === SIGN_IN_DECLINED ? [result.attemptId] : [],
              ),
            ),
          };
        }
      }
      const hasOtherContent =
        stepInput.message !== undefined ||
        (stepInput.answers !== undefined && stepInput.answers.length > 0) ||
        (stepInput.runtimeActionResults !== undefined &&
          stepInput.runtimeActionResults.length > 0) ||
        stepInput.delegatedUsage !== undefined;
      if (!hasOtherContent) {
        stepInput = undefined;
      } else {
        const { authorizationCallbacks: _consumed, ...rest } = stepInput;
        stepInput = rest;
      }
    }

    const sessionCreated = sessionProvider.create(ctx, hydratedSession);
    ctx.setVirtualContext(SessionKey, sessionCreated.value);

    if (resources?.agentId !== undefined && resources.nodeId !== undefined) {
      ctx.setVirtualContext(McpToolCatalogAgentScopeKey, {
        agentId: resources.catalogScopeId ?? resources.agentId,
        nodeId: resources.nodeId,
      });
    }

    const connectionRegistry = createStepConnectionRegistry(ctx, resources?.connections?.());
    if (connectionRegistry !== undefined) {
      ctx.setVirtualContext(ConnectionRegistryKey, connectionRegistry);
    }
    if (resources?.agentId !== undefined) {
      const existing = ctx.get(AgentIdentityKey);
      if (
        existing === undefined ||
        (resources.defaultModelId !== undefined && existing.defaultModelId === undefined)
      ) {
        ctx.setVirtualContext(AgentIdentityKey, {
          ...(existing ?? {
            id: resources.agentId,
            ...(resources.agentName !== undefined && { name: resources.agentName }),
            ...(resources.nodeId !== undefined && { nodeId: resources.nodeId }),
          }),
          ...(resources.defaultModelId !== undefined && {
            defaultModelId: resources.defaultModelId,
          }),
        });
      }
    }

    const sandboxCreated = await createStepSandboxAccess(
      ctx,
      hydratedSession,
      resources?.sandbox !== undefined
        ? { nodeId: resources.nodeId, sandbox: resources.sandbox }
        : undefined,
    );
    const ensuredSandbox = sandboxCreated?.value;
    let trackedSandboxKey: string | undefined;
    if (sandboxCreated !== undefined) {
      ctx.setVirtualContext(SandboxKey, sandboxCreated.value);
      const owner = owningSandboxDefinition(sandboxCreated.sandbox.registry.sandbox);
      if (owner?.kind === "independent") {
        const provider = getSandboxEnvironmentRuntime(owner.environment);
        const ownerNodeId = sandboxCreated.nodeId;
        const sessionId = ctx.require(SessionIdKey);
        trackedSandboxKey = `${ownerNodeId}\0${sessionId}`;
        clearIdleTimer(trackedSandboxKey);
        trackedSandboxes.delete(trackedSandboxKey);
        trackedSandboxes.set(trackedSandboxKey, {
          ownerNodeId,
          provider,
          sessionId,
        });
        if (trackedSandboxes.size > MAX_TRACKED_SANDBOXES) {
          const oldest = trackedSandboxes.keys().next().value;
          if (oldest !== undefined && oldest !== trackedSandboxKey) {
            clearIdleTimer(oldest);
            trackedSandboxes.delete(oldest);
          }
        }
      }
    }

    let computedIdleWakeAt: number | undefined;
    let stoppedIdleInStep = false;
    const stopSandboxIdleNow = async (
      targetSession: typeof hydratedSession,
    ): Promise<typeof hydratedSession> => {
      if (ensuredSandbox === undefined) return targetSession;
      try {
        await withinIdleStopTimeout((signal) => ensuredSandbox.stopIdle({ signal }));
      } catch (error) {
        inlineLog.warn("failed to stop an idle inline sandbox; provider timeout still applies", {
          error,
          sessionId: activeSessionId,
        });
      }
      stoppedIdleInStep = true;
      const cleared = clearSandboxRunning(targetSession.sandboxState);
      ctx.set(PersistedSandboxStateKey, cleared ?? null);
      ctx.delete(SandboxIdleDeadlineKey);
      return { ...targetSession, sandboxState: cleared };
    };

    const savedIdleDeadline = ctx.get(SandboxIdleDeadlineKey);
    const hasInputWork = input !== undefined;
    if (!hasInputWork && savedIdleDeadline !== undefined) {
      if (
        savedIdleDeadline <= stepNow() &&
        hydratedSession.sandboxState?.running !== undefined &&
        sandboxCreated !== undefined
      ) {
        hydratedSession = await stopSandboxIdleNow(hydratedSession);
      } else if (
        savedIdleDeadline > stepNow() &&
        hydratedSession.sandboxState?.running !== undefined
      ) {
        computedIdleWakeAt = savedIdleDeadline;
      }
    } else if (hasInputWork) {
      ctx.delete(SandboxIdleDeadlineKey);
    }

    await installStack(ctx, harness);

    const syncSandboxState = async (): Promise<void> => {
      if (sandboxCreated === undefined) return;
      const captured = await sandboxCreated.value.captureState();
      ctx.set(PersistedSandboxStateKey, captured);
    };

    const dropClosedSignInResults = (): void => {
      const results = ctx.get(PendingAuthorizationResultKey);
      if (results === undefined) return;
      const { interactions } = currentProjection(ctx).view;
      const open = results.filter(
        (result) => interactions[signInInteractionId(result)]?.status === "open",
      );
      if (open.length === results.length) return;
      ctx.delete(PendingAuthorizationResultKey);
      if (open.length > 0) ctx.set(PendingAuthorizationResultKey, open);
    };

    return {
      async checkpoint() {
        await syncSandboxState();
      },
      async commit(nextSession) {
        dropClosedSignInResults();
        let committed = nextSession;
        if (sandboxCreated !== undefined && sandboxProvider.commit !== undefined) {
          committed = await sandboxProvider.commit(sandboxCreated.value, committed);
          if (stoppedIdleInStep) {
            committed = {
              ...committed,
              sandboxState: clearSandboxRunning(committed.sandboxState),
            };
          }
          ctx.set(PersistedSandboxStateKey, committed.sandboxState ?? null);
        }
        if (ensuredSandbox !== undefined) {
          const proj = currentProjection(ctx);
          const endedNow = proj.view.session.status === "ended";
          const running = committed.sandboxState?.running !== undefined;
          const idleTimeoutMs = ensuredSandbox.idleTimeoutMs;
          const idleOrParked =
            activeTurnIdOf(proj) === undefined || openRequests(proj.view).length > 0;
          if (endedNow || !running || idleTimeoutMs === undefined) {
            clearIdleTimer(trackedSandboxKey);
            ctx.delete(SandboxIdleDeadlineKey);
            computedIdleWakeAt = undefined;
          } else if (idleTimeoutMs <= 0 && idleOrParked) {
            clearIdleTimer(trackedSandboxKey);
            committed = await stopSandboxIdleNow(committed);
            computedIdleWakeAt = undefined;
          } else if (idleTimeoutMs > 0 && idleOrParked) {
            const deadline = stepNow() + idleTimeoutMs;
            computedIdleWakeAt = deadline;
            ctx.set(SandboxIdleDeadlineKey, deadline);
            if (trackedSandboxKey !== undefined) {
              const key = trackedSandboxKey;
              clearIdleTimer(key);
              const access = ensuredSandbox;
              const timer = setTimeout(() => {
                idleSandboxTimers.delete(key);
                void withinIdleStopTimeout((signal) => access.stopIdle({ signal })).catch(
                  (error: unknown) => {
                    inlineLog.warn(
                      "failed to stop an idle inline sandbox on timer; provider timeout still applies",
                      { error, sessionId: activeSessionId },
                    );
                  },
                );
              }, idleTimeoutMs);
              timer.unref?.();
              idleSandboxTimers.set(key, timer);
            }
          }
        }
        return committed;
      },
      idleWakeAt() {
        return computedIdleWakeAt;
      },
      async dispose() {
        if (sandboxCreated !== undefined) {
          await sandboxProvider.dispose?.(sandboxCreated.value);
        }
        if (connectionRegistry !== undefined) {
          await connectionProvider.dispose?.(connectionRegistry);
        }
      },
      async onEnd(reason) {
        if (activeSessionId !== undefined) {
          sessionCallbackBaseUrls.delete(activeSessionId);
        }
        if (sandboxCreated === undefined) return;
        try {
          const current = await sandboxCreated.value.captureState();
          if (current.session !== null && isRetiredSandboxSessionState(current.session)) return;
          const cleanup = ctx.get(SandboxTerminalCleanupKey);
          await cleanup?.(reason === "failed" ? "failed" : "completed");
          await syncSandboxState();
        } finally {
          if (trackedSandboxKey !== undefined) {
            clearIdleTimer(trackedSandboxKey);
            const entry = trackedSandboxes.get(trackedSandboxKey);
            trackedSandboxes.delete(trackedSandboxKey);
            if (entry !== undefined) sandboxConnectionPool.discardSession(entry);
          }
        }
      },
      requestedEnd() {
        return readDefinitionsState(ctx).sessionEnd;
      },
      async rollback(error) {
        if (sandboxCreated !== undefined) {
          await sandboxProvider.rollback?.(sandboxCreated.value, error);
        }
        if (connectionRegistry !== undefined) {
          await connectionProvider.rollback?.(connectionRegistry, error);
        }
      },
      session: hydratedSession,
      ...(signInCompletions !== undefined && { signInCompletions }),
      ...(stepInput !== input && { stepInput }),
    };
  };

  const onPublish: NonNullable<StepLifecyclePort["onPublish"]> = async ({
    abortSignal,
    cancelTurn,
    ctx,
    harness,
    history,
    publication,
    view,
  }) => {
    const progress = !Array.isArray(publication);
    const events = eventsOf(publication);
    if (events.length === 0) return;
    const line = (ctx.get(PersistedEffectLineKey) ?? 0) + 1;
    if (!progress) ctx.set(PersistedEffectLineKey, line);
    const at = new Date().toISOString();
    const written: WrittenEvent[] = events.map((event, index) => {
      const position = { index, line };
      return {
        event: { ...event, meta: { at, position } },
        position,
        progress,
        view,
      };
    });
    await runEffects(
      ctx,
      {
        abortSignal,
        cancelBeforeTurn: cancelTurn,
        cancelTurn,
        conversation: history,
        written,
      },
      harness,
    );
  };

  const port: StepLifecyclePort = {
    onPublish,
    openStep: (stepArgs) => openStepWith(stepArgs),
  };

  return {
    bindNode(resources) {
      return {
        onPublish,
        openStep: (stepArgs) => openStepWith(stepArgs, resources),
      };
    },
    async close() {
      for (const timer of idleSandboxTimers.values()) {
        clearTimeout(timer);
      }
      idleSandboxTimers.clear();
      for (const entry of trackedSandboxes.values()) {
        sandboxConnectionPool.discardSession(entry);
      }
      trackedSandboxes.clear();
      sessionCallbackBaseUrls.clear();
    },
    port,
    setCallbackBaseUrl(baseUrl: string, sessionId?: string) {
      if (sessionId === undefined || sessionId.length === 0) return;
      const normalized = baseUrl.trim().replace(/\/+$/, "");
      if (normalized.length === 0) return;
      if (sessionCallbackBaseUrls.size >= MAX_SESSION_CALLBACK_BASE_URLS) {
        const oldest = sessionCallbackBaseUrls.keys().next().value;
        if (oldest !== undefined) sessionCallbackBaseUrls.delete(oldest);
      }
      sessionCallbackBaseUrls.set(sessionId, normalized);
    },
  };
}

function inlineSandboxRevision(_environment: object, agentName: string): string {
  return `inline:${agentName}:${crypto.randomUUID()}`;
}

function normalizeInlineSandbox(
  sandbox: InlineSandboxDefinition,
  agentName: string,
  nodeId: string,
  isolatedAppRoot: string,
): {
  readonly environment: SandboxEnvironmentIdentity;
  readonly prepare: () => Promise<SandboxPreparedArtifactsManifest>;
  readonly registry: RuntimeSandboxRegistry;
} {
  let environment: SandboxEnvironmentIdentity | undefined;
  let selector: SandboxSelector | undefined;
  if (isSandboxEnvironment(sandbox)) {
    environment = sandbox;
    selector = defineSandbox(() => sandbox.open());
  } else if (typeof sandbox === "function") {
    environment = getBoundSandboxEnvironment(sandbox);
    selector = sandbox;
    if (environment === undefined) {
      throw new Error(
        `Agent "${agentName}" passed a SandboxSelector to defineAgent({ sandbox }) without an environment. Pass the SandboxEnvironment directly (for example JustBashSandbox.environment()) or { environment, select }.`,
      );
    }
  } else if (
    typeof sandbox === "object" &&
    sandbox !== null &&
    "environment" in sandbox &&
    isSandboxEnvironment(sandbox.environment)
  ) {
    environment = sandbox.environment;
    selector = sandbox.select ?? defineSandbox(() => sandbox.environment.open());
  } else {
    throw new Error(
      `Agent "${agentName}" passed an invalid inline sandbox definition. Pass a SandboxEnvironment (for example JustBashSandbox.environment()) or { environment, select }.`,
    );
  }

  const sourceRevision = inlineSandboxRevision(environment, agentName);
  const resolvedSandbox: ResolvedSandboxDefinition = {
    environment,
    exportName: "default",
    kind: "independent",
    logicalPath: "sandbox.ts",
    providerName: environment.provider,
    revisionHash: sourceRevision,
    selector,
    sourceId: `inline:${agentName}:sandbox`,
    sourceKind: "module",
  };
  const provider = getSandboxEnvironmentRuntime(environment);
  const projectRoot = process.cwd();
  let preparedPromise: Promise<SandboxPreparedArtifactsManifest> | undefined;
  const prepare = (): Promise<SandboxPreparedArtifactsManifest> => {
    preparedPromise ??= (async () => {
      await mkdir(isolatedAppRoot, { mode: 0o700, recursive: true });
      const storagePath = join(isolatedAppRoot, ".eve", "sandbox-cache");
      const artifact = await provider.implementation.prepare({
        files: createSandboxProviderFiles(resolve(projectRoot, "sandbox")),
        isEmpty: provider.prepare === undefined,
        log: () => undefined,
        async populate(connection) {
          if (provider.prepare === undefined) return;
          await provider.prepare(createConnectionSession(connection));
        },
        resolveProjectPath: (p) => resolve(projectRoot, p),
        resourcesDirectory: async () => undefined,
        storagePath,
        templateKey: (identity) =>
          createSandboxProviderIdentity({
            ...identity,
            sourceRevision,
          }),
      });
      return createSandboxPreparedArtifactsManifest([
        {
          artifact,
          nodeId,
          providerName: provider.providerName,
        },
      ]);
    })();
    preparedPromise.catch(() => {
      preparedPromise = undefined;
    });
    return preparedPromise;
  };
  return {
    environment,
    prepare,
    registry: createRuntimeSandboxRegistry({
      sandbox: resolvedSandbox,
      workspaceResourceRoot: {
        logicalPath: "workspace",
        rootEntries: [],
      },
    }),
  };
}

function inlineWorkspaceLayer(provider: string | undefined): HarnessLayer | undefined {
  if (provider === undefined) return undefined;
  const spec = { id: "eve.workspace", label: "the agent's workspace" };
  return {
    ...spec,
    resolveSystem: async (run, below) => {
      const existing = await below();
      const tools = run.tools;
      const hasSandboxTool = [...tools.entries.keys()].some((name) => SANDBOX_TOOL_NAMES.has(name));
      if (!hasSandboxTool) return existing;
      let cwd: string | undefined;
      if (STATIC_WORKSPACE_ROOT_PROVIDERS.has(provider)) {
        cwd = WORKSPACE_ROOT;
      } else if (provider === "host") {
        const kept = await cachedSlot(run, spec, async (_evaluation, previous) => {
          if (typeof previous === "string") return { value: previous };
          try {
            const sandbox = await run.container.get(SandboxKey)?.get();
            return sandbox == null ? null : { value: sandbox.resolvePath(".") };
          } catch {
            return null;
          }
        });
        cwd = typeof kept?.value === "string" ? kept.value : undefined;
      }
      if (cwd === undefined) return existing;
      return [
        ...existing,
        section("eve.workspace", `Current working directory: ${cwd}`, {
          order: SECTION_ORDER.workspace,
          staticPrefix: true,
        }),
      ];
    },
  };
}

function normalizeInlineMemory(
  memory: InlineMemoryDefinition | undefined,
  agentName: string,
  hasStableIdentity: boolean,
): readonly ResolvedMemoryDefinition[] {
  if (memory === undefined) return [];
  let entries: readonly [string, MemoryDefinition][];
  if (Array.isArray(memory)) {
    entries = memory.map((item, index) => [index === 0 ? "memory" : `memory_${index}`, item]);
  } else if (
    typeof memory === "object" &&
    memory !== null &&
    "provider" in memory &&
    "scope" in memory
  ) {
    entries = [["memory", memory as MemoryDefinition]];
  } else {
    entries = Object.entries(memory as Readonly<Record<string, MemoryDefinition>>);
  }
  return entries.map(([slot, def]) => {
    if (!hasStableIdentity && def.namespace === undefined) {
      throw new Error(
        `Inline agent "${agentName}" configures memory slot "${slot}" without an explicit \`namespace\` or stable agent identity. ` +
          "Set `namespace` on `defineMemory({ namespace, ... })` (or resolve the agent with a stable `agentKey`) so distinct inline agents do not share default memory keys.",
      );
    }
    return {
      ...def,
      exportName: "default",
      logicalPath: `memory/${slot}.ts`,
      ...(def.provider.tools !== undefined && { offersTools: true as const }),
      slot,
      sourceId: `inline:${agentName}:memory:${slot}`,
      sourceKind: "module",
    };
  });
}

function inlineStaticSkillsLayer(
  skills: readonly NamedSkillDefinition[],
  sandboxProviderName: string | undefined,
): HarnessLayer {
  const skillRoot = sandboxProviderName === "host" ? MODEL_HOST_SKILL_ROOT : MODEL_SKILL_ROOT;
  const packages: readonly MaterializableSkillPackage[] = skills.map((skill) =>
    normalizeSkillPackage(skill),
  );
  const withFiles = packages.filter((pkg) => pkg.files.length > 1);
  const withFilesNames = new Set(withFiles.map((pkg) => pkg.name));
  const materialized = new WeakSet<object>();

  return {
    id: "eve.skills",
    label: "the agent's skills",
    resolveSystem: async (run, below) => {
      const existing = await below();
      const lower = run.tools;
      const listed = formatAvailableSkillsSection(
        skills
          .map((skill) => lower.skills.get(skill.name) ?? skill)
          .filter((skill) => skill.deferred !== true)
          .map(({ description, name }) => ({ description, name })),
        { skillRoot },
      );
      return listed === null
        ? existing
        : [
            ...existing,
            section("eve.skills", listed, { order: SECTION_ORDER.skills, staticPrefix: true }),
          ];
    },
    resolveTools: async (run, below) => {
      const lower = await below();
      const access = run.container.get(SandboxKey);
      let wroteFiles = false;
      if (access !== undefined && withFiles.length > 0) {
        if (!materialized.has(access)) {
          materialized.add(access);
          access.prepare(async (open) => {
            const sandbox = await open();
            await writeSkillPackagesToSandbox({ sandbox, skills: withFiles });
          });
        }
        wroteFiles = true;
      }
      const added = new Map(
        skills.map((skill) => [
          skill.name,
          {
            deferred: skill.deferred === true,
            description: skill.description,
            markdown: skill.content,
            name: skill.name,
            ...(wroteFiles &&
              withFilesNames.has(skill.name) && {
                path: skillFilePath(skill.name, skillRoot),
              }),
          },
        ]),
      );
      return { ...lower, skills: mergeSkills(lower.skills, added) };
    },
  };
}

function buildInlineSkillLayers(
  skills: InlineSkillsDefinition | undefined,
  agentName: string,
  sandboxProviderName: string | undefined,
): readonly HarnessLayer[] {
  if (skills === undefined) return [];
  const staticSkills: NamedSkillDefinition[] = [];
  const dynamicLayers: HarnessLayer[] = [];

  if (Array.isArray(skills)) {
    for (let index = 0; index < skills.length; index++) {
      const entry = skills[index]!;
      if (isDynamicSentinel(entry)) {
        const slug = `skill_${index}`;
        const resolver: ResolvedDynamicDefinition<"skill"> = {
          evaluate: dynamicEvaluate(entry) as ResolvedDynamicDefinition<"skill">["evaluate"],
          exportName: "default",
          kind: "skill",
          logicalPath: `skills/${slug}.ts`,
          slug,
          sourceId: `inline:${agentName}:skill:${slug}`,
          sourceKind: "module",
        };
        dynamicLayers.push(skillLayer(resolver));
      } else {
        const named = entry as NamedSkillDefinition | SkillPackageDefinition;
        const name =
          "name" in named && typeof named.name === "string" && named.name.length > 0
            ? named.name
            : `skill-${index + 1}`;
        staticSkills.push({ ...named, name });
      }
    }
  } else {
    for (const [name, entry] of Object.entries(skills)) {
      if (isDynamicSentinel(entry)) {
        const resolver: ResolvedDynamicDefinition<"skill"> = {
          evaluate: dynamicEvaluate(entry) as ResolvedDynamicDefinition<"skill">["evaluate"],
          exportName: "default",
          kind: "skill",
          logicalPath: `skills/${name}.ts`,
          slug: name,
          sourceId: `inline:${agentName}:skill:${name}`,
          sourceKind: "module",
        };
        dynamicLayers.push(skillLayer(resolver));
      } else {
        staticSkills.push({ ...(entry as SkillPackageDefinition), name });
      }
    }
  }

  return [
    ...(staticSkills.length > 0
      ? [inlineStaticSkillsLayer(staticSkills, sandboxProviderName)]
      : []),
    ...dynamicLayers,
  ];
}

function buildInlineInstructionLayers(
  instructions: InlineInstructionsDefinition | undefined,
  agentName: string,
): {
  readonly staticSystem: readonly string[];
  readonly layers: readonly HarnessLayer[];
} {
  if (instructions === undefined) return { layers: [], staticSystem: [] };
  const entries = Array.isArray(instructions) ? instructions : [instructions];
  const staticSystem: string[] = [];
  const staticUser: { readonly key: string; readonly content: string }[] = [];
  const layers: HarnessLayer[] = [];

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    if (typeof entry === "string") {
      staticSystem.push(entry);
      continue;
    }
    if (isDynamicSentinel(entry)) {
      const slug = `instructions_${index}`;
      const rawEvaluate = dynamicEvaluate(entry);
      const resolver: ResolvedDynamicDefinition<"instructions"> = {
        evaluate: (async (ctx: never) => {
          const result = await rawEvaluate(ctx);
          if (typeof result === "string") {
            const trimmed = result.trim();
            return trimmed.length === 0 ? null : defineInstructions({ content: trimmed });
          }
          return result;
        }) as ResolvedDynamicDefinition<"instructions">["evaluate"],
        exportName: "default",
        kind: "instructions",
        logicalPath: `instructions/${slug}.ts`,
        slug,
        sourceId: `inline:${agentName}:instructions:${slug}`,
        sourceKind: "module",
      };
      layers.push(dynamicInstructionsLayer(resolver));
      continue;
    }
    const def = entry as InstructionsDefinition;
    const content = def.content.trim();
    if (content.length === 0) continue;
    if (def.role === "user") {
      staticUser.push({ content, key: `eve.instructions:inline_${index}` });
    } else {
      staticSystem.push(content);
    }
  }

  if (staticUser.length > 0) {
    layers.push({
      id: "eve.instructions.user",
      label: "inline user instructions",
      resolveAnnouncements: async (_run, below) =>
        mergeAnnouncements(
          await below(),
          Object.fromEntries(
            staticUser.map(({ content, key }) => [
              key,
              {
                initial: "",
                kind: "context.instruction",
                render: () => content,
                value: digestOf(content),
              },
            ]),
          ),
        ),
    });
  }

  return { layers, staticSystem };
}

function isModelSelectionObject(value: unknown): value is PublicAgentModelSelectionDefinition<any> {
  return typeof value === "object" && value !== null && "model" in value;
}

async function resolveInlineDynamicModelChoice(
  result: PublicAgentDynamicModelResult,
  defaults: {
    readonly contextWindowTokens?: number;
    readonly reasoning?: AgentDefinition["reasoning"];
  },
): Promise<{ readonly choice: ModelChoice; readonly live?: ModelChoice }> {
  const rawModel = isModelSelectionObject(result) ? result.model : result;
  if (isRuntimeLanguageModel(rawModel) && !isDefinedModel(rawModel)) {
    const model = toAiSdkLanguageModel(rawModel);
    const selectionObj = isModelSelectionObject(result) ? result : undefined;
    const waits = selectionObj?.modelOptions?.experimentalCacheAwareWaits;
    if (waits !== undefined && typeof waits !== "boolean") {
      throw new Error(
        'Dynamic model resolver returned an invalid selection. "modelOptions.experimentalCacheAwareWaits" must be a boolean.',
      );
    }
    const reference: RuntimeModelReference = {
      id: String(rawModel.modelId || "custom-model"),
      ...((selectionObj?.modelContextWindowTokens ?? defaults.contextWindowTokens) !==
        undefined && {
        contextWindowTokens: selectionObj?.modelContextWindowTokens ?? defaults.contextWindowTokens,
      }),
      ...((selectionObj?.reasoning ?? defaults.reasoning) !== undefined && {
        reasoning: selectionObj?.reasoning ?? defaults.reasoning,
      }),
      ...(selectionObj?.modelOptions?.providerOptions !== undefined && {
        providerOptions: selectionObj.modelOptions.providerOptions,
      }),
      ...(selectionObj?.modelOptions?.promptCache !== undefined && {
        promptCache: selectionObj.modelOptions.promptCache,
      }),
      ...(selectionObj?.modelOptions?.experimentalCacheAwareWaits !== undefined && {
        experimentalCacheAwareWaits: selectionObj.modelOptions.experimentalCacheAwareWaits,
      }),
    };
    const choice: ModelChoice = { model, reference };
    return { choice, live: choice };
  }
  const selection = await resolveRuntimeModelSelection({
    durability: "live",
    modelMetadata: EMPTY_MODEL_METADATA,
    selection: result,
  });
  const reference: RuntimeModelReference = {
    ...selection.reference,
    ...(selection.reference.contextWindowTokens === undefined &&
      defaults.contextWindowTokens !== undefined && {
        contextWindowTokens: defaults.contextWindowTokens,
      }),
    ...(selection.reference.reasoning === undefined &&
      defaults.reasoning !== undefined && {
        reasoning: defaults.reasoning,
      }),
  };
  const choice: ModelChoice =
    selection.model === undefined
      ? { reference }
      : { model: selection.model as ModelChoice["model"], reference };
  return { choice, ...(choice.model !== undefined && { live: choice }) };
}

function buildInlineDynamicModelLayer(
  def: AgentDefinition,
  agentName: string,
): HarnessLayer | undefined {
  if (!isDynamicModelDefinition(def.model)) return undefined;
  const choose = authoredEvaluate(dynamicEvaluate(def.model));
  const defaults = {
    contextWindowTokens: def.modelContextWindowTokens,
    reasoning: def.reasoning,
  };
  return dynamicSlotLayer(
    { id: "model:agent", label: `${agentName}#model` },
    async (evaluation) => {
      const result = await choose(evaluation);
      try {
        const { choice, live } = await resolveInlineDynamicModelChoice(
          result as PublicAgentDynamicModelResult,
          defaults,
        );
        return {
          ...(live !== undefined && { live }),
          value: parseJsonValue({ reference: choice.reference }),
        };
      } catch (error) {
        throw new DynamicModelSelectionError(error);
      }
    },
    {
      choosesModel: true,
      model: async (below, kept) => {
        const value = kept?.value as
          | { readonly reference: ModelChoice["reference"] }
          | null
          | undefined;
        if (value == null) return await below();
        return (kept?.live as ModelChoice | undefined) ?? { reference: value.reference };
      },
    },
  );
}

function buildInlineDefinedModelLayer(
  def: AgentDefinition,
  agentName: string,
): HarnessLayer | undefined {
  if (!isDefinedModel(def.model)) return undefined;
  const definedModel = def.model;
  return {
    id: "eve.model.defined",
    label: `${agentName}#model`,
    resolveModel: async () => {
      const selection = await resolveRuntimeModelSelection({
        durability: "live",
        modelMetadata: EMPTY_MODEL_METADATA,
        selection: definedModel,
      });
      const reference: RuntimeModelReference = {
        ...selection.reference,
        ...(selection.reference.contextWindowTokens === undefined &&
          def.modelContextWindowTokens !== undefined && {
            contextWindowTokens: def.modelContextWindowTokens,
          }),
        ...(selection.reference.reasoning === undefined &&
          def.reasoning !== undefined && {
            reasoning: def.reasoning,
          }),
      };
      return selection.model === undefined
        ? { reference }
        : { model: selection.model as ModelChoice["model"], reference };
    },
  };
}

function buildInlineHookLayers(
  hooks: AgentDefinition["hooks"],
  agentName: string,
  agentId: string,
  nodeId: string,
): readonly HarnessLayer[] {
  if (hooks === undefined || hooks.length === 0) return [];
  return hooks.map((hook, index) => {
    assertHookForm(hook, `defineAgent().hooks[${index}]`);
    const resolved: ResolvedHookDefinition = {
      events: hook.events as ResolvedHookDefinition["events"],
      exportName: "default",
      logicalPath: `hooks/hook-${index}.ts`,
      slug: `hook-${index}`,
      sourceId: `inline:${agentName}:hook:${index}`,
      sourceKind: "module",
    };
    return hookLayer(resolved, { name: agentId, nodeId });
  });
}

function buildInlineConnections(
  connections: AgentDefinition["connections"],
  agentName: string,
): {
  readonly dynamicLayers: readonly HarnessLayer[];
  readonly hasConnections: boolean;
  readonly staticConnections: readonly ResolvedConnectionDefinition[];
} {
  if (connections === undefined) {
    return { dynamicLayers: [], hasConnections: false, staticConnections: [] };
  }
  const staticConnections: ResolvedConnectionDefinition[] = [];
  const dynamicLayers: HarnessLayer[] = [];

  for (const [connectionName, entry] of Object.entries(connections)) {
    const resolved = resolveConnectionValue(
      {
        connectionName,
        exportName: "default",
        logicalPath: `connections/${connectionName}.ts`,
        sourceId: `inline:${agentName}:connection:${connectionName}`,
        sourceKind: "module",
      },
      entry,
      { kind: "application" },
    );
    if (resolved.kind === "dynamic") {
      dynamicLayers.push(connectionLayer(resolved.definition));
    } else {
      staticConnections.push(resolved.definition);
    }
  }

  return {
    dynamicLayers,
    hasConnections: staticConnections.length > 0 || dynamicLayers.length > 0,
    staticConnections,
  };
}

function combineServerApproval(
  inherited: ApprovalPolicy | undefined,
  own: ApprovalPolicy | undefined,
): ApprovalPolicy | undefined {
  if (inherited === undefined) return own;
  if (own === undefined) return inherited;
  return strictestApproval([inherited, own]);
}

function inlineAgentApprovalLayer(approval: ApprovalPolicy): HarnessLayer {
  return {
    id: "inline-agent-approval",
    label: "inline-agent-approval",
    resolveTools: async (_run, below) => {
      const lower = await below();
      const raw = new Map(
        Array.from(lower.entries, ([toolName, entry]) => [toolName, entry.definition] as const),
      );
      const wrapped = withAgentApprovalOnEntries(raw, approval);
      const entries = new Map(
        Array.from(lower.entries, ([toolName, entry]) => [
          toolName,
          { ...entry, definition: wrapped.get(toolName) ?? entry.definition },
        ]),
      );
      return { ...lower, agentApproval: approval, entries };
    },
  };
}

type InheritedServerSessionUsage = NonNullable<CoreAgentInput["limits"]>["sessionUsage"];

function toServerSubagentInput(
  name: string,
  def: InlineSubagentDefinition,
  lifecycle?: RuntimeStepLifecycle,
  inheritedApproval?: ApprovalPolicy,
  parentNodeId = "inline:agent",
  runtimeInstanceId?: string,
  inheritedSessionUsage?: InheritedServerSessionUsage,
  parentHasStableIdentity = false,
): CoreSubagentDefinition {
  const base = toServerCoreAgentInput(
    def,
    name,
    lifecycle,
    inheritedApproval,
    `${parentNodeId}/subagent:${name}`,
    runtimeInstanceId,
    inheritedSessionUsage,
    parentHasStableIdentity,
  );
  return bindCoreAgentStepLifecycle(
    {
      ...base,
      description: def.description ?? `Subagent ${name}.`,
    },
    coreAgentStepLifecycleOf(base),
  );
}

export function toServerCoreAgentInput(
  agent: DefinedAgent<any> | AgentDefinition,
  name = "agent",
  lifecycle?: RuntimeStepLifecycle,
  inheritedApproval?: ApprovalPolicy,
  nodeId?: string,
  runtimeInstanceId: string = crypto.randomUUID(),
  inheritedSessionUsage?: InheritedServerSessionUsage,
  parentHasStableIdentity?: boolean,
): CoreAgentInput {
  if (!isDefinedAgent(agent) && typeof (agent as { model?: unknown })?.model === "undefined") {
    throw new Error(
      `Expected an agent created with defineAgent({...}) or loadAgent(dir) for "${name}".`,
    );
  }
  const def = agent as AgentDefinition;
  const effectiveApproval = combineServerApproval(inheritedApproval, def.approval);
  const effectiveSessionUsage =
    def.limits?.sessionUsage !== undefined ? def.limits.sessionUsage : inheritedSessionUsage;
  const resolvedNodeId = nodeId ?? `inline:${name}`;
  const hasStableIdentity =
    parentHasStableIdentity !== undefined ? parentHasStableIdentity : name !== "agent";
  const safeAgent = name.replace(/[^a-zA-Z0-9._-]+/g, "_") || "agent";
  const isolatedSandboxAppRoot =
    def.sandbox === undefined
      ? undefined
      : join(tmpdir(), `eve-inline-sandbox-${safeAgent}-${crypto.randomUUID()}`);
  const sandboxInfo =
    def.sandbox === undefined
      ? undefined
      : normalizeInlineSandbox(def.sandbox, name, resolvedNodeId, isolatedSandboxAppRoot!);

  const tools: Record<string, ToolDefinition<any, any>> = { ...def.tools };
  if (sandboxInfo !== undefined && def.defaultTools !== false) {
    for (const [toolName, toolDef] of Object.entries(DEFAULT_SANDBOX_TOOLS)) {
      if (tools[toolName] === undefined) {
        tools[toolName] = toolDef;
      }
    }
  }

  const agentId = `inline:${name}:${runtimeInstanceId}`;
  const resolvedMemory = normalizeInlineMemory(def.memory, name, hasStableIdentity);
  const memoryLayers: HarnessLayer[] = [
    ...resolvedMemory.map((entry) => memoryLayer(entry, { nodeId: resolvedNodeId })),
    ...resolvedMemory
      .filter((entry) => entry.offersTools === true)
      .map((entry) => memoryToolsLayer(entry, { nodeId: resolvedNodeId })),
  ];

  const skillLayers = buildInlineSkillLayers(def.skills, name, sandboxInfo?.environment.provider);
  const { layers: instructionLayers, staticSystem } = buildInlineInstructionLayers(
    def.instructions,
    name,
  );
  const dynamicModelLayer = buildInlineDynamicModelLayer(def, name);
  const definedModelLayer = buildInlineDefinedModelLayer(def, name);
  const hookLayers = buildInlineHookLayers(def.hooks, name, agentId, resolvedNodeId);
  const connectionInfo = buildInlineConnections(def.connections, name);
  const workspaceLayer = inlineWorkspaceLayer(sandboxInfo?.environment.provider);

  const hasCatalogFeatures =
    connectionInfo.hasConnections ||
    skillLayers.length > 0 ||
    memoryLayers.some((layer) => layer.id?.startsWith("tool:")) ||
    Object.values(tools).some((tool) => tool.deferred === true);

  const catalogLayer = hasCatalogFeatures
    ? catalogLayerFor({ trackDynamicTools: memoryLayers.length > 0 })
    : undefined;

  const preLayers =
    effectiveApproval === undefined ? [] : [inlineAgentApprovalLayer(effectiveApproval)];

  const postLayers: HarnessLayer[] = [
    approvalsLayer,
    ...(workspaceLayer === undefined ? [] : [workspaceLayer]),
    ...skillLayers,
    ...(connectionInfo.hasConnections ? [connectionsLayer] : []),
    ...memoryLayers,
    ...connectionInfo.dynamicLayers,
    ...instructionLayers,
    ...(dynamicModelLayer === undefined ? [] : [dynamicModelLayer]),
    ...(definedModelLayer === undefined ? [] : [definedModelLayer]),
    ...hookLayers,
  ];

  if (def.tool === "deferred") {
    throw new Error(
      `Agent "${name}" uses tool: "deferred", which is not supported by the inline embedded runtime.`,
    );
  }

  const subagents =
    def.subagents === undefined || def.tool === false
      ? undefined
      : Object.fromEntries(
          Object.entries(def.subagents).flatMap(([subName, subDef]) => {
            if (subDef.tool === "deferred") {
              throw new Error(
                `Subagent "${subName}" uses tool: "deferred", which is not supported by the inline embedded runtime.`,
              );
            }
            if (subDef.tool === false) return [];
            return [
              [
                subName,
                toServerSubagentInput(
                  subName,
                  subDef,
                  lifecycle,
                  effectiveApproval,
                  resolvedNodeId,
                  runtimeInstanceId,
                  effectiveSessionUsage,
                  hasStableIdentity,
                ),
              ] as const,
            ];
          }),
        );

  const staticModel =
    dynamicModelLayer === undefined && definedModelLayer === undefined
      ? (def.model as string | LanguageModel)
      : undefined;
  const hasLimits =
    def.limits?.sessionTimeoutMs !== undefined || effectiveSessionUsage !== undefined;

  const stepLifecycle =
    lifecycle !== undefined && (connectionInfo.hasConnections || sandboxInfo !== undefined)
      ? lifecycle.bindNode({
          agentId,
          agentName: name,
          ...(connectionInfo.hasConnections && {
            connections: () => connectionInfo.staticConnections,
          }),
          nodeId: resolvedNodeId,
          ...(sandboxInfo !== undefined && {
            sandbox: async () => {
              const manifest = await sandboxInfo.prepare();
              return {
                registry: sandboxInfo.registry,
                template: {
                  appRoot: isolatedSandboxAppRoot!,
                  preparedArtifacts: () => manifest,
                },
              };
            },
          }),
        })
      : undefined;

  return bindCoreAgentStepLifecycle(
    {
      ...(catalogLayer !== undefined && { catalogLayer }),
      ...(def.compaction?.threshold !== undefined && {
        compaction: { threshold: def.compaction.threshold },
      }),
      ...(def.defaultTools !== undefined && { defaultTools: def.defaultTools }),
      id: agentId,
      ...(staticSystem.length > 0 && { instructions: staticSystem }),
      ...(hasLimits && {
        limits: {
          ...(def.limits?.sessionTimeoutMs !== undefined && {
            sessionTimeoutMs: def.limits.sessionTimeoutMs,
          }),
          ...(effectiveSessionUsage !== undefined && {
            sessionUsage: effectiveSessionUsage,
          }),
        },
      }),
      ...(staticModel !== undefined && { model: staticModel }),
      ...(def.modelContextWindowTokens !== undefined && {
        modelContextWindowTokens: def.modelContextWindowTokens,
      }),
      name,
      nodeId: resolvedNodeId,
      ...(postLayers.length > 0 && { postLayers }),
      ...(preLayers.length > 0 && { preLayers }),
      ...(def.reasoning !== undefined && { reasoning: def.reasoning }),
      resolveModel: async (reference) => {
        if (reference.liveModelId !== undefined || reference.credentialed === true) {
          return await resolveRuntimeModelReference(reference);
        }
        return reference.id;
      },
      ...(subagents !== undefined && Object.keys(subagents).length > 0 && { subagents }),
      ...(Object.keys(tools).length > 0 && { tools }),
    },
    stepLifecycle,
  );
}
