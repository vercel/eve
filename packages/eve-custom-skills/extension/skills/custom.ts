import { defineDynamic, defineSkill, type DynamicContext, type SkillDefinition } from "eve/skills";

import { loadMemoizedTurnSkills, type ScopeSkills } from "../lib/runtime.ts";
import { loadName } from "../lib/tool-support.ts";

function projectCustomSkills(
  scopes: readonly ScopeSkills[],
): Array<readonly [string, SkillDefinition]> {
  const entries = new Map<string, SkillDefinition>();
  for (const { scope, skills } of scopes) {
    for (const skill of skills) {
      const name = loadName(scope, skill.name);
      if (entries.has(name)) continue;
      entries.set(name, {
        description: skill.description,
        content: skill.instructions,
        deferred: skill.applicationMode === "deferred",
      });
    }
  }
  return [...entries];
}

export default defineDynamic(async (ctx: DynamicContext) => {
  const loaded = await loadMemoizedTurnSkills(
    ctx,
    (skill) => skill.applicationMode !== "always",
    projectCustomSkills,
  );
  return loaded.length > 0
    ? Object.fromEntries(loaded.map(([name, skill]) => [name, defineSkill({ ...skill })]))
    : null;
});
