import type { LanguageModel } from "ai";

import { z } from "#compiled/zod/index.js";
import { DynamicSubagentAgentConfigKey } from "#context/keys.js";
import { coreToolDefinition } from "#definitions/harness/context.js";
import { defaultEveHarness } from "#execution/core/default-harness.js";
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
import type { AgentReasoningDefinition, SessionUsageLimit } from "#shared/agent-definition.js";
import type { Harness } from "#shared/harness-definition.js";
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

export interface CoreSubagentDefinition extends CoreAgentInput {
  readonly description: string;
}

export interface CoreAgentInput {
  readonly id?: string;
  readonly name?: string;
  readonly model: string | LanguageModel;
  readonly modelContextWindowTokens?: number;
  readonly instructions?: string | readonly string[];
  readonly tools?: Readonly<Record<string, ToolDefinition<any, any>>>;
  readonly subagents?: Readonly<Record<string, CoreSubagentDefinition>>;
  readonly harness?: Harness;
  readonly reasoning?: AgentReasoningDefinition;
  readonly compaction?: {
    readonly threshold?: number;
  };
  readonly limits?: {
    readonly sessionTimeoutMs?: number | false;
    readonly sessionUsage?: SessionUsageLimit | false;
  };
}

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
    { harness: defaultEveHarness, label: "eve" },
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
        return typeof input.model === "string"
          ? { reference: modelReference }
          : { model: input.model, reference: modelReference };
      },
    },
  ];

  const stack: HarnessStack = {
    activeStages: userHarness.activeStages,
    layers: [...userHarness.layers, ...baseLayers],
    naked: userHarness.naked,
  };

  const agent = createSessionAgent({
    adapters: EMPTY_ADAPTERS,
    connections: () => undefined,
    delegates: () => ({}),
    harness: async () => stack,
    id: () => id,
    name: () => input.name,
    reference: () => ({ id: `core:${id}`, kind: "runtime" }),
    revision: async () => "core",
    roster: () => EMPTY_ROSTER as never,
    sandbox: async () => undefined,
    settings: () => coreSettings(input),
  });

  return {
    agent,
    modelReference,
    resolveModel: async (reference) => reference.id,
    tools: toolMap,
  };
}
