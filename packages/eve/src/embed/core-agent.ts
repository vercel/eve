import type { LanguageModel } from "ai";

import type { StepLifecyclePort } from "#context/core-host.js";
import { DynamicSubagentAgentConfigKey, type AgentIdentity } from "#context/keys.js";
import { coreToolDefinition } from "#definitions/harness/context.js";
import { defaultEveHarness } from "#execution/core/default-harness.js";
import { defineBuiltinDurableTool } from "#hosts/fenced/durable-tools.js";
import {
  section,
  SECTION_ORDER,
  stackOf,
  type HarnessLayer,
  type HarnessStack,
  type ToolEntry,
} from "#definitions/harness/stack.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessToolMap, KernelConfig } from "#harness/types.js";
import type { RuntimeModelReference } from "#shared/agent-definition.js";
import type {
  AgentReasoningDefinition,
  EveLanguageModel,
  SessionUsageLimitSetting,
} from "#shared/agent-definition.js";
import { isObject } from "#shared/guards.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { Harness } from "#shared/harness-definition.js";
import type { defineTool as DefineToolFn, ToolDefinition } from "#tools/definition.js";
import { createJsonSchemaValidator } from "#tools/json-schema-validator.js";
import type { ToolSchema } from "#tools/schema.js";

const DEFINITION_KEY = Symbol.for("eve.definition-source-key");
const stepLifecycles = new WeakMap<CoreAgentInput, StepLifecyclePort>();

export function bindCoreAgentStepLifecycle<T extends CoreAgentInput>(
  agent: T,
  stepLifecycle: StepLifecyclePort | undefined,
): T {
  if (stepLifecycle !== undefined) stepLifecycles.set(agent, stepLifecycle);
  return agent;
}

export function coreAgentStepLifecycleOf(agent: CoreAgentInput): StepLifecyclePort | undefined {
  return stepLifecycles.get(agent);
}

export const CORE_SUBAGENT_TOOL_NAME = "agent";
export const CORE_TASK_WAIT_TOOL_NAME = "task_wait";
export const CORE_TASK_CANCEL_TOOL_NAME = "task_cancel";

export const defineTool = ((definition: ToolDefinition<unknown, unknown>) => {
  Object.assign(definition, { [TOOL_BRAND]: true });
  return definition;
}) as typeof DefineToolFn;

export type CoreModelResolver = (
  modelId: string,
) => EveLanguageModel | string | Promise<EveLanguageModel | string>;

export function composeModelResolver(
  base: KernelConfig["resolveModel"],
  resolver: CoreModelResolver | undefined,
): KernelConfig["resolveModel"] {
  if (resolver === undefined) return base;
  return async (reference) => {
    if (reference.liveModelId !== undefined || reference.credentialed === true) {
      return await base(reference);
    }
    const resolved = await resolver(reference.id);
    if (typeof resolved === "string") {
      return await base({ ...reference, id: resolved });
    }
    return resolved as Awaited<ReturnType<KernelConfig["resolveModel"]>>;
  };
}

export interface CoreSubagentDefinition extends CoreAgentInput {
  readonly description: string;
}

export interface CoreAgentInput {
  readonly id?: string;
  readonly name?: string;
  readonly nodeId?: string;
  readonly model?: string | LanguageModel;
  readonly modelContextWindowTokens?: number;
  readonly defaultTools?: boolean;
  readonly instructions?: string | readonly string[];
  readonly tools?: Readonly<Record<string, ToolDefinition<any, any>>>;
  readonly subagents?: Readonly<Record<string, CoreSubagentDefinition>>;
  readonly harness?: Harness;
  readonly catalogLayer?: HarnessLayer;
  readonly preLayers?: readonly HarnessLayer[];
  readonly postLayers?: readonly HarnessLayer[];
  readonly resolveModel?: KernelConfig["resolveModel"];
  readonly eagerToolExecution?: boolean;
  readonly reasoning?: AgentReasoningDefinition;
  readonly compaction?: {
    readonly model?: RuntimeModelReference;
    readonly threshold?: number;
  };
  readonly limits?: {
    readonly sessionTimeoutMs?: number | false;
    readonly sessionUsage?: SessionUsageLimitSetting | false;
  };
}

const ASK_QUESTION_DESCRIPTION = [
  "Ask the user a question and wait for the answer. Use this only when you cannot make good progress without the user's input: to choose between materially different approaches, fill in a missing requirement, or confirm something risky or irreversible. Do not ask for information you can find with your other tools, and do not ask the user to confirm routine steps.",
  "",
  "Usage:",
  "- Ask one focused question that includes the context needed to answer it.",
  '- For a decision, offer 2-3 mutually exclusive options. Put the option you recommend first and end its label with "(Recommended)".',
  '- Do not add an "Other" option; the user can always type their own answer.',
  "- The result's `answer` is the chosen option's label or the user's own words.",
  "- If the question stopped early because a new message arrived, respond to that message instead.",
  '- If the status is "unavailable", no one can answer in this session; continue with your best judgment and state the assumption you made.',
].join("\n");

const INTERRUPTED_MODEL_TEXT =
  "Interrupted: the user sent a new message. Respond to that message instead.";

function toInterruptibleModelOutput(output: JsonValue) {
  return isObject(output) && output.interrupted === true
    ? { type: "text" as const, value: INTERRUPTED_MODEL_TEXT }
    : { type: "json" as const, value: output };
}

function objectSchema(properties: JsonObject, required: readonly string[]): JsonObject {
  return { properties, required: [...required], type: "object" };
}

function projectKnown(schema: unknown, value: unknown): unknown {
  if (Array.isArray(value) && isObject(schema) && isObject(schema.items)) {
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return value;
    return value.map((item) => projectKnown(schema.items, item));
  }
  if (!isObject(value) || !isObject(schema) || !isObject(schema.properties)) return value;
  const projected: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (Object.hasOwn(value, key) && value[key] !== undefined) {
      projected[key] = projectKnown(prop, value[key]);
    }
  }
  return projected;
}

function restoreUndefined(schema: unknown, source: unknown, target: unknown): unknown {
  if (
    Array.isArray(source) &&
    Array.isArray(target) &&
    isObject(schema) &&
    isObject(schema.items)
  ) {
    return target.map((item, index) => restoreUndefined(schema.items, source[index], item));
  }
  if (!isObject(source) || !isObject(target) || !isObject(schema) || !isObject(schema.properties)) {
    return target;
  }
  const restored: Record<string, unknown> = { ...target };
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (Object.hasOwn(restored, key)) {
      restored[key] = restoreUndefined(prop, source[key], restored[key]);
    } else if (Object.hasOwn(source, key) && source[key] === undefined) {
      restored[key] = undefined;
    }
  }
  return restored;
}

function builtinJsonSchema(
  schema: JsonObject,
  check?: (value: unknown) => string | undefined,
): ToolSchema {
  const emit = (): Record<string, unknown> => ({ ...structuredClone(schema) });
  const validate = createJsonSchemaValidator(schema, check, { failClosed: true });
  return {
    "~standard": {
      jsonSchema: { input: emit, output: emit },
      validate: (value) => {
        const result = validate(projectKnown(schema, value));
        return result.issues === undefined
          ? { value: restoreUndefined(schema, value, result.value) }
          : result;
      },
      vendor: "eve",
      version: 1,
    },
  };
}

const DEFAULT_ASK_QUESTION = defineBuiltinDurableTool<{
  readonly question: string;
  readonly options?: readonly { readonly label: string; readonly description?: string }[];
}>({
  description: ASK_QUESTION_DESCRIPTION,
  inputSchema: builtinJsonSchema(
    objectSchema(
      {
        options: {
          items: objectSchema(
            { description: { type: "string" }, label: { minLength: 1, type: "string" } },
            ["label"],
          ),
          maxItems: 3,
          minItems: 2,
          type: "array",
        },
        question: { minLength: 1, type: "string" },
      },
      ["question"],
    ),
  ),
  onSteer: "cancel",
  run: async ({ options, question }, ctx): Promise<JsonValue> => {
    try {
      const a = await ctx.ask({
        allowFreeform: true,
        ...(options && {
          options: options.map((o, i) => ({
            id: `opt_${i}`,
            label: o.label,
            ...(o.description && { description: o.description }),
          })),
        }),
        prompt: question,
      });
      const chosen = options?.find((_o, i) => `opt_${i}` === a.optionId);
      return { answer: a.text ?? chosen?.label ?? a.optionId ?? "", status: "answered" };
    } catch (e) {
      if (String(e).includes("request input")) return { status: "unavailable" };
      throw e;
    }
  },
  toModelOutput: toInterruptibleModelOutput,
});

const DEFAULT_SLEEP = defineBuiltinDurableTool<{ readonly seconds: number }>({
  description: "Wait for a number of seconds before continuing.",
  inputSchema: builtinJsonSchema(
    objectSchema({ seconds: { exclusiveMinimum: 0, type: "number" } }, ["seconds"]),
    (value) =>
      isObject(value) && typeof value.seconds === "number" && Number.isFinite(value.seconds)
        ? undefined
        : "Expected finite number",
  ),
  onSteer: "cancel",
  run: async ({ seconds }, ctx) => {
    await ctx.sleep(Math.round(seconds * 1000));
    return { waitedSeconds: seconds };
  },
  toModelOutput: toInterruptibleModelOutput,
});

export interface CoreAgent {
  readonly actorName?: string;
  readonly agentIdentity: AgentIdentity;
  readonly cacheScope: string;
  readonly defaultSettings?: KernelConfig["defaultSettings"];
  readonly eagerToolExecution?: boolean;
  readonly harness: HarnessStack;
  readonly modelReference: RuntimeModelReference;
  readonly resolveModel: KernelConfig["resolveModel"];
  readonly sessionUsageLimit?: SessionUsageLimitSetting;
  readonly tools: HarnessToolMap;
}

export function createCoreAgent(input: CoreAgentInput): CoreAgent {
  const id = input.id ?? input.name ?? "agent";
  const modelId =
    typeof input.model === "string"
      ? input.model
      : typeof input.model === "object" && input.model !== null && "modelId" in input.model
        ? String(input.model.modelId)
        : "custom-model";
  const modelReference: RuntimeModelReference = {
    id: modelId,
    ...(input.modelContextWindowTokens !== undefined && {
      contextWindowTokens: input.modelContextWindowTokens,
    }),
    ...(input.reasoning !== undefined && { reasoning: input.reasoning }),
  };

  const toolMap = new Map<string, HarnessToolDefinition>();
  for (const [name, def] of Object.entries(input.tools ?? {})) {
    toolMap.set(name, coreToolDefinition(name, def));
    if (Object.isExtensible(def)) {
      Object.defineProperty(def, DEFINITION_KEY, {
        configurable: true,
        value: `tool:${JSON.stringify([name, def.description])}`,
      });
    }
  }
  const userHarness = stackOf([
    ...(input.harness === undefined ? [] : [{ harness: input.harness, label: id }]),
    { harness: defaultEveHarness, implicit: true, label: "eve" },
  ]);

  const harnessProvidedToolNames = new Set<string>();
  for (const layer of [
    ...userHarness.layers,
    ...(input.preLayers ?? []),
    ...(input.postLayers ?? []),
  ]) {
    if (layer.staticTools === undefined) continue;
    for (const name of layer.staticTools.keys()) harnessProvidedToolNames.add(name);
  }

  if (input.defaultTools !== false) {
    for (const [name, def] of [
      ["ask_question", DEFAULT_ASK_QUESTION],
      ["sleep", DEFAULT_SLEEP],
    ] as const) {
      if (!toolMap.has(name) && !harnessProvidedToolNames.has(name)) {
        toolMap.set(name, coreToolDefinition(name, def));
      }
    }
  }
  const targets = Object.keys(input.subagents ?? {});
  if (targets.length > 0) {
    const catalog = targets
      .map((name) => `- ${name}: ${input.subagents![name]!.description}`)
      .join("\n");
    const taskInput = builtinJsonSchema(objectSchema({ taskId: { type: "string" } }, ["taskId"]));
    for (const [name, description, inputSchema] of [
      [
        CORE_SUBAGENT_TOOL_NAME,
        `Delegate to a subagent. Set background to start it as a task and keep working.\n${catalog}`,
        builtinJsonSchema(
          objectSchema(
            {
              background: { type: "boolean" },
              prompt: { type: "string" },
              target: { enum: [...targets], type: "string" },
            },
            ["prompt", "target"],
          ),
        ),
      ],
      [CORE_TASK_WAIT_TOOL_NAME, "Wait for a background task and return its result.", taskInput],
      [CORE_TASK_CANCEL_TOOL_NAME, "Cancel a background task.", taskInput],
    ] as const) {
      if (toolMap.has(name)) {
        throw new Error(`Core agent "${id}" cannot define both tool "${name}" and subagents.`);
      }
      toolMap.set(name, coreToolDefinition(name, { description, inputSchema }));
    }
  }

  const instructionList =
    input.instructions === undefined
      ? []
      : typeof input.instructions === "string"
        ? [input.instructions]
        : [...input.instructions];

  const staticEntries = new Map<string, ToolEntry>(
    [...toolMap.entries()].map(([name, definition]) => [name, { definition, source: "eve.tools" }]),
  );

  const baseLayers: HarnessLayer[] = [
    {
      id: "eve.tools",
      label: "agent tools",
      resolveTools: async (_run, below) => {
        const lower = await below();
        const entries = new Map(lower.entries);
        for (const [name, entry] of staticEntries.entries()) {
          if (!entries.has(name)) entries.set(name, entry);
        }
        return { ...lower, entries };
      },
      staticTools: staticEntries,
    },
    ...(instructionList.length > 0
      ? [
          {
            id: "core.instructions",
            label: "core#instructions",
            resolveSystem: async (_run, below) => [
              ...(await below()),
              ...instructionList.map((text, index) =>
                section(`core.instructions.${index}`, text, {
                  order: SECTION_ORDER.instructions + index,
                }),
              ),
            ],
          } satisfies HarnessLayer,
        ]
      : []),
    {
      id: "core.model",
      label: "core#model",
      resolveModel: (run, below) => {
        if (run.where.model?.purpose === "compaction") {
          const reference = run.container.get(DynamicSubagentAgentConfigKey)?.compaction?.model;
          return reference !== undefined ? { reference } : below();
        }
        if (input.model === undefined) return below();
        return typeof input.model === "string"
          ? { reference: modelReference }
          : { model: input.model, reference: modelReference };
      },
    } satisfies HarnessLayer,
  ];

  const stack: HarnessStack = {
    activeStages: userHarness.activeStages,
    layers: [
      ...(!userHarness.naked && input.catalogLayer !== undefined ? [input.catalogLayer] : []),
      ...(input.preLayers ?? []),
      ...userHarness.layers,
      ...baseLayers,
      ...(input.postLayers ?? []),
    ],
    naked: userHarness.naked,
  };

  const limit = input.limits?.sessionUsage;
  const defaultSettings: KernelConfig["defaultSettings"] =
    input.reasoning !== undefined ||
    input.compaction?.threshold !== undefined ||
    input.compaction?.model !== undefined
      ? {
          ...(input.compaction?.model !== undefined && { compactionModel: input.compaction.model }),
          ...(input.reasoning !== undefined && { reasoning: input.reasoning }),
          ...(input.compaction?.threshold !== undefined && {
            thresholdPercent: input.compaction.threshold,
          }),
        }
      : undefined;
  return {
    ...(input.name !== undefined && { actorName: input.name }),
    agentIdentity: {
      ...(input.model !== undefined && { defaultModelId: modelId }),
      id,
      ...(input.name !== undefined && { name: input.name }),
      ...(input.nodeId !== undefined && { nodeId: input.nodeId }),
    },
    cacheScope: id,
    ...(defaultSettings !== undefined && { defaultSettings }),
    ...(input.eagerToolExecution === true && { eagerToolExecution: true }),
    harness: stack,
    modelReference,
    resolveModel: input.resolveModel ?? (async (reference) => reference.id),
    sessionUsageLimit: limit === false ? () => false : limit,
    tools: toolMap,
  };
}
