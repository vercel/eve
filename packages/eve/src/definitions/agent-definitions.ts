import { type CompactionStrategy, compactionStrategy } from "#shared/compaction-strategy.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import type { SessionAgentSettings } from "#runtime/sessions/session-agent.js";
import type {
  AgentReasoningDefinition,
  AgentWorkflowRetentionDefinition,
  SessionUsageLimit,
} from "#shared/agent-definition.js";
import { approvals } from "./approvals.js";
import { builtins } from "./builtins.js";
import { catalog } from "./catalog.js";
import { connections as eveConnections } from "./connections.js";
import type { Definition } from "./definition.js";
import {
  instructions as eveInstructions,
  type StaticInstruction,
  staticInstructionsDefinition,
  workspace,
} from "./instructions.js";
import { parentModel } from "./model.js";
import { skills as eveSkills } from "./skills.js";
import { staticTools } from "./tools.js";

export interface AgentContents {
  readonly model: readonly Definition[];
  readonly staticInstructions?: readonly StaticInstruction[];
  readonly instructions: readonly Definition[];
  readonly connections: readonly Definition[];
  readonly definitions: readonly Definition[];
  readonly subagents: readonly Definition[];
  readonly tools: readonly Definition[];
  readonly skills: readonly Definition[];
  readonly bare?: boolean;
  readonly files?: {
    readonly hooks: readonly Definition[];
    readonly dynamicSubagents: readonly Definition[];
    readonly memory: readonly Definition[];
    readonly scheduleTools: readonly Definition[];
  };
}

export function agentDefinitionsOf(contents: AgentContents): readonly Definition[] {
  const eve = (definition: Definition): readonly Definition[] =>
    contents.bare === true ? [] : [definition];
  const own = overriding([
    contents.model,
    contents.instructions,
    contents.connections,
    contents.definitions,
    contents.subagents,
    contents.tools,
    contents.skills,
  ]);
  const files = contents.files;
  const staticInstructions = contents.staticInstructions;
  return [
    ...(files?.hooks ?? []),
    ...own(contents.model),
    ...(staticInstructions === undefined
      ? eve(eveInstructions)
      : [staticInstructionsDefinition(() => staticInstructions)]),
    ...own(contents.instructions),
    ...eve(workspace),
    ...eve(eveConnections),
    ...own(contents.connections),
    ...eve(staticTools),
    ...own(contents.definitions),
    ...(files?.dynamicSubagents ?? []),
    ...(files?.memory ?? []),
    ...own(contents.tools),
    ...own(contents.subagents),
    ...(files?.scheduleTools ?? []),
    ...own(contents.skills),
    ...eve(eveSkills),
    ...eve(approvals),
    ...eve(builtins),
    ...eve(catalog),
    ...eve(parentModel),
  ];
}

function overriding(
  fields: readonly (readonly Definition[])[],
): (field: readonly Definition[]) => readonly Definition[] {
  const last = new Map<string, Definition>();
  for (const definition of fields.flat()) last.set(definition.id, definition);
  const placed = new Set<string>();
  return (field) =>
    field.flatMap((definition) => {
      const winner = last.get(definition.id);
      if (winner === undefined || placed.has(definition.id)) return [];
      placed.add(definition.id);
      return [winner];
    });
}

export interface AgentSettingsFields {
  readonly compactionStrategy?: CompactionStrategy;
  readonly compactionModel?: RuntimeModelReference;
  readonly compactionThresholdPercent?: number;
  readonly sessionTimeoutMs?: number | false;
  readonly sessionUsage?: () => SessionUsageLimit | false | undefined;
  readonly modelCallsPerStep?: number;
  readonly reasoning?: AgentReasoningDefinition;
  readonly retention?: AgentWorkflowRetentionDefinition;
}

export function settingsOf(fields: AgentSettingsFields): SessionAgentSettings {
  let sessionUsage: { readonly limit: SessionUsageLimit | undefined } | undefined;
  return {
    compaction: {
      strategy:
        fields.compactionStrategy === undefined
          ? undefined
          : compactionStrategy(fields.compactionStrategy, "compactionStrategy"),
      model: fields.compactionModel,
      thresholdPercent: fields.compactionThresholdPercent,
    },
    limits: {
      sessionTimeoutMs: fields.sessionTimeoutMs,
      get sessionUsage() {
        sessionUsage ??= { limit: usageLimit(fields.sessionUsage?.()) };
        return sessionUsage.limit;
      },
    },
    modelCallsPerStep: fields.modelCallsPerStep,
    reasoning: fields.reasoning,
    retention: fields.retention,
  };
}

function usageLimit(limit: SessionUsageLimit | false | undefined): SessionUsageLimit | undefined {
  return limit === false ? () => false : limit;
}
