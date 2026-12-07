import type { ToolResultPart } from "ai";

import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { SEARCH_TOOL_NAME, SKILL_ENTRY_NAME } from "#protocol/catalog-tools.js";
import { skillTarget } from "#shared/action-request-name.js";
import type { ToolExecuteOptions } from "#tools/definition.js";
import { toInputSchema } from "#tools/schema.js";

import { closestNames } from "./rank.js";

export interface CatalogSkill {
  readonly deferred: boolean;
  readonly description: string;
  readonly markdown: string;
  readonly name: string;
  readonly path?: string;
  readonly source?: string;
  readonly provenance?: SkillLoadProvenance;
}

export interface SkillLoadProvenance {
  readonly scope: string;
  readonly identity: string;
  readonly revision: string;
}

export type SkillLoadResultPart = ToolResultPart & {
  readonly skillLoad?: SkillLoadProvenance;
};

const SKILL_LOAD_PROVENANCE = Symbol.for("eve.skill-load-provenance");

export function skillLoadProvenance(options: ToolExecuteOptions): SkillLoadProvenance | undefined {
  return (options as Record<symbol, SkillLoadProvenance | undefined>)[SKILL_LOAD_PROVENANCE];
}

const SKILL_LOAD_LABEL = {
  start: (input: unknown) => `Load skill${skillName(input)}`,
  complete: (input: unknown) => `Loaded skill${skillName(input)}`,
};

function skillName(input: unknown): string {
  const skill = skillTarget(input);
  return skill === undefined ? "" : ` ${skill}`;
}

export function createSkillLoader(
  skills: ReadonlyMap<string, CatalogSkill>,
): HarnessToolDefinition {
  return {
    description: "Loads a skill's instructions.",
    execute: (input: { readonly name: string }, options: ToolExecuteOptions) => {
      const skill = skills.get(input.name);
      if (skill === undefined) throw new Error(`No skill named "${input.name}".`);
      if (skill.source === undefined && skill.provenance !== undefined) {
        Object.defineProperty(options, SKILL_LOAD_PROVENANCE, {
          configurable: true,
          value: skill.provenance,
        });
      }
      return skill.markdown;
    },
    frameworkTool: true,
    inputSchema: SKILL_INPUT_SCHEMA,
    label: SKILL_LOAD_LABEL,
    name: SKILL_ENTRY_NAME,
  };
}

export function unknownSkillMessage(
  name: string,
  skills: ReadonlyMap<string, CatalogSkill>,
  connections: readonly string[],
  searchable: boolean,
): string {
  const suggestions = closestNames(name, [...skills.values()]);
  const hint =
    suggestions.length > 0
      ? ` Closest skills: ${suggestions.join(", ")}.`
      : searchable
        ? ` Find skills with ${SEARCH_TOOL_NAME}.`
        : "";
  const connection = connections.find(
    (connectionName) => connectionName.toLowerCase() === name.toLowerCase(),
  );
  const connectionHint =
    connection === undefined
      ? ""
      : ` "${connection}" is a connection, not a skill. Find its tools with ${SEARCH_TOOL_NAME}({ query: "${connection}__" }).`;
  return `No skill named "${name}".${hint}${connectionHint}`;
}

const SKILL_INPUT_SCHEMA = toInputSchema({
  type: "object",
  properties: { name: { type: "string" } },
  required: ["name"],
  additionalProperties: false,
});
