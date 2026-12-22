import type { CatalogSkill } from "#shared/step-catalog.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";

import { closestNames } from "./rank.js";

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
