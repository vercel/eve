import type { LanguageModel } from "ai";

import { ContextKey, type ContextAccessor, type ContextReader } from "#context/key.js";
import {
  AgentSessionRuntimeOverridesKey,
  DynamicSubagentAgentConfigKey,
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
import type { ModelProfile } from "#execution/model-port/prompt-cache.js";
import { isDefinedModel } from "#models/definition.js";
import type * as AD from "#shared/agent-definition.js";
import { DefinitionFailedError } from "#shared/definition-error.js";
import { toErrorMessage } from "#shared/errors.js";
import type {
  HarnessDefinition,
  HarnessModelPromptCache,
  HarnessModelSnapshot,
} from "#shared/harness-definition.js";
import { definedFields } from "#shared/objects.js";

const log = /*#__PURE__*/ createLogger("harness.step");

export type ModelChoice = LiveDynamicModelSelection;
export type ResolvedModelChoice = { readonly choice: ModelChoice; readonly live?: ModelChoice };
export type ResolveHarnessModel = (
  result: AD.PublicAgentDynamicModelResult,
) => ResolvedModelChoice | Promise<ResolvedModelChoice>;
export const ChosenModelKey = /*#__PURE__*/ new ContextKey<{
  readonly reference: AD.RuntimeModelReference;
}>("eve.model");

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

async function layerModel(
  label: string,
  run: InternalLayerRun,
  model: NonNullable<HarnessDefinition["model"]>,
  below: () => Promise<ModelChoice | undefined>,
  resolveModel: ResolveHarnessModel,
): Promise<ModelChoice | undefined> {
  const { purpose = "turn", turnLiveModel, turnModel } = run.where.model ?? {};
  const loadBelow = once(below);
  if (run.container.get(SessionIdKey) === undefined) return await loadBelow();
  try {
    let under: ModelChoice | undefined;
    let called = false;
    const fallback =
      purpose === "compaction" && turnModel
        ? definedFields({ model: turnLiveModel, reference: turnModel })
        : undefined;
    const belowResult = once(
      async () => (
        (called = true),
        modelResultOf((under = await runOutsideReadOnlyState(() => loadBelow())) ?? fallback)
      ),
    );
    const chosen = await runInReadOnlyState(
      () => model(definedFields({ ...observerCtxFor(run), purpose, turnModel }), belowResult),
      "model",
    );
    let choice: ModelChoice | undefined;
    const effective = under ?? fallback;
    if (chosen !== undefined && !(called && chosen === (await belowResult()))) {
      choice =
        called &&
        effective &&
        isSelection(chosen) &&
        chosen.model === (effective.model ?? effective.reference.id)
          ? mergeModelOptions(effective, chosen)
          : (await resolveModel(chosen)).choice;
      if (purpose === "compaction" && choice)
        choice = { ...choice, reference: { ...choice.reference, sourceField: "compaction.model" } };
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
    return await loadBelow();
  }
}

export async function chooseModel(
  stack: HarnessStack,
  ctx: ContextAccessor,
  input: Pick<InternalLayerRun, "container" | "mode" | "where">,
): Promise<ModelChoice | undefined> {
  const fns = stack.layers.flatMap((l) => {
    if (l.resolveModel) return [l.resolveModel];
    const m = l.definition?.model;
    return typeof m === "function"
      ? [
          (run: InternalLayerRun, below: () => Promise<ModelChoice | undefined>) =>
            layerModel(
              `${l.label}#model`,
              run,
              m,
              below,
              l.resolveHarnessModel ?? resolveCoreModel,
            ),
        ]
      : [];
  });
  const choice = await runOnion<(typeof fns)[number], undefined, ModelChoice | undefined>(
    fns,
    undefined,
    (fn, _, below) =>
      fn({ ...input, model: undefined, system: [], tools: EMPTY_TOOLS }, () => below()),
    () => undefined,
  );
  if (choice && (input.where.model?.purpose ?? "turn") === "turn")
    ctx.set(ChosenModelKey, { reference: choice.reference });
  return choice;
}
