import { type LanguageModel, type ModelMessage, streamText, type ToolSet } from "ai";

import type {
  AttachmentStager,
  CredentialedModel,
  GatewayModelPort,
  ModelErrorsPort,
} from "#context/core-host.js";
import type { ContextAccessor } from "#context/key.js";
import { AgentSessionRuntimeOverridesKey } from "#context/keys.js";
import { partsOf, toPublicTools } from "#definitions/harness/context.js";
import {
  DefinitionFailedError,
  mergeProviderOptionsShallow,
  modelSnapshotOf,
  stepCatalogFromTable,
  stepDraft,
  type CallAttemptMeta,
  type CallAttemptRequest,
} from "#definitions/harness/stack.js";
import { agentSettings } from "#execution/core/effective-agent-config.js";
import { stepSourceOf, type SessionStore, type StepRuntime } from "#execution/core/step-session.js";
import { fromAiSdkMessages, toAiSdkMessage } from "#execution/model-port/message-codec.js";
import {
  compileAttemptPromptCache,
  modelIdentity,
  type ModelProfile,
  resolveBaseModelProfile,
} from "#execution/model-port/prompt-cache.js";
import {
  isUserModelMessage,
  messageOriginOf,
  type HarnessModelMessage,
  turnAnchorOf,
  validateHarnessModelMessages,
} from "#harness/messages.js";
import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";
import { isTurnCancellation } from "#harness/turn-cancellation.js";
import type { RuntimeModelReference } from "#shared/agent-definition.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type {
  HarnessPromptCacheIntent,
  HarnessRequest,
  HarnessTool,
  InstructionBlock,
  RenderAttachment,
  RequestAttachments,
} from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { definedFields } from "#shared/objects.js";
import { isModelCallError } from "#shared/model-error.js";
import type { StepCatalog } from "#shared/step-catalog.js";

import { credentialedModelOf } from "./credentialed-model.js";
import { credentialErrorIn, rejectsCredential, toModelCallError } from "./errors.js";
import { buildGatewayAttributionHeaders, gatewayAgentTag } from "./model.js";
import { modelInstructions, withTrailingUserNote } from "./request.js";

const MODEL_OUTPUT_TIMEOUT_MS = 10 * 60_000;
const EMPTY_META: CallAttemptMeta = { explicit: new Set() };

export class CompactionStageError {
  readonly error: unknown;
  constructor(error: unknown) {
    this.error = error;
  }
}

export class EagerRetryBlockedError {
  readonly error: unknown;
  constructor(error: unknown) {
    this.error = error;
  }
}

export function streamModelAttempt(
  override: Pick<CallAttemptRequest, "reasoning">,
  options: Parameters<typeof streamText<ToolSet>>[0],
): ReturnType<typeof streamText<ToolSet>> {
  return streamText({
    ...options,
    maxRetries: 0,
    reasoning: override.reasoning ?? options.reasoning,
    timeout: { chunkMs: MODEL_OUTPUT_TIMEOUT_MS, firstChunkMs: MODEL_OUTPUT_TIMEOUT_MS },
  });
}

function classifyAttemptError(
  error: unknown,
  abortSignal?: AbortSignal,
  modelErrors?: ModelErrorsPort,
): unknown {
  if (
    abortSignal?.aborted === true ||
    isModelCallError(error) ||
    error instanceof CompactionStageError ||
    error instanceof DefinitionFailedError ||
    isTurnCancellation(error) ||
    credentialErrorIn(error) !== undefined ||
    (error instanceof Error && error.name === "AbortError")
  ) {
    return error;
  }
  return toModelCallError(error, modelErrors);
}

export function modelAttempts<TResult, TTarget = unknown>(
  execute: (override: CallAttemptRequest, meta: CallAttemptMeta<TTarget>) => Promise<TResult>,
  options: {
    readonly abortSignal?: AbortSignal;
    readonly beforeAttempt?: () => void;
    readonly modelErrors?: ModelErrorsPort;
    readonly renew: () => CredentialedModel["renew"];
    readonly checkFailure?: (error: unknown) => void;
    readonly beforeRetry?: (error: unknown) => Promise<void>;
  },
): {
  readonly flushRetry: () => Promise<void>;
  readonly run: (override: CallAttemptRequest, meta?: CallAttemptMeta<TTarget>) => Promise<TResult>;
} {
  let failure: { readonly error: unknown } | undefined;
  const flushRetry = async () => {
    if (failure === undefined) return;
    const error = failure.error;
    failure = undefined;
    await options.beforeRetry?.(error);
  };
  return {
    flushRetry,
    run: async (override, meta = EMPTY_META as CallAttemptMeta<TTarget>) => {
      options.beforeAttempt?.();
      await flushRetry();
      for (;;) {
        try {
          return await execute(override, meta);
        } catch (error) {
          throwIfSessionStreamDead(error);
          options.checkFailure?.(error);
          const renew = options.renew();
          if (renew === undefined || !rejectsCredential(error)) {
            const classified = classifyAttemptError(
              error,
              options.abortSignal,
              options.modelErrors,
            );
            failure = { error: classified };
            throw classified;
          }
          await renew(error);
          await options.beforeRetry?.(error);
        }
      }
    },
  };
}

export function captureAttachmentRenderer() {
  let active: RenderAttachment | undefined;
  return {
    attachments: {
      renderWith(render: RenderAttachment) {
        if (typeof render !== "function") throw new TypeError("renderWith() expects a function.");
        active = render;
      },
    } satisfies RequestAttachments,
    get: () => active,
  };
}

const FLOOR_ATTACHMENT_RENDERER: RenderAttachment = (file) =>
  file.storage === "sandbox"
    ? { kind: "note", text: `Attached file ${file.path} (${file.mediaType})` }
    : {
        fallback: `Attachment ${file.filename ?? "file"} could not be loaded from storage.`,
        kind: "inline",
      };

export async function materializeAttempt(
  messages: readonly ModelMessage[],
  profile: ModelProfile,
  ctx: ContextAccessor,
  attachments: AttachmentStager,
  renderAttachment?: RenderAttachment,
): Promise<ModelMessage[]> {
  const hydrated = await attachments.hydrateSandboxAttachments(
    messages,
    ctx,
    renderAttachment ?? FLOOR_ATTACHMENT_RENDERER,
  );
  return withTrailingUserNote(hydrated, undefined, profile);
}

export interface AttemptModelTarget {
  readonly model: LanguageModel;
  readonly profile: ModelProfile;
  readonly reference: RuntimeModelReference;
  readonly renew?: CredentialedModel["renew"];
  readonly scoped?: CredentialedModel["scoped"];
}

export function resolveAttemptAttribution(
  active: AttemptModelTarget,
  runtimeIdentity: StepRuntime["config"]["runtimeIdentity"],
  fallbackTag?: boolean,
  gateway?: GatewayModelPort,
): { readonly agentTag: string | undefined; readonly headers: Record<string, string> | undefined } {
  const headers = buildGatewayAttributionHeaders(active.profile, runtimeIdentity, gateway);
  return {
    agentTag: gatewayAgentTag(active.reference.gatewayAgentTag ?? fallbackTag, headers),
    headers,
  };
}

export async function prepareAndMaterializeShapedAttempt(
  runtime: StepRuntime,
  active: AttemptModelTarget,
  input: {
    readonly instructions: readonly InstructionBlock[];
    readonly messages: readonly ModelMessage[];
    readonly promptCache?: HarnessPromptCacheIntent;
    readonly providerOptions: Record<string, JsonObject> | undefined;
  },
  renderAttachment?: RenderAttachment,
): Promise<{
  readonly disablePromptCaching: boolean;
  readonly instructions: ReturnType<typeof modelInstructions>;
  readonly messages: ModelMessage[];
  readonly profile: ModelProfile;
  readonly providerOptions: Record<string, JsonObject> | undefined;
}> {
  const compiled = compileAttemptPromptCache(
    active.profile,
    input.promptCache,
    input.providerOptions,
  );
  const native = prepareNativeRequest(
    runtime.hostPorts.provider.nativeCompaction,
    compiled.profile,
    {
      messages: input.messages,
      providerOptions: compiled.providerOptions,
    },
  );
  return {
    disablePromptCaching: compiled.disableProviderCaching,
    instructions: modelInstructions({
      instructions: input.instructions,
      profile: compiled.profile,
    }),
    messages: await materializeAttempt(
      native.messages,
      compiled.profile,
      runtime.ctx,
      runtime.hostPorts.host.attachments,
      renderAttachment,
    ),
    profile: compiled.profile,
    providerOptions: native.providerOptions,
  };
}

export function refreshSwitchedRequest(input: {
  readonly current: HarnessRequest;
  readonly explicit: ReadonlySet<string>;
  readonly explicitProviderOptions?: Readonly<Record<string, JsonObject>>;
  readonly baseProviderOptions?: Readonly<Record<string, JsonObject>>;
  readonly defaultInstructions?: HarnessRequest["instructions"];
  readonly defaultMaxOutputTokens?: HarnessRequest["maxOutputTokens"];
  readonly defaultReasoning?: HarnessRequest["reasoning"];
  readonly defaultTools?: HarnessRequest["tools"];
}): HarnessRequest {
  const { current, explicit } = input;
  const providerOptions = mergeProviderOptionsShallow(
    input.baseProviderOptions,
    input.explicitProviderOptions,
  );
  const reasoning = explicit.has("reasoning") ? current.reasoning : input.defaultReasoning;
  const maxOutputTokens = explicit.has("maxOutputTokens")
    ? current.maxOutputTokens
    : input.defaultMaxOutputTokens;
  return definedFields<HarnessRequest>({
    instructions: explicit.has("instructions")
      ? current.instructions
      : (input.defaultInstructions ?? current.instructions),
    maxOutputTokens,
    messages: current.messages,
    promptCache: current.promptCache,
    providerOptions,
    reasoning,
    tools: explicit.has("tools") ? current.tools : (input.defaultTools ?? current.tools),
  });
}

export function prepareNativeRequest(
  nativeCompaction: StepRuntime["hostPorts"]["provider"]["nativeCompaction"],
  profile: ModelProfile,
  request: {
    readonly messages: readonly ModelMessage[];
    readonly providerOptions: Record<string, JsonObject> | undefined;
  },
): {
  readonly messages: ModelMessage[];
  readonly providerOptions: Record<string, JsonObject> | undefined;
} {
  if (nativeCompaction !== undefined) return nativeCompaction.prepareNative(profile, request);
  return { messages: [...request.messages], providerOptions: request.providerOptions };
}

export async function resolveAttemptModel(
  override: CallAttemptRequest["model"],
  base: AttemptModelTarget,
  resolveRuntimeModel: StepRuntime["config"]["resolveModel"],
  modelCredentials: NonNullable<StepRuntime["hostPorts"]["auth"]>["modelCredentials"],
  nativeCompaction?: StepRuntime["hostPorts"]["provider"]["nativeCompaction"],
): Promise<AttemptModelTarget> {
  if (override === undefined || override === base.reference.id || override === base.model)
    return base;
  const loaded = await credentialedModelOf(
    typeof override === "string" ? await resolveRuntimeModel({ id: override }) : override,
    modelCredentials,
  );
  return definedFields<AttemptModelTarget>({
    model: loaded.model,
    profile: resolveBaseModelProfile(
      loaded.model,
      undefined,
      nativeCompaction?.nativeFor(modelIdentity(loaded.model)),
    ),
    reference: {
      id: typeof override === "string" ? override : modelIdentity(loaded.model).modelId,
    },
    renew: loaded.renew,
    scoped: loaded.scoped,
  });
}

export function rewriteTurnHistory(
  previous: readonly HarnessModelMessage[],
  transform: (messages: readonly EveModelMessage[]) => readonly EveModelMessage[],
): HarnessModelMessage[] {
  const previousEve = fromAiSdkMessages(previous);
  const byEve = new Map(previousEve.map((message, index) => [message, previous[index]!]));
  const rewrittenEve = transform([...previousEve]);
  const rewritten = validateHarnessModelMessages(
    rewrittenEve.map((message) => byEve.get(message) ?? toAiSdkMessage(message)),
  );
  const originalIndices = new Map(previous.map((message, index) => [message, index]));
  if (
    rewritten.length !== previous.length ||
    rewritten.some((message, index) => {
      const original = previous[index];
      const originalIndex = originalIndices.get(message);
      return (
        original === undefined ||
        message.role !== original.role ||
        (originalIndex !== undefined && originalIndex !== index && message !== original) ||
        turnAnchorOf(message) !== turnAnchorOf(original) ||
        messageOriginOf(message) !== messageOriginOf(original) ||
        (isUserModelMessage(message) &&
          isUserModelMessage(original) &&
          message.kind !== original.kind)
      );
    })
  ) {
    throw new Error('Harness "call" history rewrites must preserve message order and identity.');
  }
  return rewritten;
}

export interface ResolvedTurnTarget {
  readonly active: AttemptModelTarget;
  readonly activeCatalog: StepCatalog;
  readonly activeDraftTools: Readonly<Record<string, HarnessTool>>;
  readonly activeInitialInstructions: readonly InstructionBlock[];
  readonly activeSnapshot: NonNullable<ReturnType<typeof modelSnapshotOf>>;
}

export async function resolveModelSwitchTarget(
  runtime: StepRuntime,
  store: SessionStore,
  baseTarget: AttemptModelTarget,
  catalog: StepCatalog,
  draftTools: Readonly<Record<string, HarnessTool>>,
  initialInstructions: readonly InstructionBlock[],
  nextModel: CallAttemptRequest["model"],
  current: CallAttemptRequest,
  explicit: ReadonlySet<string>,
  explicitProviderOptions?: Readonly<Record<string, JsonObject>>,
): Promise<{
  readonly model: NonNullable<ReturnType<typeof modelSnapshotOf>>;
  readonly request: HarnessRequest;
  readonly target: ResolvedTurnTarget;
}> {
  const active = await resolveAttemptModel(
    nextModel,
    baseTarget,
    runtime.config.resolveModel,
    runtime.hostPorts.auth?.modelCredentials,
    runtime.hostPorts.provider.nativeCompaction,
  );
  const activeSnapshot = modelSnapshotOf(
    active.reference,
    modelIdentity(active.model),
    active.profile,
  )!;
  let activeDraftTools = draftTools;
  let activeCatalog = catalog;
  let activeInitialInstructions = initialInstructions;
  if (active.model !== baseTarget.model) {
    const destStep = stepSourceOf(runtime, store);
    const destDraft = await stepDraft(destStep, undefined, activeSnapshot);
    const destTable = await destDraft.tools();
    activeDraftTools = toPublicTools(destTable);
    activeCatalog = stepCatalogFromTable(destTable, destStep.session.rootSessionId !== undefined);
    activeInitialInstructions = partsOf(await destDraft.system());
  }
  const destReasoning =
    runtime.ctx.get(AgentSessionRuntimeOverridesKey)?.reasoning ??
    active.reference.reasoning ??
    agentSettings(runtime).reasoning;
  if (explicit.has("tools")) {
    for (const [name, tool] of Object.entries(current.tools)) {
      if (!Object.hasOwn(activeDraftTools, name) || tool.name !== name) {
        throw new Error(
          `Harness "call" offered tool "${tool.name}" which is not available for fallback model "${active.reference.id}".`,
        );
      }
    }
  }
  const refreshed = refreshSwitchedRequest({
    baseProviderOptions: active.reference.providerOptions as
      | Readonly<Record<string, JsonObject>>
      | undefined,
    current,
    defaultInstructions: activeInitialInstructions,
    defaultReasoning: destReasoning,
    defaultTools: activeDraftTools,
    explicit,
    explicitProviderOptions,
  });
  return {
    model: activeSnapshot,
    request: refreshed,
    target: {
      active,
      activeCatalog,
      activeDraftTools,
      activeInitialInstructions,
      activeSnapshot,
    },
  };
}
