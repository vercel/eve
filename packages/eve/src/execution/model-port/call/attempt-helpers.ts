import { type LanguageModel, type ModelMessage, streamText, type ToolSet } from "ai";

import type {
  AttachmentStager,
  CredentialedModel,
  GatewayModelPort,
  ModelErrorsPort,
} from "#context/core-host.js";
import type { ContextAccessor } from "#context/key.js";
import { AgentSessionRuntimeOverridesKey } from "#context/keys.js";
import { harnessObserverContext, partsOf, toPublicTools } from "#definitions/harness/context.js";
import {
  DefinitionFailedError,
  mergeProviderOptionsShallow,
  modelSnapshotOf,
  runRequestStage,
  stepCatalogFromTable,
  resolveStep,
  type CallAttemptMeta,
  type CallAttemptRequest,
  type HarnessStack,
  type HydrateModelReference,
} from "#definitions/harness/stack.js";
import { agentSettings } from "#execution/core/effective-agent-config.js";
import { stepSourceOf, type SessionStore, type StepRuntime } from "#execution/core/step-session.js";
import { fromAiSdkMessages, toAiSdkMessage } from "#execution/model-port/message-codec.js";
import {
  compileAttemptPromptCache,
  modelIdentity,
  resolveBaseModelProfile,
  type ModelProfile,
} from "#execution/model-port/prompt-cache.js";
import {
  isUserModelMessage,
  messageOriginOf,
  turnAnchorOf,
  validateHarnessModelMessages,
  type HarnessModelMessage,
} from "#harness/messages.js";
import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";
import { isTurnCancellation } from "#harness/turn-cancellation.js";
import type { RuntimeModelReference } from "#shared/agent-definition.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type {
  HarnessAnnouncementInput,
  HarnessModelSnapshot,
  HarnessPromptCacheIntent,
  HarnessRequest,
  HarnessTool,
  HarnessToolChoice,
  InstructionBlock,
  RenderAttachment,
  ToolDirectory,
} from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import { isModelCallError } from "#shared/model-error.js";
import { definedFields } from "#shared/objects.js";
import { validateToolChoiceAndTimeout } from "#shared/validate-harness-request.js";
import type { StepCatalog } from "#shared/step-catalog.js";

import { credentialedModelOf } from "./credentialed-model.js";
import { credentialErrorIn, rejectsCredential, toModelCallError } from "./errors.js";
import { buildGatewayAttributionHeaders, gatewayAgentTag } from "./model.js";
import { modelInstructions, withTrailingUserNote } from "./request.js";
import { withGeminiToolSchemas } from "./tools.js";

const MODEL_FIRST_CHUNK_TIMEOUT_MS = 4 * 60_000;
const MODEL_OUTPUT_TIMEOUT_MS = 6 * 60_000;
const EMPTY_META: CallAttemptMeta = { explicit: new Set() };

class WrappedStageError {
  readonly error: unknown;
  constructor(error: unknown) {
    this.error = error;
  }
}

export class CompactionStageError extends WrappedStageError {}
export class EagerRetryBlockedError extends WrappedStageError {}
export class UsageLimitStageError extends WrappedStageError {}

export interface AttemptModelTarget {
  readonly model: LanguageModel;
  readonly profile: ModelProfile;
  readonly reference: RuntimeModelReference;
  readonly renew?: CredentialedModel["renew"];
  readonly scoped?: CredentialedModel["scoped"];
}

export interface ResolvedTurnTarget {
  readonly active: AttemptModelTarget;
  readonly catalog: StepCatalog;
  readonly instructions: readonly InstructionBlock[];
  readonly snapshot: NonNullable<ReturnType<typeof modelSnapshotOf>>;
  readonly tools: Readonly<Record<string, HarnessTool>>;
}

export const snapshotOf = (t: AttemptModelTarget) =>
  modelSnapshotOf(t.reference, modelIdentity(t.model), t.profile)!;

export function stripWebSearchInclude(
  providerOptions: Record<string, JsonObject> | undefined,
  strip: boolean,
) {
  const openai = strip ? providerOptions?.openai : undefined;
  if (!openai || !Array.isArray(openai.include)) return providerOptions;
  const include = openai.include.filter((item) => item !== "web_search_call.action.sources");
  if (include.length === openai.include.length) return providerOptions;
  const next: Record<string, JsonObject[string]> = { ...openai };
  if (include.length) next.include = include;
  else delete next.include;
  return { ...providerOptions, openai: next };
}

export function toAiSdkToolChoice(
  toolChoice: HarnessToolChoice | undefined,
): Parameters<typeof streamText<ToolSet>>[0]["toolChoice"] {
  if (toolChoice === undefined || typeof toolChoice === "string") return toolChoice;
  return { toolName: toolChoice.tool, type: "tool" };
}

export function streamModelAttempt(
  override: Pick<CallAttemptRequest, "reasoning" | "timeout" | "toolChoice">,
  options: Parameters<typeof streamText<ToolSet>>[0],
): ReturnType<typeof streamText<ToolSet>> {
  validateToolChoiceAndTimeout(override.toolChoice, override.timeout, options.tools, "call");
  const toolChoice = toAiSdkToolChoice(override.toolChoice);
  const totalMs = override.timeout?.totalMs;
  return streamText({
    ...options,
    model: options.tools ? withGeminiToolSchemas(options.model) : options.model,
    ...(toolChoice !== undefined && { toolChoice }),
    maxRetries: 0,
    reasoning: override.reasoning ?? options.reasoning,
    timeout: {
      chunkMs: override.timeout?.chunkMs ?? MODEL_OUTPUT_TIMEOUT_MS,
      firstChunkMs: override.timeout?.firstChunkMs ?? MODEL_FIRST_CHUNK_TIMEOUT_MS,
      ...(totalMs !== undefined && { totalMs }),
    },
  });
}

export function modelAttempts<TResult, TTarget = unknown>(
  execute: (override: CallAttemptRequest, meta: CallAttemptMeta<TTarget>) => Promise<TResult>,
  options: {
    readonly abortSignal?: AbortSignal;
    readonly beforeAttempt?: () => void;
    readonly beforeRetry?: (error: unknown) => Promise<void>;
    readonly checkFailure?: (error: unknown) => void;
    readonly modelErrors?: ModelErrorsPort;
    readonly renew: () => CredentialedModel["renew"];
  },
) {
  let failure: { readonly error: unknown } | undefined;
  const flushRetry = async () => {
    if (!failure) return;
    const { error } = failure;
    failure = undefined;
    await options.beforeRetry?.(error);
  };
  return {
    flushRetry,
    run: async (override: CallAttemptRequest, meta = EMPTY_META as CallAttemptMeta<TTarget>) => {
      options.beforeAttempt?.();
      await flushRetry();
      for (;;) {
        try {
          return await execute(override, meta);
        } catch (error) {
          throwIfSessionStreamDead(error);
          options.checkFailure?.(error);
          const renew = options.renew();
          if (!renew || !rejectsCredential(error)) {
            const classified =
              options.abortSignal?.aborted === true ||
              isModelCallError(error) ||
              error instanceof CompactionStageError ||
              error instanceof UsageLimitStageError ||
              error instanceof DefinitionFailedError ||
              isTurnCancellation(error) ||
              credentialErrorIn(error) !== undefined ||
              (error instanceof Error && error.name === "AbortError")
                ? error
                : toModelCallError(error, options.modelErrors);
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

export async function runShapedRequest(
  runtime: StepRuntime,
  store: SessionStore,
  stack: HarnessStack,
  purpose: "turn" | "compaction",
  attempt: number,
  model: HarnessModelSnapshot,
  history: readonly ModelMessage[],
  toolDirectory: ToolDirectory,
  baseRequest: HarnessRequest,
  announce?: (announcement: HarnessAnnouncementInput) => void,
  sessionId?: string,
): Promise<readonly [HarnessRequest, RenderAttachment | undefined]> {
  let renderAttachment: RenderAttachment | undefined;
  const session = store.session();
  const shaped = await runRequestStage(
    stack,
    () => ({
      ...harnessObserverContext(runtime.ctx, {
        finalReplyOnly: runtime.finalReplyOnly,
        history,
        outputSchema: session.outputSchema,
        session,
        ...(sessionId !== undefined && { sessionId }),
        view: store.view().projection.view,
      }),
      ...(runtime.config.abortSignal !== undefined && { abortSignal: runtime.config.abortSignal }),
      announce: announce ?? (() => {}),
      attachments: {
        renderWith(render: RenderAttachment) {
          if (typeof render !== "function") throw new TypeError("renderWith() expects a function.");
          renderAttachment = render;
        },
      },
      attempt,
      getToolDirectory: async () => toolDirectory,
      model,
      purpose,
      step: store.position().stepIndex,
    }),
    async () => baseRequest,
  );
  return [shaped, renderAttachment] as const;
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
) {
  return withTrailingUserNote(
    await attachments.hydrateSandboxAttachments(
      messages,
      ctx,
      renderAttachment ?? FLOOR_ATTACHMENT_RENDERER,
    ),
    undefined,
    profile,
  );
}

export function mergeRequestHeaders(
  base: Readonly<Record<string, string>> | undefined,
  override: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!override) return base && { ...base };
  const out: Record<string, string> = { ...base };
  const keys = new Map(Object.keys(out).map((k) => [k.toLowerCase(), k]));
  for (const [k, v] of Object.entries(override)) {
    const l = k.toLowerCase();
    const ex = keys.get(l);
    if (l === "user-agent" && ex && out[ex]) {
      out[ex] = v.includes(out[ex]!) ? v : `${out[ex]} ${v}`.trim();
    } else {
      if (ex && ex !== k) delete out[ex];
      out[k] = v;
      keys.set(l, k);
    }
  }
  return out;
}

export function resolveAttemptAttribution(
  active: AttemptModelTarget,
  runtimeIdentity: StepRuntime["config"]["runtimeIdentity"],
  fallbackTag?: boolean,
  gateway?: GatewayModelPort,
) {
  const headers = buildGatewayAttributionHeaders(active.profile, runtimeIdentity, gateway);
  return [
    gatewayAgentTag(active.reference.gatewayAgentTag ?? fallbackTag, headers),
    headers,
  ] as const;
}

export const prepareNativeRequest = (
  nativeCompaction: StepRuntime["hostPorts"]["provider"]["nativeCompaction"],
  profile: ModelProfile,
  messages: readonly ModelMessage[],
  providerOptions: Record<string, JsonObject> | undefined,
) =>
  nativeCompaction !== undefined
    ? nativeCompaction.prepareNative(profile, { messages, providerOptions })
    : { messages: [...messages], providerOptions };

export function prepareShapedAttempt(
  runtime: StepRuntime,
  active: AttemptModelTarget,
  instructions: readonly InstructionBlock[],
  messages: readonly ModelMessage[],
  promptCache: HarnessPromptCacheIntent | undefined,
  providerOptions: Record<string, JsonObject> | undefined,
) {
  const compiled = compileAttemptPromptCache(active.profile, promptCache, providerOptions);
  const native = prepareNativeRequest(
    runtime.hostPorts.provider.nativeCompaction,
    compiled.profile,
    messages,
    compiled.providerOptions,
  );
  return [
    compiled.profile,
    compiled.disableProviderCaching,
    modelInstructions({
      disableCache: compiled.disableProviderCaching,
      instructions,
      profile: compiled.profile,
    }),
    native.messages,
    native.providerOptions,
  ] as const;
}

export function refreshSwitchedRequest(
  current: HarnessRequest,
  explicit: ReadonlySet<string>,
  baseProviderOptions?: Readonly<Record<string, JsonObject>>,
  explicitProviderOptions?: Readonly<Record<string, JsonObject>>,
  defaultInstructions?: HarnessRequest["instructions"],
  defaultMaxOutputTokens?: HarnessRequest["maxOutputTokens"],
  defaultReasoning?: HarnessRequest["reasoning"],
  defaultTools?: HarnessRequest["tools"],
): HarnessRequest {
  return definedFields<HarnessRequest>({
    allowEmptyStop: current.allowEmptyStop,
    instructions: explicit.has("instructions")
      ? current.instructions
      : (defaultInstructions ?? current.instructions),
    maxOutputTokens: explicit.has("maxOutputTokens")
      ? current.maxOutputTokens
      : defaultMaxOutputTokens,
    messages: current.messages,
    promptCache: current.promptCache,
    providerOptions: mergeProviderOptionsShallow(baseProviderOptions, explicitProviderOptions),
    reasoning: explicit.has("reasoning") ? current.reasoning : defaultReasoning,
    timeout: current.timeout,
    toolChoice: current.toolChoice,
    tools: explicit.has("tools") ? current.tools : (defaultTools ?? current.tools),
  });
}

export async function resolveAttemptModel(
  override: CallAttemptRequest["model"],
  base: AttemptModelTarget,
  resolveRuntimeModel: StepRuntime["config"]["resolveModel"],
  modelCredentials: NonNullable<StepRuntime["hostPorts"]["auth"]>["modelCredentials"],
  nativeCompaction?: StepRuntime["hostPorts"]["provider"]["nativeCompaction"],
  hydrateModelReference?: HydrateModelReference,
): Promise<AttemptModelTarget> {
  if (override === undefined || override === base.reference.id || override === base.model)
    return base;
  const loaded = await credentialedModelOf(
    typeof override === "string" ? await resolveRuntimeModel({ id: override }) : override,
    modelCredentials,
  );
  const rawReference: RuntimeModelReference = {
    id: typeof override === "string" ? override : modelIdentity(loaded.model).modelId,
  };
  const reference =
    hydrateModelReference !== undefined
      ? await hydrateModelReference(
          rawReference,
          typeof override === "string" ? undefined : loaded.model,
        )
      : rawReference;
  return definedFields<AttemptModelTarget>({
    model: loaded.model,
    profile: resolveBaseModelProfile(
      loaded.model,
      undefined,
      nativeCompaction?.nativeFor(modelIdentity(loaded.model)),
    ),
    reference,
    renew: loaded.renew,
    scoped: loaded.scoped,
  });
}

export function rewriteTurnHistory(
  previous: readonly HarnessModelMessage[],
  transform: (messages: readonly EveModelMessage[]) => readonly EveModelMessage[],
): HarnessModelMessage[] {
  const prevEve = fromAiSdkMessages(previous);
  const byEve = new Map(prevEve.map((m, i) => [m, previous[i]!]));
  const rewritten = validateHarnessModelMessages(
    transform([...prevEve]).map((m) => byEve.get(m) ?? toAiSdkMessage(m)),
  );
  const origIdx = new Map(previous.map((m, i) => [m, i]));
  if (
    rewritten.length !== previous.length ||
    rewritten.some((m, i) => {
      const orig = previous[i];
      const idx = origIdx.get(m);
      return (
        !orig ||
        m.role !== orig.role ||
        (idx !== undefined && idx !== i && m !== orig) ||
        turnAnchorOf(m) !== turnAnchorOf(orig) ||
        messageOriginOf(m) !== messageOriginOf(orig) ||
        (isUserModelMessage(m) && isUserModelMessage(orig) && m.kind !== orig.kind)
      );
    })
  ) {
    throw new Error('Harness "call" history rewrites must preserve message order and identity.');
  }
  return rewritten;
}

export async function resolveModelSwitchTarget(
  runtime: StepRuntime,
  store: SessionStore,
  base: ResolvedTurnTarget,
  nextModel: CallAttemptRequest["model"],
  current: CallAttemptRequest,
  explicit: ReadonlySet<string>,
  explicitProviderOptions?: Readonly<Record<string, JsonObject>>,
) {
  const active = await resolveAttemptModel(
    nextModel,
    base.active,
    runtime.config.resolveModel,
    runtime.hostPorts.auth?.modelCredentials,
    runtime.hostPorts.provider.nativeCompaction,
    runtime.config.harness.hydrateModelReference,
  );
  const snapshot = snapshotOf(active);
  let { catalog, instructions, tools } = base;
  if (active.model !== base.active.model || active.reference.id !== base.active.reference.id) {
    const destStep = stepSourceOf(runtime, store);
    const { draft: destDraft } = await resolveStep(destStep, { model: snapshot });
    const destTable = await destDraft.tools();
    const subagent = destStep.session.rootSessionId !== undefined;
    tools = toPublicTools(destTable, subagent);
    catalog = stepCatalogFromTable(destTable, subagent);
    instructions = partsOf(await destDraft.system());
  }
  if (explicit.has("tools")) {
    for (const [name, tool] of Object.entries(current.tools)) {
      if (!Object.hasOwn(tools, name) || tool.name !== name) {
        throw new Error(
          `Harness "call" offered tool "${tool.name}" which is not available for fallback model "${active.reference.id}".`,
        );
      }
    }
  }
  return {
    model: snapshot,
    request: refreshSwitchedRequest(
      current,
      explicit,
      active.reference.providerOptions as Readonly<Record<string, JsonObject>> | undefined,
      explicitProviderOptions,
      instructions,
      undefined,
      runtime.ctx.get(AgentSessionRuntimeOverridesKey)?.reasoning ??
        active.reference.reasoning ??
        agentSettings(runtime).reasoning,
      tools,
    ),
    target: {
      active,
      catalog,
      instructions,
      snapshot,
      tools,
    } satisfies ResolvedTurnTarget,
  };
}
