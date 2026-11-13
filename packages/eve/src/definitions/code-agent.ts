import { type DynamicContext } from "#dynamic/definition.js";
import type { AgentRoster } from "#execution/agent-sessions/roster.js";
import {
  defineInstructions as brandInstructions,
  type InstructionsDefinition,
} from "#public/definitions/instructions.js";
import { defineSkill as brandSkill, type SkillDefinition } from "#public/definitions/skill.js";
import { createRuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import type { ResolvedDynamicDefinition } from "#runtime/types.js";
import type {
  PublicAgentDynamicModelResult,
  PublicAgentModelSelectionDefinition,
  SessionUsageLimit,
} from "#shared/agent-definition.js";
import { sha256Base64Url } from "#shared/digest.js";
import { NonRetryableError } from "#shared/run-errors.js";
import type { ToolDefinition } from "#tools/definition.js";
import { type AgentContents, settingsOf } from "./agent-definitions.js";
import { connectionDefinition } from "./connections.js";
import type { Definition } from "./definition.js";
import { instructionsDefinition, type StaticInstruction } from "./instructions.js";
import { codeModelDefinition } from "./model.js";
import { createSessionAgent } from "./session-agent.js";
import { skillDefinition } from "./skills.js";
import { toolsDefinition } from "./tools.js";

// oxlint-disable-next-line typescript/no-explicit-any -- any tool, whatever its input and output.
type AnyTool = ToolDefinition<any, any>;

type Dynamic<T> = T | ((ctx: DynamicContext) => T | Promise<T>);

export interface CodeAgentDefinition {
  readonly name: string;
  readonly model: Dynamic<PublicAgentDynamicModelResult>;
  readonly instructions?:
    | string
    | ((ctx: DynamicContext) => Promise<string | null> | string | null);
  readonly tools?: Readonly<Record<string, Dynamic<AnyTool | null>>>;
  readonly skills?: Readonly<Record<string, Dynamic<SkillDefinition | null>>>;
  readonly connections?: Readonly<Record<string, Dynamic<unknown>>>;
  readonly definitions?: readonly Definition[];
  readonly bare?: boolean;
  readonly limits?: {
    readonly sessionTimeoutMs?: number | false;
    readonly sessionUsage?: SessionUsageLimit | false;
  };
  readonly modelCallsPerStep?: number;
  readonly version?: string;
}

const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;

export function defineAgent(definition: CodeAgentDefinition): SessionAgent {
  const { name } = definition;
  return createSessionAgent({
    adapters: createRuntimeAdapterRegistry({ channels: [] }),
    connections: () => (definition.connections === undefined ? undefined : []),
    contents: async () => contentsOf(definition),
    delegates: () => ({}),
    id: () => name,
    name: () => name,
    reference: () => ({ id: name, kind: "runtime" }),
    revision: async () => codeAgentRevision(definition),
    roster: () => noSubagents,
    sandbox: async () => undefined,
    settings: () =>
      settingsOf({
        modelCallsPerStep: definition.modelCallsPerStep,
        sessionTimeoutMs: definition.limits?.sessionTimeoutMs,
        sessionUsage: () => definition.limits?.sessionUsage,
      }),
  });
}

function contentsOf(definition: CodeAgentDefinition): AgentContents {
  const { instructions } = definition;
  const named = <T>(fields: Readonly<Record<string, T>> | undefined) =>
    Object.entries(fields ?? {});
  return {
    bare: definition.bare,
    connections: named(definition.connections).map(([name, connection]) =>
      connectionDefinition(source("connection", "connections", name, evaluateOf(connection))),
    ),
    definitions: definition.definitions ?? [],
    instructions: typeof instructions === "function" ? [dynamicInstructions(instructions)] : [],
    model: [
      codeModelDefinition({
        choose: async (ctx) => withContextWindow(await evaluateOf(definition.model)(ctx)),
        label: "code#model",
      }),
    ],
    skills: named(definition.skills).map(([name, skill]) => {
      const evaluate = evaluateOf(skill);
      return skillDefinition(
        source("skill", "skills", name, async (ctx) => {
          const value = await evaluate(ctx);
          return value === null ? null : brandSkill({ ...value });
        }),
      );
    }),
    staticInstructions:
      typeof instructions === "string" ? [staticInstructionOf(instructions)] : undefined,
    subagents: [],
    tools: named(definition.tools).map(([name, tool]) =>
      toolsDefinition({ logicalPath: `tools/${name}.ts`, slug: name }, evaluateOf(tool)),
    ),
  };
}

export function codeAgentRevision(definition: CodeAgentDefinition): string {
  const names = (fields: Readonly<Record<string, unknown>> | undefined) =>
    Object.keys(fields ?? {}).sort();
  const digest = sha256Base64Url(
    JSON.stringify({
      connections: names(definition.connections),
      definitions: (definition.definitions ?? []).map(({ id }) => id).sort(),
      name: definition.name,
      skills: names(definition.skills),
      tools: names(definition.tools),
      version: definition.version ?? null,
    }),
  );
  return `agent:${digest.slice(0, 22)}`;
}

function source<K extends ResolvedDynamicDefinition["kind"]>(
  kind: K,
  directory: string,
  name: string,
  evaluate: (ctx: DynamicContext) => unknown,
): ResolvedDynamicDefinition<K> {
  return {
    evaluate,
    kind,
    logicalPath: `${directory}/${name}.ts`,
    slug: name,
    sourceId: "code:agent",
    sourceKind: "module",
  };
}

const evaluateOf =
  <T>(value: Dynamic<T>) =>
  (ctx: DynamicContext): T | Promise<T> =>
    typeof value === "function" ? (value as (ctx: DynamicContext) => T | Promise<T>)(ctx) : value;

function dynamicInstructions(
  instructions: (ctx: DynamicContext) => Promise<string | null> | string | null,
): Definition {
  return instructionsDefinition(
    source("instructions", "instructions", "agent", async (ctx) => {
      const content = await instructions(ctx);
      return content === null
        ? null
        : brandInstructions({ content } satisfies InstructionsDefinition);
    }),
  );
}

function staticInstructionOf(content: string): StaticInstruction {
  return { content, name: "instructions", owner: { kind: "application" }, role: "system" };
}

function withContextWindow(
  chosen: PublicAgentDynamicModelResult,
): PublicAgentModelSelectionDefinition {
  const selection: PublicAgentModelSelectionDefinition =
    typeof chosen === "object" && "model" in chosen && !("modelId" in chosen)
      ? (chosen as PublicAgentModelSelectionDefinition)
      : { model: chosen as PublicAgentModelSelectionDefinition["model"] };
  return {
    ...selection,
    modelContextWindowTokens: selection.modelContextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS,
  };
}

const noSubagents: AgentRoster = {
  childRuntime: (target) => unavailable(target.action.name),
  remoteAgentNames: () => [],
  resolveAction: (_callId, input) => unavailable(input.target),
  runtimeOverrides: async (name) => unavailable(name),
  startTarget: (action) => unavailable(action.name),
};

function unavailable(name: string): never {
  throw new NonRetryableError(`Agent target "${name}" is not available to this agent.`);
}
