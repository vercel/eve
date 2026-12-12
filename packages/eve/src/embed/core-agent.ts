import type { LanguageModel } from "ai";

import { z } from "#compiled/zod/index.js";
import { DynamicSubagentAgentConfigKey } from "#context/keys.js";
import { coreToolDefinition } from "#definitions/harness/context.js";
import { defaultEveHarness } from "#execution/core/default-harness.js";
import { defineBuiltinDurableTool } from "#hosts/fenced/durable-tools.js";
import {
  section,
  SECTION_ORDER,
  stackOf,
  type HarnessLayer,
  type HarnessStack,
} from "#definitions/harness/stack.js";
import { createSessionAgent } from "#definitions/session-agent.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessToolMap, KernelConfig } from "#harness/types.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import type { RuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import { SessionAgentKey } from "#runtime/sessions/session-agent-key.js";
import type { SessionAgent, SessionAgentSettings } from "#runtime/sessions/session-agent.js";
import type {
  AgentReasoningDefinition,
  EveLanguageModel,
  SessionUsageLimit,
} from "#shared/agent-definition.js";
import { isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";
import { isHarness, type Harness } from "#shared/harness-definition.js";
import type { defineTool as DefineToolFn, ToolDefinition } from "#tools/definition.js";

const TOOL_BRAND = Symbol.for("eve:tool-brand");
const DEFINITION_KEY = Symbol.for("eve.definition-source-key");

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
  readonly sandbox?: SessionAgent["sandbox"];
  readonly connections?: SessionAgent["connections"];
  readonly resolveModel?: KernelConfig["resolveModel"];
  readonly reasoning?: AgentReasoningDefinition;
  readonly compaction?: {
    readonly threshold?: number;
  };
  readonly limits?: {
    readonly sessionTimeoutMs?: number | false;
    readonly sessionUsage?: SessionUsageLimit | false;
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

const DEFAULT_ASK_QUESTION = defineBuiltinDurableTool<{
  readonly question: string;
  readonly options?: readonly { readonly label: string; readonly description?: string }[];
}>({
  description: ASK_QUESTION_DESCRIPTION,
  inputSchema: z.object({
    options: z
      .array(z.object({ description: z.string().optional(), label: z.string().min(1) }))
      .min(2)
      .max(3)
      .optional(),
    question: z.string().min(1),
  }),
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
  inputSchema: z.object({ seconds: z.number().positive() }),
  onSteer: "cancel",
  run: async ({ seconds }, ctx) => {
    await ctx.sleep(Math.round(seconds * 1000));
    return { waitedSeconds: seconds };
  },
  toModelOutput: toInterruptibleModelOutput,
});

const EMPTY_ADAPTERS: RuntimeAdapterRegistry = {
  adaptersByKind: new Map(),
};

const EMPTY_ROSTER = {
  all: () => [],
  get: () => undefined,
  resolve: () => undefined,
};

function coreSettings(input: CoreAgentInput): SessionAgentSettings {
  const limit = input.limits?.sessionUsage;
  return {
    ...(input.compaction?.threshold !== undefined && {
      compaction: { thresholdPercent: input.compaction.threshold },
    }),
    limits: {
      sessionTimeoutMs: input.limits?.sessionTimeoutMs,
      sessionUsage: limit === false ? () => false : limit,
    },
    ...(input.reasoning !== undefined && { reasoning: input.reasoning }),
  };
}

export function createCoreAgent(input: CoreAgentInput): {
  readonly agent: SessionAgent;
  readonly modelReference: RuntimeModelReference;
  readonly resolveModel: KernelConfig["resolveModel"];
  readonly tools: HarnessToolMap;
} {
  const id = input.id ?? input.name ?? "agent";
  if (input.harness !== undefined && !isHarness(input.harness)) {
    throw new Error(`Core agent "${id}" "harness" must be a harness returned by defineHarness().`);
  }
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
  if (input.defaultTools !== false) {
    for (const [name, def] of [
      ["ask_question", DEFAULT_ASK_QUESTION],
      ["sleep", DEFAULT_SLEEP],
    ] as const) {
      if (!toolMap.has(name)) toolMap.set(name, coreToolDefinition(name, def));
    }
  }
  const targets = Object.keys(input.subagents ?? {});
  if (targets.length > 0) {
    const catalog = targets
      .map((name) => `- ${name}: ${input.subagents![name]!.description}`)
      .join("\n");
    const taskInput = z.object({ taskId: z.string() });
    for (const [name, description, inputSchema] of [
      [
        CORE_SUBAGENT_TOOL_NAME,
        `Delegate to a subagent. Set background to start it as a task and keep working.\n${catalog}`,
        z.object({
          background: z.boolean().optional(),
          prompt: z.string(),
          target: z.enum(targets as [string, ...string[]]),
        }),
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

  const userHarness = stackOf([
    ...(input.harness === undefined ? [] : [{ harness: input.harness, label: id }]),
    { harness: defaultEveHarness, implicit: true, label: "eve" },
  ]);

  const baseLayers: HarnessLayer[] = [
    {
      id: "eve.tools",
      label: "agent tools",
      resolveTools: async (run, below) => {
        const lower = await below();
        const entries = new Map(lower.entries);
        for (const [name, definition] of run.where.step?.agentTools.entries() ?? []) {
          if (!entries.has(name)) entries.set(name, { definition, source: "eve.tools" });
        }
        return { ...lower, entries };
      },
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
          const reference =
            run.container.get(DynamicSubagentAgentConfigKey)?.compaction?.model ??
            run.container.get(SessionAgentKey)?.settings.compaction?.model;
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

  const agent = createSessionAgent({
    adapters: EMPTY_ADAPTERS,
    connections: input.connections ?? (() => undefined),
    delegates: () => ({}),
    harness: async () => stack,
    id: () => id,
    name: () => input.name,
    ...(input.nodeId !== undefined && { nodeId: () => input.nodeId }),
    reference: () => ({ id: `core:${id}`, kind: "runtime" }),
    revision: async () => "core",
    roster: () => EMPTY_ROSTER as never,
    sandbox: input.sandbox ?? (async () => undefined),
    settings: () => coreSettings(input),
  });

  return {
    agent,
    modelReference,
    resolveModel: input.resolveModel ?? (async (reference) => reference.id),
    tools: toolMap,
  };
}
