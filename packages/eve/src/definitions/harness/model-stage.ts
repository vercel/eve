import type { LanguageModel } from "ai";

import { isContextContainer, type ContextContainer } from "#context/container.js";
import { ContextKey, type ContextAccessor, type ContextReader } from "#context/key.js";
import {
  AgentSessionRuntimeOverridesKey,
  AuthKey,
  DynamicSubagentAgentConfigKey,
  LiveCacheScopeKey,
  SessionIdKey,
  type LiveDynamicModelSelection,
} from "#context/keys.js";
import { createLogger } from "#context/logging.js";
import { runInReadOnlyState, runOutsideReadOnlyState } from "#context/read-only-state.js";
import { mergeProviderOptionsShallow } from "#definitions/harness/call-stage.js";
import {
  EMPTY_TOOLS,
  observerCtxFor,
  once,
  runOnion,
  type HarnessStack,
  type InternalLayerRun,
} from "#definitions/harness/stack.js";
import { digestOf } from "#definitions/memo-version.js";
import type { ModelProfile } from "#execution/model-port/prompt-cache.js";
import { isDefinedModel } from "#models/definition.js";
import type * as AD from "#shared/agent-definition.js";
import { DefinitionFailedError } from "#shared/definition-error.js";
import { toErrorMessage } from "#shared/errors.js";
import { eveGlobal } from "#shared/eve-global.js";
import type {
  HarnessDefinition,
  HarnessModelPromptCache,
  HarnessModelSnapshot,
} from "#shared/harness-definition.js";
import { definedFields } from "#shared/objects.js";

const log = /*#__PURE__*/ createLogger("harness.step");

type KeptModel = {
  readonly live?: true;
  readonly reference: AD.RuntimeModelReference | null;
};

export type ModelChoice = LiveDynamicModelSelection;
export type ResolvedModelChoice = { readonly choice: ModelChoice; readonly live?: ModelChoice };
export type HydrateModelReference = (
  reference: AD.RuntimeModelReference,
  model?: AD.RuntimeModel,
) => Promise<AD.RuntimeModelReference>;
export type ResolveHarnessModel = (
  result: AD.PublicAgentDynamicModelResult,
) => ResolvedModelChoice | Promise<ResolvedModelChoice>;
export const ChosenModelKey = /*#__PURE__*/ new ContextKey<{
  readonly reference: AD.RuntimeModelReference;
}>("eve.model");
const ModelCacheKey = /*#__PURE__*/ new ContextKey<Readonly<Record<string, KeptModel>>>(
  "eve.harness.model",
);
const StackShapeKey = /*#__PURE__*/ new ContextKey<{
  readonly revision?: string;
  readonly shape: string;
}>("eve.harness.stackShape");
const stackShapes = new WeakMap<HarnessStack, string>();
const liveModels = /*#__PURE__*/ eveGlobal(
  "eve.harness.live-models",
  () => new Map<string, Map<string, ModelChoice>>(),
);

export function liveSessionKeyOf(ctx: Pick<ContextReader, "get">, sessionId: string): string {
  const scope = ctx.get(LiveCacheScopeKey) ?? "";
  const auth = ctx.get(AuthKey);
  const principal =
    auth === undefined || auth === null
      ? ""
      : `${auth.authenticator}:${auth.principalType}:${auth.principalId}`;
  return `${scope}\0${sessionId}\0${principal}`;
}

export function deleteLiveSessionKeys<T>(entries: Map<string, T>, sessionId: string): void {
  entries.delete(sessionId);
  const needle = `\0${sessionId}\0`;
  for (const key of entries.keys()) {
    if (key.includes(needle)) entries.delete(key);
  }
}

export function touchLiveSession<T>(entries: Map<string, T>, key: string, value: T): void {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size > 1_024) entries.delete(entries.keys().next().value!);
}

export const forgetHarnessLive = (sessionId: string): void => {
  deleteLiveSessionKeys(liveModels, sessionId);
};

export function invalidateHarnessCaches(
  ctx: ContextContainer,
  stack: HarnessStack,
  revision?: string,
): boolean {
  let shape = stackShapes.get(stack);
  if (shape === undefined) {
    shape = digestOf([
      stack.naked,
      stack.activeStages,
      stack.layers.map(({ definition, id, label }) => [
        id ?? null,
        label,
        definition ? Object.keys(definition).sort() : null,
      ]),
    ]);
    stackShapes.set(stack, shape);
  }
  const previous = ctx.get(StackShapeKey);
  const nextRevision = revision ?? previous?.revision;
  if (previous?.shape === shape && previous.revision === nextRevision) return false;
  ctx.set(StackShapeKey, definedFields({ revision: nextRevision, shape }));
  ctx.delete(ModelCacheKey);
  ctx.delete(ChosenModelKey);
  const sessionId = ctx.get(SessionIdKey);
  if (sessionId !== undefined) forgetHarnessLive(sessionId);
  return true;
}

const ERR_CODE = "EVE_DYNAMIC_MODEL_SELECTION_FAILED";
export class DynamicModelSelectionError extends Error {
  readonly code = ERR_CODE;
  override readonly name = "DynamicModelSelectionError";
  constructor(error: unknown) {
    super(toErrorMessage(error), { cause: error });
  }
}
export const isDynamicModelSelectionError = (e: unknown): e is DynamicModelSelectionError =>
  e instanceof DynamicModelSelectionError ||
  (typeof e === "object" && e !== null && (e as { readonly code?: unknown }).code === ERR_CODE);

export const givenModel = (ctx: Pick<ContextReader, "get">): AD.RuntimeModelReference | undefined =>
  ctx.get(AgentSessionRuntimeOverridesKey)?.model ?? ctx.get(DynamicSubagentAgentConfigKey)?.model;
export const currentModel = (
  ctx: Pick<ContextReader, "get">,
): AD.RuntimeModelReference | undefined => ctx.get(ChosenModelKey)?.reference ?? givenModel(ctx);
export const effectiveModelId = (ctx: Pick<ContextReader, "get">): string | undefined =>
  currentModel(ctx)?.id;

export function modelSnapshotOf(
  ref: AD.RuntimeModelReference | undefined,
  identity?: { readonly provider?: string },
  profile?: Pick<ModelProfile, "anthropicCache" | "gateway" | "provider">,
): HarnessModelSnapshot | undefined {
  if (!ref) return undefined;
  const anthropic = profile
    ? profile.anthropicCache
      ? { ttl: profile.anthropicCache.ttl }
      : profile.gateway && profile.provider === "anthropic"
        ? {}
        : undefined
    : ref.promptCache?.anthropic;
  const gateway = profile?.gateway === true ? true : undefined;
  const experimentalCacheAwareWaits = ref.experimentalCacheAwareWaits === true ? true : undefined;
  const promptCache: HarnessModelPromptCache | undefined =
    anthropic || gateway || experimentalCacheAwareWaits
      ? definedFields({ anthropic, experimentalCacheAwareWaits, gateway })
      : undefined;
  return definedFields<HarnessModelSnapshot>({
    contextWindowTokens: ref.contextWindowTokens,
    id: ref.id,
    maxOutputTokens: ref.maxOutputTokens,
    promptCache,
    provider: identity?.provider,
    reasoning: ref.reasoning,
  });
}

const isSelection = (
  v: AD.PublicAgentDynamicModelResult,
): v is AD.PublicAgentModelSelectionDefinition<AD.PublicAgentTurnModelDefinition> =>
  typeof v === "object" && v !== null && "model" in v;
const definedModelOptions = ({
  experimentalCacheAwareWaits,
  gatewayAgentTag,
  promptCache,
  providerOptions,
}: AD.AgentModelOptionsDefinition) =>
  definedFields({ experimentalCacheAwareWaits, gatewayAgentTag, promptCache, providerOptions });

function modelResultOf(
  choice: ModelChoice | undefined,
): AD.PublicAgentDynamicModelResult | undefined {
  if (!choice) return undefined;
  const { contextWindowTokens, id, reasoning } = choice.reference;
  const model = (choice.model ?? id) as AD.PublicAgentTurnModelDefinition;
  const modelOptions = definedModelOptions(choice.reference);
  const hasOpts = Object.keys(modelOptions).length > 0;
  return reasoning === undefined && contextWindowTokens === undefined && !hasOpts
    ? (model as AD.PublicAgentDynamicModelResult)
    : definedFields({
        model,
        modelContextWindowTokens: contextWindowTokens,
        modelOptions: hasOpts ? modelOptions : undefined,
        reasoning,
      });
}

function mergeModelOptions(
  under: ModelChoice,
  chosen: AD.PublicAgentModelSelectionDefinition<AD.PublicAgentTurnModelDefinition>,
): ModelChoice {
  const options = definedModelOptions(chosen.modelOptions ?? {});
  const providerOptions = mergeProviderOptionsShallow(
    under.reference.providerOptions,
    options.providerOptions,
  );
  const reference = {
    ...under.reference,
    ...definedFields({
      contextWindowTokens: chosen.modelContextWindowTokens,
      reasoning: chosen.reasoning,
    }),
    ...options,
    ...(providerOptions !== undefined && { providerOptions }),
  };
  return under.model === undefined ? { reference } : { model: under.model, reference };
}

function resolveCoreModel(result: AD.PublicAgentDynamicModelResult): ResolvedModelChoice {
  if (typeof result === "string") return { choice: { reference: { id: result } } };
  if (isDefinedModel(result)) {
    const c: ModelChoice = { model: result, reference: { credentialed: true, id: result.id } };
    return { choice: c, live: c };
  }
  if (typeof result === "object" && result !== null && "modelId" in result) {
    const c: ModelChoice = {
      model: result as LanguageModel,
      reference: { id: String((result as { readonly modelId: unknown }).modelId) },
    };
    return { choice: c, live: c };
  }
  if (isSelection(result)) {
    const m = mergeModelOptions(resolveCoreModel(result.model).choice, result);
    return m.model === undefined ? { choice: m } : { choice: m, live: m };
  }
  throw new Error("Harness model must return a model ID, language model, or options for one.");
}

async function hydrateChoice(
  choice: ModelChoice | undefined,
  hydrate: HydrateModelReference | undefined,
): Promise<ModelChoice | undefined> {
  if (choice === undefined || hydrate === undefined) return choice;
  const reference = await hydrate(choice.reference, choice.model);
  return reference === choice.reference ? choice : { ...choice, reference };
}

async function layerModel(
  id: string,
  label: string,
  run: InternalLayerRun,
  model: NonNullable<HarnessDefinition["model"]>,
  below: () => Promise<ModelChoice | undefined>,
  resolveModel: ResolveHarnessModel,
  hydrate: HydrateModelReference | undefined,
): Promise<ModelChoice | undefined> {
  const { purpose = "turn", turnLiveModel, turnModel } = run.where.model ?? {};
  const loadBelow = once(below);
  const sessionId = run.container.get(SessionIdKey);
  if (sessionId === undefined) return await loadBelow();
  const liveKey = liveSessionKeyOf(run.container, sessionId);
  const existing = purpose === "turn" ? run.container.get(ModelCacheKey)?.[id] : undefined;
  if (purpose === "turn" && run.mode === "read") {
    if (existing?.reference == null) return await loadBelow();
    if (existing.live !== true) return { reference: existing.reference };
    const entries = liveModels.get(liveKey);
    const live = entries?.get(id);
    if (entries && live) {
      touchLiveSession(liveModels, liveKey, entries);
      return live;
    }
  }
  try {
    let under: ModelChoice | undefined;
    let called = false;
    const fallback =
      purpose === "compaction" && turnModel
        ? definedFields({ model: turnLiveModel, reference: turnModel })
        : undefined;
    const belowResult = once(async () => {
      called = true;
      under = await hydrateChoice(await runOutsideReadOnlyState(() => loadBelow()), hydrate);
      return modelResultOf(under ?? fallback);
    });
    const chosen = await runInReadOnlyState(
      () => model(definedFields({ ...observerCtxFor(run), purpose, turnModel }), belowResult),
      "model",
    );
    let choice: ModelChoice | undefined;
    let live: ModelChoice | undefined;
    const effective = under ?? fallback;
    if (chosen !== undefined && !(called && chosen === (await belowResult()))) {
      if (
        called &&
        effective &&
        isSelection(chosen) &&
        chosen.model === (effective.model ?? effective.reference.id)
      ) {
        choice = mergeModelOptions(effective, chosen);
        live = choice.model !== undefined ? choice : undefined;
      } else {
        ({ choice, live } = await resolveModel(chosen));
      }
      choice = await hydrateChoice(choice, hydrate);
      if (purpose === "compaction" && choice) {
        choice = { ...choice, reference: { ...choice.reference, sourceField: "compaction.model" } };
      }
      if (live !== undefined && choice !== undefined) live = choice;
    }
    if (purpose === "turn" && !run.where.signal?.aborted) {
      (run.container as ContextContainer).set(ModelCacheKey, {
        ...run.container.get(ModelCacheKey),
        [id]: definedFields({
          live: live ? (true as const) : undefined,
          reference: choice?.reference ?? null,
        }),
      });
      if (!live) liveModels.get(liveKey)?.delete(id);
      else {
        const entries = liveModels.get(liveKey) ?? new Map<string, ModelChoice>();
        touchLiveSession(liveModels, liveKey, entries);
        entries.set(id, live);
      }
    }
    return choice ?? (await loadBelow());
  } catch (error) {
    if (run.mode === "evaluate") {
      log.error(`Harness model "${label}" failed; the turn fails.`, {
        error: toErrorMessage(error),
      });
      throw new DefinitionFailedError(label, error);
    }
    log.warn(`Harness model "${label}" didn't evaluate for this step.`, {
      error: toErrorMessage(error),
    });
    return existing?.reference != null ? { reference: existing.reference } : await loadBelow();
  }
}

export async function chooseModel(
  stack: HarnessStack,
  ctx: ContextAccessor,
  input: Pick<InternalLayerRun, "container" | "mode" | "where">,
): Promise<ModelChoice | undefined> {
  if (isContextContainer(ctx)) invalidateHarnessCaches(ctx, stack);
  const fns = stack.layers.flatMap((l) => {
    if (l.resolveModel) return [l.resolveModel];
    const m = l.definition?.model;
    return typeof m === "function"
      ? [
          (run: InternalLayerRun, below: () => Promise<ModelChoice | undefined>) =>
            layerModel(
              `${l.id ?? l.label}:model`,
              `${l.label}#model`,
              run,
              m,
              below,
              l.resolveHarnessModel ?? resolveCoreModel,
              stack.hydrateModelReference,
            ),
        ]
      : [];
  });
  const choice = await hydrateChoice(
    await runOnion<(typeof fns)[number], undefined, ModelChoice | undefined>(
      fns,
      undefined,
      (fn, _, below) =>
        fn(
          {
            ...input,
            getModel: async () => undefined,
            getTools: async () => ({}),
            model: undefined,
            system: [],
            tools: EMPTY_TOOLS,
          },
          () => below(),
        ),
      () => undefined,
    ),
    stack.hydrateModelReference,
  );
  if (choice && (input.where.model?.purpose ?? "turn") === "turn" && !input.where.signal?.aborted)
    ctx.set(ChosenModelKey, { reference: choice.reference });
  return choice;
}
