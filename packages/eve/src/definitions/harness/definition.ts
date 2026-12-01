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
import { toolsDefinition } from "#definitions/tools.js";
import {
  createFrameworkUserMessage,
  type HarnessModelMessage,
  isUserModelMessage,
} from "#harness/messages.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { compiledBundleOf } from "#runtime/sessions/runtime-context-keys.js";
import type { PublicAgentDynamicModelResult } from "#shared/agent-definition.js";
import type { HarnessContext } from "#shared/harness-definition.js";
import { parseJsonValue, type JsonValue } from "#shared/json.js";
import { fromPublicTools, harnessContext, partsOf, sectionsOf, toPublicTools } from "./context.js";
import type { HarnessLayer, HarnessStack } from "./stack.js";

export function harnessDefinitions(stack: HarnessStack): readonly Definition[] {
  return [...stack.layers]
    .reverse()
    .flatMap((layer, index) => [...valueTools(layer, index), layerDefinition(layer, index)]);
}

function layerDefinition(layer: HarnessLayer, index: number): Definition {
  const stages = layer.definition;
  const added =
    typeof stages.instructions === "string"
      ? [
          section(layer.label, stages.instructions, {
            order: SECTION_ORDER.dynamicInstructions + 1,
          }),
        ]
      : undefined;
  return {
    contribute: (dctx) => {
      const ctx = (draft?: Draft): HarnessContext =>
        harnessContext(dctx.container, {
          history: dctx.history ?? [],
          ...(dctx.step?.view !== undefined && { view: dctx.step.view().projection.view }),
          system: draft?.system ?? (async () => []),
          tools: draft?.tools ?? (async () => EMPTY_TOOLS),
        });
      const tools = stages.tools;
      const instructions = stages.instructions;
      const context = stages.context;
      const model = stages.model;
      return {
        ...(added !== undefined && { system: added }),
        ...(stages.on !== undefined && { effects: () => onEffects(layer, dctx, ctx()) }),
        ...(typeof model === "function" && {
          arrangeModel: (below) => layerModel(dctx, ctx(), model, below),
        }),
        arrange: (draft) => ({
          ...(typeof tools === "function" && {
            tools: async () => {
              const below = await draft.tools();
              const chosen = await tools(ctx(draft), async () => toPublicTools(below));
              return fromPublicTools(
                below,
                chosen,
                layer.label,
                dctx.container as ContextContainer,
                layer.namespace,
              );
            },
          }),
          ...(typeof instructions === "function" && {
            system: async () => {
              const below = await draft.system();
              const parts = await instructions(ctx(draft), async () => partsOf(below));
              return sectionsOf(below, parts, layer.label);
            },
          }),
          ...(typeof context === "function" && {
            context: async () => await layerContext(dctx, ctx(draft), context, draft),
          }),
        }),
      };
    },
    id: `harness:${layer.namespace ?? ""}:${layer.label}:${index}`,
    label: layer.label,
    layer,
  };
}

interface KeptContext {
  readonly cleared: number | null;
  readonly turns: readonly { readonly turnId: string; readonly messages: readonly JsonValue[] }[];
}

async function layerContext(
  dctx: DefinitionContext,
  ctx: HarnessContext,
  context: NonNullable<HarnessLayer["definition"]["context"]>,
  draft: Draft,
): Promise<readonly AnchoredEntry[]> {
  const below = await draft.context();
  const kept = await dctx.keep(async (evaluation, previous) => {
    const turnId = evaluation.turn?.status === "settled" ? undefined : evaluation.turn?.id;
    const cleared = readDefinitionsState(evaluation.ctx).latest["context.settled:clear"] ?? null;
    const earlier = previous as KeptContext | null | undefined;
    const turns = earlier?.cleared === cleared ? earlier.turns : [];
    if (turnId === undefined || turns.some((turn) => turn.turnId === turnId)) {
      return { value: parseJsonValue({ cleared, turns }) };
    }
    const placed = below.filter((entry) => entry.turnId === turnId).map((entry) => entry.message);
    const messages = await evaluation.memo(["harness.context", turnId], async () =>
      (await context(ctx, async () => placed)).map(asJson),
    );
    return { value: parseJsonValue({ cleared, turns: [...turns, { messages, turnId }] }) };
  });
  const turns = (kept?.value as KeptContext | null | undefined)?.turns ?? [];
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
    model: model as PublicAgentDynamicModelResult & string,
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

function onEffects(layer: HarnessLayer, dctx: DefinitionContext, ctx: HarnessContext) {
  const handlers = (layer.definition.on ?? {}) as Readonly<Record<string, unknown>>;
  return (dctx.commit?.written ?? []).flatMap(({ event, position }) => {
    const handler = handlers[event.type];
    if (typeof handler !== "function") return [];
    return [
      {
        id: `${layer.label}:on:${event.type}:${position}`,
        run: async () => {
          await (handler as (event: unknown, ctx: HarnessContext) => unknown)(event, ctx);
        },
      },
    ];
  });
}

function valueTools(layer: HarnessLayer, index: number): readonly Definition[] {
  const tools = layer.definition.tools;
  if (tools === undefined || typeof tools === "function") return [];
  return [
    toolsDefinition(
      {
        logicalPath: layer.label,
        slug: `harness-${index}`,
        ...(layer.namespace !== undefined && { extensionNamespace: layer.namespace }),
      },
      () => tools,
    ),
  ];
}
