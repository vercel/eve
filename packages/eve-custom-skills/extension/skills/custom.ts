import { defineDynamic, defineSkill, type DynamicContext, type SkillDefinition } from "eve/skills";

import { loadMemoizedTurnSkills, type ScopeSkills } from "../lib/runtime.ts";
import { loadName } from "../lib/tool-support.ts";

function projectScopeSkills({
  scope,
  skills,
}: ScopeSkills): Array<readonly [string, SkillDefinition]> {
  const entries = new Map<string, SkillDefinition>();
  for (const skill of skills) {
    if (skill.applicationMode === "always") continue;
    const name = loadName(scope, skill.name);
    if (entries.has(name)) continue;
    entries.set(name, {
      description: skill.description,
      content: skill.instructions,
      deferred: skill.applicationMode === "deferred",
    });
  }
  return [...entries];
}

function combineCustomSkills(
  projected: readonly Array<readonly [string, SkillDefinition]>[],
): Array<readonly [string, SkillDefinition]> {
  const entries = new Map<string, SkillDefinition>();
  for (const scopeEntries of projected) {
    for (const [name, definition] of scopeEntries) {
      if (!entries.has(name)) entries.set(name, definition);
    }
  }
  return [...entries];
}

export default defineDynamic(async (ctx: DynamicContext) => {
  const loaded = await loadMemoizedTurnSkills(ctx, projectScopeSkills, combineCustomSkills);
  return loaded.length > 0
    ? Object.fromEntries(loaded.map(([name, skill]) => [name, defineSkill({ ...skill })]))
    : null;
});
