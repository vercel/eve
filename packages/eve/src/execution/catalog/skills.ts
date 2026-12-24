import type { CatalogSkill } from "#shared/step-catalog.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";

import { closestNames } from "./rank.js";
import { defineJsonSchema } from "#tools/schema.js";

export interface SkillInput {
  readonly name: string;
  readonly path?: string;
}

const name = { type: "string", description: "The skill's name, from your listed skills." };
const path = {
  type: "string",
  description: "Optional relative path to a text file listed by a connection skill.",
};

function skillInputSchema(withFiles: boolean) {
  return defineJsonSchema<SkillInput>({
    type: "object",
    properties: withFiles ? { name, path } : { name },
    required: ["name"],
    additionalProperties: false,
  });
}

export const localSkillInput = skillInputSchema(false);
export const connectionSkillInput = skillInputSchema(true);

export type {
  CatalogSkill,
  SkillLoadProvenance,
  SkillLoadResultPart,
} from "#shared/step-catalog.js";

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
