import type { LanguageModel } from "ai";

import { strictestApproval, withAgentApprovalOnEntries } from "#approval/agent.js";
import type { ApprovalPolicy } from "#approval/definition.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import type { CoreAgentInput, CoreSubagentDefinition } from "#embed/core-agent.js";
import { isDefinedModel } from "#models/definition.js";
import { isDefinedAgent, type DefinedAgent } from "#definitions/authoring/agent.js";
import { isDynamicModelDefinition, type PublicAgentDefinition } from "#shared/agent-definition.js";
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

export type InternalInlineSubagentDefinition = InternalInlineAgentDefinition & {
  readonly description?: string;
};

export type InternalInlineAgentFields = {
  readonly description?: string;
  readonly instructions?: string | readonly string[];
  readonly tools?: Readonly<Record<string, ToolDefinition<any, any>>>;
  readonly subagents?: Readonly<Record<string, InternalInlineSubagentDefinition>>;
};

export type InternalInlineAgentDefinition = PublicAgentDefinition & InternalInlineAgentFields;

export function defineInlineAgent<TAgent extends InternalInlineAgentDefinition>(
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
  def: InternalInlineSubagentDefinition,
  inheritedApproval?: ApprovalPolicy,
  inheritedSessionUsage?: InheritedSessionUsage,
): CoreSubagentDefinition {
  const base = toCoreAgentInput(def, name, inheritedApproval, inheritedSessionUsage);
  return {
    ...base,
    description: def.description ?? `Subagent ${name}.`,
  };
}

function toStaticInstructions(instructions: unknown, label: string): readonly string[] | undefined {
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
  agent: DefinedAgent<any> | PublicAgentDefinition | InternalInlineAgentDefinition,
  name = "agent",
  inheritedApproval?: ApprovalPolicy,
  inheritedSessionUsage?: InheritedSessionUsage,
): CoreAgentInput {
  if (!isDefinedAgent(agent) && typeof (agent as { model?: unknown })?.model === "undefined") {
    throw new Error(
      `Expected an agent created with defineAgent({...}) or loadAgent(dir) for "${name}".`,
    );
  }
  const def = agent as InternalInlineAgentDefinition & Record<string, unknown>;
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
