import type { ModelMessage } from "ai";

import type { ContextContainer } from "#context/container.js";
import {
  type AnchoredEntry,
  type Definition,
  type DefinitionContext,
  type Draft,
  EMPTY_TOOLS,
  section,
  SECTION_ORDER,
} from "#definitions/definition.js";
import { type ModelChoice, keptModel } from "#definitions/model.js";
import { readDefinitionsState } from "#definitions/state.js";
import {
  createFrameworkUserMessage,
  type HarnessModelMessage,
  isUserModelMessage,
  turnAnchorOf,
} from "#harness/messages.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { compiledBundleOf } from "#runtime/sessions/runtime-context-keys.js";
import type {
  PublicAgentDynamicModelResult,
  PublicAgentModelSelectionDefinition,
  PublicAgentTurnModelDefinition,
} from "#shared/agent-definition.js";
import type { HarnessContext } from "#shared/harness-definition.js";
import { parseJsonValue, type JsonValue } from "#shared/json.js";
import { fromPublicTools, harnessContext, partsOf, sectionsOf, toPublicTools } from "./context.js";
import type { HarnessLayer, HarnessStack } from "./stack.js";

export function harnessDefinitions(stack: HarnessStack): readonly Definition[] {
  return [...stack.layers]
    .reverse()
    .flatMap((layer, index) => [
      layerDefinition(layer, index),
      ...(typeof layer.definition.model === "function" ? [modelLayerDefinition(layer, index)] : []),
    ]);
}

function contextFor(dctx: DefinitionContext, draft?: Draft): HarnessContext {
  return harnessContext(dctx.container, {
    history: dctx.history ?? dctx.call?.record ?? [],
    ...(dctx.step?.view !== undefined && { view: dctx.step.view().projection.view }),
    system: draft?.system ?? (async () => []),
    tools: draft?.tools ?? (async () => EMPTY_TOOLS),
  });
}

function layerDefinition(layer: HarnessLayer, index: number): Definition {
  const stages = layer.definition;
  return {
    contribute: (dctx) => {
      const tools = stages.tools;
      const instructions = stages.instructions;
      const context = stages.context;
      return {
        ...(stages.on !== undefined && { effects: () => onEffects(layer, dctx) }),
        arrange: (draft) => ({
          ...(tools !== undefined && {
            tools: async () => {
              const below = await draft.tools();
              const chosen =
                typeof tools === "function"
                  ? await tools(contextFor(dctx, draft), async () => toPublicTools(below))
                  : { ...toPublicTools(below), ...tools };
              return fromPublicTools(
                below,
                chosen,
                layer.label,
                dctx.container as ContextContainer,
              );
            },
          }),
          ...(instructions !== undefined && {
            system: async () => {
              const below = await draft.system();
              if (typeof instructions === "string") {
                return [
                  ...below,
                  section(layer.label, instructions, {
                    order: SECTION_ORDER.dynamicInstructions + 1,
                  }),
                ];
              }
              const parts = await instructions(contextFor(dctx, draft), async () => partsOf(below));
              return sectionsOf(below, parts, layer.label);
            },
          }),
          ...(typeof context === "function" && {
            context: async () => await layerContext(dctx, contextFor(dctx, draft), context, draft),
          }),
        }),
      };
    },
    id: `harness:${layer.label}:${index}`,
    label: layer.label,
    layer,
  };
}

function modelLayerDefinition(layer: HarnessLayer, index: number): Definition {
  const model = layer.definition.model!;
  return {
    contribute: (dctx) => ({
      arrangeModel: (below) => layerModel(dctx, contextFor(dctx), model, below),
    }),
    id: `harness:${layer.label}:${index}:model`,
    label: `${layer.label}#model`,
  };
}

interface KeptContext {
  readonly cleared: number | null;
  readonly turns: readonly { readonly turnId: string; readonly messages: readonly JsonValue[] }[];
}

function activeTurnIdsOf(
  messages: readonly ModelMessage[] | undefined,
): ReadonlySet<string> | undefined {
  if (messages === undefined) return undefined;
  const ids = new Set<string>();
  for (const message of messages) {
    const turnId = turnAnchorOf(message as HarnessModelMessage);
    if (turnId !== undefined) ids.add(turnId);
  }
  return ids;
}

async function layerContext(
  dctx: DefinitionContext,
  ctx: HarnessContext,
  context: NonNullable<HarnessLayer["definition"]["context"]>,
  draft: Draft,
): Promise<readonly AnchoredEntry[]> {
  const below = await draft.context();
  const visibleTurns = activeTurnIdsOf(dctx.call?.record ?? dctx.history);
  const currentTurnId = ctx.turn?.status === "settled" ? undefined : ctx.turn?.id;
  const keepTurn = (turnId: string): boolean =>
    turnId === currentTurnId || visibleTurns === undefined || visibleTurns.has(turnId);
  const kept = await dctx.keep(async (evaluation, previous) => {
    const turnId = evaluation.turn?.status === "settled" ? undefined : evaluation.turn?.id;
    const cleared = readDefinitionsState(evaluation.ctx).latest["context.settled:clear"] ?? null;
    const earlier = previous as KeptContext | null | undefined;
    const retained = (earlier?.cleared === cleared ? earlier.turns : []).filter(
      (turn) =>
        turn.turnId === turnId || visibleTurns === undefined || visibleTurns.has(turn.turnId),
    );
    if (turnId === undefined || retained.some((turn) => turn.turnId === turnId)) {
      return { value: parseJsonValue({ cleared, turns: retained }) };
    }
    const placed = below.filter((entry) => entry.turnId === turnId).map((entry) => entry.message);
    const messages = await evaluation.memo(["harness.context", turnId], async () =>
      (await context(ctx, async () => placed)).map(asJson),
    );
    return { value: parseJsonValue({ cleared, turns: [...retained, { messages, turnId }] }) };
  });
  const turns = ((kept?.value as KeptContext | null | undefined)?.turns ?? []).filter((turn) =>
    keepTurn(turn.turnId),
  );
  const answered = new Set(turns.map((turn) => turn.turnId));
  return [
    ...below.filter((entry) => !answered.has(entry.turnId)),
    ...turns.flatMap(({ messages, turnId }) =>
      messages.map((message) => ({ message: asContextMessage(message), turnId })),
    ),
  ];
}

function asJson(message: ModelMessage): JsonValue {
  return parseJsonValue(JSON.parse(JSON.stringify(message)));
}

function asContextMessage(value: JsonValue): HarnessModelMessage {
  const message = value as ModelMessage;
  if (message.role !== "user" || isUserModelMessage(message)) return message as HarnessModelMessage;
  return createFrameworkUserMessage("context.instruction", message.content);
}

function modelResultOf(choice: ModelChoice | undefined): PublicAgentDynamicModelResult | undefined {
  if (choice === undefined) return undefined;
  const model = choice.model ?? choice.reference.id;
  const hasOptions =
    choice.reference.reasoning !== undefined ||
    choice.reference.contextWindowTokens !== undefined ||
    choice.reference.providerOptions !== undefined ||
    choice.reference.promptCache !== undefined;
  if (!hasOptions) return model as PublicAgentDynamicModelResult;
  return {
    model: model as PublicAgentTurnModelDefinition,
    ...(choice.reference.reasoning !== undefined && { reasoning: choice.reference.reasoning }),
    ...(choice.reference.contextWindowTokens !== undefined && {
      modelContextWindowTokens: choice.reference.contextWindowTokens,
    }),
    ...((choice.reference.providerOptions !== undefined ||
      choice.reference.promptCache !== undefined) && {
      modelOptions: {
        ...(choice.reference.providerOptions !== undefined && {
          providerOptions: choice.reference.providerOptions,
        }),
        ...(choice.reference.promptCache !== undefined && {
          promptCache: choice.reference.promptCache,
        }),
      },
    }),
  };
}

function isSelectionObject(
  value: PublicAgentDynamicModelResult,
): value is PublicAgentModelSelectionDefinition<PublicAgentTurnModelDefinition> {
  return typeof value === "object" && value !== null && "model" in value;
}

function withOverriddenOptions(
  under: ModelChoice,
  chosen: PublicAgentModelSelectionDefinition<PublicAgentTurnModelDefinition>,
): ModelChoice {
  const reference = {
    ...under.reference,
    ...(chosen.reasoning !== undefined && { reasoning: chosen.reasoning }),
    ...(chosen.modelContextWindowTokens !== undefined && {
      contextWindowTokens: chosen.modelContextWindowTokens,
    }),
    ...(chosen.modelOptions?.providerOptions !== undefined && {
      providerOptions: chosen.modelOptions.providerOptions,
    }),
    ...(chosen.modelOptions?.promptCache !== undefined && {
      promptCache: chosen.modelOptions.promptCache,
    }),
  };
  return under.model === undefined ? { reference } : { model: under.model, reference };
}

async function layerModel(
  dctx: DefinitionContext,
  ctx: HarnessContext,
  model: NonNullable<HarnessLayer["definition"]["model"]>,
  below: () => Promise<ModelChoice | undefined>,
): Promise<ModelChoice | undefined> {
  const kept = await dctx.keep(
    async () => {
      const under = await below();
      const underResult = modelResultOf(under);
      const chosen = await model(ctx, async () => underResult);
      if (chosen === undefined || chosen === underResult) return null;
      if (
        under !== undefined &&
        isSelectionObject(chosen) &&
        chosen.model === (under.model ?? under.reference.id)
      ) {
        const merged = withOverriddenOptions(under, chosen);
        return { live: merged, value: parseJsonValue({ reference: merged.reference }) };
      }
      return await keptModel(chosen, modelMetadataOf(dctx));
    },
    { choosesModel: true },
  );
  const value = kept?.value as { readonly reference: ModelChoice["reference"] } | null | undefined;
  if (value === null || value === undefined) return await below();
  return (kept?.live as ModelChoice | undefined) ?? { reference: value.reference };
}

function modelMetadataOf(dctx: DefinitionContext): () => Promise<ModelMetadata> {
  return (
    compiledBundleOf(dctx.container)?.modelMetadata ??
    (async () => ({
      fetchedAt: null,
      kind: "eve-model-metadata",
      models: [],
      providerAliases: {},
      version: 1 as const,
    }))
  );
}

function onEffects(layer: HarnessLayer, dctx: DefinitionContext) {
  const handlers = (layer.definition.on ?? {}) as Readonly<Record<string, unknown>>;
  return (dctx.commit?.written ?? []).flatMap(({ event, position }) => {
    const handler = handlers[event.type];
    if (typeof handler !== "function") return [];
    return [
      {
        id: `${layer.label}:on:${event.type}:${position}`,
        run: async () => {
          const { harness: _harness, ...eventCtx } = contextFor(dctx);
          await (handler as (event: unknown, ctx: Omit<HarnessContext, "harness">) => unknown)(
            event,
            eventCtx,
          );
        },
      },
    ];
  });
}
