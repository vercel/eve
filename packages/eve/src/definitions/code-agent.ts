import { randomUUID } from "node:crypto";

import { ParentSessionKey } from "#context/keys.js";
import { type DynamicContext } from "#dynamic/definition.js";
import {
  codeAgentDelegates,
  codeAgentRoster,
  type CodeRosterOwner,
  type DeclaredCodeSubagent,
} from "#execution/agent-sessions/code-roster.js";
import {
  defineInstructions as brandInstructions,
  type InstructionsDefinition,
} from "#public/definitions/instructions.js";
import { defineSkill as brandSkill, type SkillDefinition } from "#public/definitions/skill.js";
import { createRuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import type { CodeSandbox } from "#runtime/sandbox/code-sandbox.js";
import type { AgentSandbox, SessionAgent } from "#runtime/sessions/session-agent.js";
import type { ResolvedDynamicDefinition } from "#runtime/types.js";
import type {
  AgentReasoningDefinition,
  PublicAgentCompactionDefinition,
  PublicAgentDynamicModelResult,
  PublicAgentModelSelectionDefinition,
  SessionUsageLimit,
} from "#shared/agent-definition.js";
import { sha256Base64Url } from "#shared/digest.js";
import type { ToolDefinition } from "#tools/definition.js";
import { type AgentContents, settingsOf } from "./agent-definitions.js";
import { connectionDefinition } from "./connections.js";
import type { Definition } from "./definition.js";
import { subagentDefinitionOf, subagentNodeId } from "./delegation.js";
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
  readonly description?: string;
  readonly nodeId?: string;
  readonly model: Dynamic<PublicAgentDynamicModelResult>;
  readonly instructions?:
    | string
    | ((ctx: DynamicContext) => Promise<string | null> | string | null);
  readonly staticInstructions?: readonly StaticInstruction[];
  readonly tools?: Readonly<Record<string, Dynamic<AnyTool | null>>>;
  readonly skills?: Readonly<Record<string, Dynamic<SkillDefinition | null>>>;
  readonly connections?: Readonly<Record<string, Dynamic<unknown>>>;
  readonly subagents?: Readonly<Record<string, SessionAgent>>;
  readonly sandbox?: CodeSandbox;
  readonly definitions?: readonly Definition[];
  readonly files?: AgentContents["files"];
  readonly limits?: {
    readonly sessionTimeoutMs?: number | false;
    readonly sessionUsage?: SessionUsageLimit | false;
  };
  readonly compaction?: PublicAgentCompactionDefinition;
  readonly modelCallsPerStep?: number;
  readonly reasoning?: AgentReasoningDefinition;
  readonly retention?: "default" | 0;
  readonly version?: string;
}

const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;

export function defineAgent(definition: CodeAgentDefinition): SessionAgent {
  const { name } = definition;
  const contents = contentsOf(definition);
  const declaredSubagents = collectSubagents(contents);
  const declaredRemoteSubagents = collectRemoteSubagents(contents);
  const resolvedSandbox = resolveSandbox(definition.sandbox, contents);
  let agent!: SessionAgent;
  const owner: CodeRosterOwner = {
    get agent() {
      return agent;
    },
    remoteSubagents: declaredRemoteSubagents,
    subagents: declaredSubagents,
  };
  const referenceId = `${name}#${randomUUID()}`;
  const roster = codeAgentRoster(owner);
  agent = createSessionAgent({
    adapters: createRuntimeAdapterRegistry({ channels: [] }),
    connections: () => (definition.connections === undefined ? undefined : []),
    contents: async () => contents,
    delegates: (ctx) =>
      codeAgentDelegates(
        owner,
        definition.nodeId === undefined && ctx.get(ParentSessionKey) === undefined,
      ),
    description: () => definition.description,
    id: () => name,
    name: () => name,
    nodeId: () => definition.nodeId,
    reference: () => ({ id: referenceId, kind: "runtime" }),
    revision: async () => codeAgentRevision(definition),
    roster: () => roster,
    sandbox: async () => resolvedSandbox,
    settings: () =>
      settingsOf({
        compactionModel:
          typeof definition.compaction?.model === "string"
            ? {
                id: definition.compaction.model,
                ...(definition.compaction.modelContextWindowTokens !== undefined && {
                  modelContextWindowTokens: definition.compaction.modelContextWindowTokens,
                }),
              }
            : undefined,
        compactionThresholdPercent: definition.compaction?.threshold,
        modelCallsPerStep: definition.modelCallsPerStep,
        reasoning: definition.reasoning,
        retention: definition.retention,
        sessionTimeoutMs: definition.limits?.sessionTimeoutMs,
        sessionUsage: () => definition.limits?.sessionUsage,
      }),
  });
  return agent;
}

function contentsOf(definition: CodeAgentDefinition): AgentContents {
  const { instructions } = definition;
  const named = <T>(fields: Readonly<Record<string, T>> | undefined) =>
    Object.entries(fields ?? {});
  return {
    connections: named(definition.connections).map(([name, connection]) =>
      connectionDefinition(source("connection", "connections", name, evaluateOf(connection))),
    ),
    definitions: definition.definitions ?? [],
    files: definition.files,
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
          if (value === null || value === undefined) return null;
          return "content" in value ? brandSkill({ ...value }) : value;
        }),
      );
    }),
    staticInstructions:
      definition.staticInstructions !== undefined
        ? definition.staticInstructions
        : typeof instructions === "string"
          ? [staticInstructionOf(instructions)]
          : undefined,
    subagents: named(definition.subagents).map(([subName, subagent]) =>
      subagentDefinitionOf(subName, withSubagentNodeId(subName, subagent)),
    ),
    tools: named(definition.tools).map(([name, tool]) =>
      toolsDefinition(
        { allowFrameworkTool: true, logicalPath: `tools/${name}.ts`, slug: name },
        evaluateOf(tool),
      ),
    ),
  };
}

function withSubagentNodeId(name: string, subagent: SessionAgent): SessionAgent {
  if (subagent.nodeId !== undefined) return subagent;
  return {
    ...subagent,
    nodeId: subagentNodeId(name),
    reference: {
      id: `${subagent.id}#subagent:${name}:${randomUUID()}`,
      kind: "runtime",
    },
  };
}

function collectRemoteSubagents(contents: AgentContents): ReadonlyMap<
  string,
  {
    readonly description: string;
    readonly name: string;
    readonly remote: import("#public/definitions/remote-agent.js").RemoteAgentDefinition;
  }
> {
  const map = new Map<
    string,
    {
      readonly description: string;
      readonly name: string;
      readonly remote: import("#public/definitions/remote-agent.js").RemoteAgentDefinition;
    }
  >();
  for (const def of [...contents.definitions, ...contents.subagents]) {
    const remote = def.resources?.remoteSubagent;
    if (remote !== undefined) map.set(remote.name, remote);
  }
  return map;
}

function collectSubagents(contents: AgentContents): ReadonlyMap<string, DeclaredCodeSubagent> {
  const map = new Map<string, DeclaredCodeSubagent>();
  for (const def of [...contents.definitions, ...contents.subagents]) {
    const subagent = def.resources?.subagent;
    if (subagent !== undefined) map.set(subagent.name, subagent);
  }
  return map;
}

function resolveSandbox(
  explicit: CodeSandbox | undefined,
  contents: AgentContents,
): AgentSandbox | undefined {
  let box = explicit;
  if (box === undefined) {
    for (const def of contents.definitions) {
      if (def.resources?.sandbox !== undefined) box = def.resources.sandbox;
    }
  }
  if (box === undefined) return undefined;
  return {
    registry: box.registry,
    template: {
      appRoot: box.appRoot,
      preparedArtifact: box.preparedArtifact,
    },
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
      subagents: names(definition.subagents),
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

function withContextWindow(chosen: PublicAgentDynamicModelResult): PublicAgentDynamicModelResult {
  if (chosen === null || chosen === undefined) return chosen;
  const selection: PublicAgentModelSelectionDefinition =
    typeof chosen === "object" && "model" in chosen && !("modelId" in chosen)
      ? (chosen as PublicAgentModelSelectionDefinition)
      : { model: chosen as PublicAgentModelSelectionDefinition["model"] };
  return {
    ...selection,
    modelContextWindowTokens: selection.modelContextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS,
  };
}
