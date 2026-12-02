import type { ModelMessage } from "ai";

import type { ContextContainer } from "#context/container.js";
import {
  type AnchoredEntry,
  type Definition,
  type DefinitionContext,
  type Draft,
  EMPTY_TOOLS,
  once,
  type Section,
  section,
  SECTION_ORDER,
  type ToolTable,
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
              if (typeof tools !== "function") {
                const below = await draft.tools();
                return fromPublicTools(
                  below,
                  { ...toPublicTools(below), ...tools },
                  layer.label,
                  dctx.container as ContextContainer,
                );
              }
              let belowTable: ToolTable | undefined;
              const loadBelow = once(async () => (belowTable = await draft.tools()));
              const lazyDraft: Draft = { ...draft, tools: loadBelow };
              const chosen = await tools(
                contextFor(dctx, lazyDraft),
                once(async () => toPublicTools(await loadBelow())),
              );
              return fromPublicTools(
                belowTable ?? EMPTY_TOOLS,
                chosen,
                layer.label,
                dctx.container as ContextContainer,
              );
            },
          }),
          ...(instructions !== undefined && {
            system: async () => {
              if (typeof instructions === "string") {
                return [
                  ...(await draft.system()),
                  section(layer.label, instructions, {
                    order: SECTION_ORDER.dynamicInstructions + 1,
                  }),
                ];
              }
              let belowSections: readonly Section[] | undefined;
              const loadBelow = once(async () => (belowSections = await draft.system()));
              const lazyDraft: Draft = { ...draft, system: loadBelow };
              const parts = await instructions(
                contextFor(dctx, lazyDraft),
                once(async () => partsOf(await loadBelow())),
              );
              return sectionsOf(belowSections ?? [], parts, layer.label);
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
      arrangeModel: (below) => {
        const { harness: _harness, ...modelCtx } = contextFor(dctx);
        return layerModel(dctx, modelCtx, model, below);
      },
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
  const loadBelow = once(draft.context);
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
    const messages = await evaluation.memo(["harness.context", turnId], async () =>
      (
        await context(
          ctx,
          once(async () =>
            (await loadBelow())
              .filter((entry) => entry.turnId === turnId)
              .map((entry) => entry.message),
          ),
        )
      ).map(asJson),
    );
    return { value: parseJsonValue({ cleared, turns: [...retained, { messages, turnId }] }) };
  });
  const turns = ((kept?.value as KeptContext | null | undefined)?.turns ?? []).filter((turn) =>
    keepTurn(turn.turnId),
  );
  const answered = new Set(turns.map((turn) => turn.turnId));
  const allVisibleAnswered =
    visibleTurns !== undefined && [...visibleTurns].every((id) => answered.has(id));
  const lower = allVisibleAnswered
    ? []
    : (await loadBelow()).filter((entry) => !answered.has(entry.turnId));
  return [
    ...lower,
    ...turns.flatMap(({ messages, turnId }) =>
      messages.map((message) => ({ message: asContextMessage(message), turnId })),
    ),
  ];
}

function asJson(message: ModelMessage): JsonValue {
  return parseJsonValue(serializeValue(message));
}

function serializeValue(value: unknown): unknown {
  if (value instanceof Uint8Array) return bytesToBase64(value);
  if (value instanceof ArrayBuffer) return bytesToBase64(new Uint8Array(value));
  if (value instanceof URL) return value.href;
  if (Array.isArray(value)) return value.map(serializeValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) out[key] = serializeValue(item);
    }
    return out;
  }
  return value;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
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
  ctx: Omit<HarnessContext, "harness">,
  model: NonNullable<HarnessLayer["definition"]["model"]>,
  below: () => Promise<ModelChoice | undefined>,
): Promise<ModelChoice | undefined> {
  const loadBelow = once(below);
  const kept = await dctx.keep(
    async () => {
      let under: ModelChoice | undefined;
      let called = false;
      const belowResult = once(async () => {
        called = true;
        under = await loadBelow();
        return modelResultOf(under);
      });
      const chosen = await model(ctx, belowResult);
      if (chosen === undefined || (called && chosen === (await belowResult()))) return null;
      if (
        called &&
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
  if (value === null || value === undefined) return await loadBelow();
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
