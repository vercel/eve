import type { LanguageModel } from "ai";

import { strictestApproval, withAgentApprovalOnEntries } from "#approval/agent.js";
import type { ApprovalPolicy } from "#approval/definition.js";
import type { SandboxEnvironment, SandboxSelector } from "#context/sandbox-environment.js";
import type { DynamicConnectionResult } from "#definitions/authoring/connections/dynamic.js";
import type { McpClientConnectionDefinition } from "#definitions/authoring/connections/mcp.js";
import type { OpenAPIConnectionDefinition } from "#definitions/authoring/connections/openapi.js";
import type { HookDefinition } from "#definitions/authoring/hook.js";
import type {
  DynamicInstructionsResult,
  InstructionsDefinition,
} from "#definitions/authoring/instructions.js";
import type { DynamicSkillResult, SkillDefinition } from "#definitions/authoring/skill.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import type { DynamicSentinel } from "#dynamic/definition.js";
import type { CoreAgentInput, CoreSubagentDefinition } from "#embed/core-agent.js";
import type { MemoryDefinition } from "#runtime/types.js";
import { isDefinedModel } from "#models/definition.js";
import { isDefinedAgent, type DefinedAgent } from "#definitions/authoring/agent.js";
import { isDynamicModelDefinition, type PublicAgentDefinition } from "#shared/agent-definition.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";
import type { ToolDefinition } from "#tools/definition.js";

const DEFINED_AGENT = Symbol.for("eve.defined-agent");

function combineApproval(
  inherited: ApprovalPolicy | undefined,
  own: ApprovalPolicy | undefined,
): ApprovalPolicy | undefined {
  if (inherited === undefined) return own;
  if (own === undefined) return inherited;
  return strictestApproval([inherited, own]);
}

function agentApprovalLayer(approval: ApprovalPolicy): HarnessLayer {
  return {
    id: "runtime-agent-approval",
    label: "runtime-agent-approval",
    resolveTools: async (_run, below) => {
      const lower = await below();
      const raw = new Map(
        Array.from(lower.entries, ([toolName, entry]) => [toolName, entry.definition] as const),
      );
      const wrapped = withAgentApprovalOnEntries(raw, approval);
      const entries = new Map(
        Array.from(lower.entries, ([toolName, entry]) => [
          toolName,
          { ...entry, definition: wrapped.get(toolName) ?? entry.definition },
        ]),
      );
      return { ...lower, entries };
    },
  };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Inline sandbox configuration accepted by `defineAgent()` from `eve/experimental/runtime`. */
export type InlineSandboxDefinition =
  | SandboxEnvironment<any, any>
  | {
      readonly environment: SandboxEnvironment<any, any>;
      readonly select?: SandboxSelector;
    }
  | SandboxSelector;

/** Inline memory configuration accepted by `defineAgent()` from `eve/experimental/runtime`. */
export type InlineMemoryDefinition =
  | MemoryDefinition
  | readonly MemoryDefinition[]
  | Readonly<Record<string, MemoryDefinition>>;

/** Single inline skill entry accepted by `defineAgent()` from `eve/experimental/runtime`. */
export type InlineSkillEntry =
  | NamedSkillDefinition
  | SkillDefinition
  | DynamicSentinel<DynamicSkillResult>;

/** Inline skills configuration accepted by `defineAgent()` from `eve/experimental/runtime`. */
export type InlineSkillsDefinition =
  | readonly InlineSkillEntry[]
  | Readonly<Record<string, SkillDefinition | DynamicSentinel<DynamicSkillResult>>>;

/** Single inline instructions entry accepted by `defineAgent()` from `eve/experimental/runtime`. */
export type InlineInstructionsEntry =
  | string
  | InstructionsDefinition
  | DynamicSentinel<DynamicInstructionsResult | string | null>;

/** Inline instructions configuration accepted by `defineAgent()` from `eve/experimental/runtime`. */
export type InlineInstructionsDefinition =
  | InlineInstructionsEntry
  | readonly InlineInstructionsEntry[];

/** Single inline connection entry accepted by `defineAgent()` from `eve/experimental/runtime`. */
export type InlineConnectionEntry =
  | McpClientConnectionDefinition
  | OpenAPIConnectionDefinition
  | DynamicSentinel<DynamicConnectionResult>;

/** Inline connections map accepted by `defineAgent()` from `eve/experimental/runtime`. */
export type InlineConnectionsDefinition = Readonly<Record<string, InlineConnectionEntry>>;

/** Inline subagent definition accepted inside `subagents` on `defineAgent()` from `eve/experimental/runtime`. */
export type InlineSubagentDefinition = RuntimeAgentDefinition & {
  /** Short description shown to the parent model when delegating to this subagent. */
  readonly description?: string;
};

/** Inline programmatic fields accepted by `defineAgent()` from `eve/experimental/runtime`. */
export type InlineAgentFields = {
  /** Optional short description of the agent. */
  readonly description?: string;
  /** Inline static or dynamic instructions for programmatic runtimes. */
  readonly instructions?: InlineInstructionsDefinition;
  /** Inline tool map keyed by tool name. */
  readonly tools?: Readonly<Record<string, ToolDefinition<any, any>>>;
  /** Inline sandbox environment or selector. */
  readonly sandbox?: InlineSandboxDefinition;
  /** Inline memory definition(s). */
  readonly memory?: InlineMemoryDefinition;
  /** Inline static or dynamic skills. */
  readonly skills?: InlineSkillsDefinition;
  /** Inline lifecycle hook definitions. */
  readonly hooks?: readonly HookDefinition<any>[];
  /** Inline MCP or OpenAPI connection definitions keyed by connection name. */
  readonly connections?: InlineConnectionsDefinition;
  /** Inline subagent definitions keyed by subagent name. */
  readonly subagents?: Readonly<Record<string, InlineSubagentDefinition>>;
};

/**
 * Agent definition accepted by {@link defineAgent} in `eve/experimental/runtime`, combining
 * standard `AgentDefinition` settings with inline programmatic fields (`instructions`, `tools`,
 * `subagents`, `sandbox`, `memory`, `skills`, `hooks`, and `connections`).
 */
export type RuntimeAgentDefinition = DistributiveOmit<
  PublicAgentDefinition,
  "instructions" | "subagents"
> &
  InlineAgentFields;

export type InternalAgentDefinition = RuntimeAgentDefinition;

/**
 * Defines a programmatic eve agent for `createRuntime()` with optional inline `instructions`,
 * `tools`, `subagents`, `sandbox`, `memory`, `skills`, `hooks`, and `connections`.
 *
 * Filesystem `agent/agent.ts` files should continue importing `defineAgent` from `"eve"` so
 * disk-authored conventions stay strictly type-checked.
 */
export function defineInlineAgent<TAgent extends RuntimeAgentDefinition>(
  definition: TAgent,
): DefinedAgent<TAgent> {
  Object.defineProperty(definition, DEFINED_AGENT, { configurable: true, value: true });
  return definition as DefinedAgent<TAgent>;
}

function toStaticModel(
  model: PublicAgentDefinition["model"],
  label: string,
): string | LanguageModel {
  if (isDynamicModelDefinition(model)) {
    throw new Error(
      `Agent "${label}" uses a dynamic model (defineDynamic/auto), which requires loadAgent() or a static model string / EveLanguageModel in createRuntime().`,
    );
  }
  if (isDefinedModel(model)) {
    throw new Error(
      `Agent "${label}" uses defineModel() with connection auth, which requires a static model string or EveLanguageModel in createRuntime().`,
    );
  }
  return model as string | LanguageModel;
}

type InheritedSessionUsage = NonNullable<CoreAgentInput["limits"]>["sessionUsage"];

function toSubagentInput(
  name: string,
  def: InlineSubagentDefinition,
  inheritedApproval?: ApprovalPolicy,
  inheritedSessionUsage?: InheritedSessionUsage,
): CoreSubagentDefinition {
  const base = toCoreAgentInput(def, name, inheritedApproval, inheritedSessionUsage);
  return {
    ...base,
    description: def.description ?? `Subagent ${name}.`,
  };
}

function toStaticInstructions(
  instructions: InternalAgentDefinition["instructions"],
  label: string,
): readonly string[] | undefined {
  if (instructions === undefined) return undefined;
  const entries = Array.isArray(instructions) ? instructions : [instructions];
  const strings: string[] = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      strings.push(entry);
      continue;
    }
    if (
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as { readonly content?: unknown }).content === "string"
    ) {
      strings.push((entry as { readonly content: string }).content);
      continue;
    }
    throw new Error(
      `Agent "${label}" uses dynamic instructions, which require the server runtime ("eve/experimental/runtime").`,
    );
  }
  return strings;
}

export function toCoreAgentInput(
  agent: DefinedAgent<any> | PublicAgentDefinition | InternalAgentDefinition,
  name = "agent",
  inheritedApproval?: ApprovalPolicy,
  inheritedSessionUsage?: InheritedSessionUsage,
): CoreAgentInput {
  if (!isDefinedAgent(agent) && typeof (agent as { model?: unknown })?.model === "undefined") {
    throw new Error(
      `Expected an agent created with defineAgent({...}) or loadAgent(dir) for "${name}".`,
    );
  }
  const def = agent as InternalAgentDefinition;
  const serverOnly = (["sandbox", "memory", "skills", "hooks", "connections"] as const).filter(
    (field) => def[field] !== undefined,
  );
  if (serverOnly.length > 0) {
    throw new Error(
      `Agent "${name}" uses inline ${serverOnly.join(", ")}, which require the server runtime ("eve/experimental/runtime").`,
    );
  }
  if (def.tool === "deferred") {
    throw new Error(
      `Agent "${name}" uses tool: "deferred", which is not supported by the inline embedded runtime.`,
    );
  }
  const effectiveApproval = combineApproval(inheritedApproval, def.approval);
  const effectiveSessionUsage =
    def.limits?.sessionUsage !== undefined ? def.limits.sessionUsage : inheritedSessionUsage;
  const subagents =
    def.subagents === undefined || def.tool === false
      ? undefined
      : Object.fromEntries(
          Object.entries(def.subagents).flatMap(([subName, subDef]) => {
            if (subDef.tool === "deferred") {
              throw new Error(
                `Subagent "${subName}" uses tool: "deferred", which is not supported by the inline embedded runtime.`,
              );
            }
            if (subDef.tool === false) return [];
            return [
              [
                subName,
                toSubagentInput(subName, subDef, effectiveApproval, effectiveSessionUsage),
              ] as const,
            ];
          }),
        );
  const instructions = toStaticInstructions(def.instructions, name);
  const hasLimits =
    def.limits?.sessionTimeoutMs !== undefined || effectiveSessionUsage !== undefined;
  return {
    ...(def.compaction?.threshold !== undefined && {
      compaction: { threshold: def.compaction.threshold },
    }),
    ...(def.defaultTools !== undefined && { defaultTools: def.defaultTools }),
    id: name,
    ...(instructions !== undefined && { instructions }),
    ...(hasLimits && {
      limits: {
        ...(def.limits?.sessionTimeoutMs !== undefined && {
          sessionTimeoutMs: def.limits.sessionTimeoutMs,
        }),
        ...(effectiveSessionUsage !== undefined && {
          sessionUsage: effectiveSessionUsage,
        }),
      },
    }),
    model: toStaticModel(def.model, name),
    ...(def.modelContextWindowTokens !== undefined && {
      modelContextWindowTokens: def.modelContextWindowTokens,
    }),
    name,
    ...(effectiveApproval !== undefined && {
      preLayers: [agentApprovalLayer(effectiveApproval)],
    }),
    ...(def.reasoning !== undefined && { reasoning: def.reasoning }),
    ...(subagents !== undefined && Object.keys(subagents).length > 0 && { subagents }),
    ...(def.tools !== undefined && { tools: def.tools }),
  };
}
