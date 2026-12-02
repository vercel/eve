import { defineDynamic, defineSkill, type DynamicContext } from "eve/skills";

import { loadMemoizedTurnSkills, type ScopeSkills } from "../lib/runtime.ts";
import { loadName } from "../lib/tool-support.ts";

interface CustomSkillEntry {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly deferred: boolean;
}

function projectCustomSkills(scopes: readonly ScopeSkills[]): CustomSkillEntry[] {
  const seen = new Set<string>();
  const entries: CustomSkillEntry[] = [];
  for (const { scope, skills } of scopes) {
    for (const skill of skills) {
      if (skill.applicationMode === "always") continue;
      const name = loadName(scope, skill.name);
      if (seen.has(name)) continue;
      seen.add(name);
      entries.push({
        name,
        description: skill.description,
        content: skill.instructions,
        deferred: skill.applicationMode === "deferred",
      });
    }
  }
  return entries;
}

export default defineDynamic(async (ctx: DynamicContext) => {
  const loaded = await loadMemoizedTurnSkills(ctx, projectCustomSkills);
  if (loaded.length === 0) return null;
  const entries: Record<string, ReturnType<typeof defineSkill>> = Object.create(null);
  for (const { name, description, content, deferred } of loaded) {
    entries[name] = defineSkill({ description, content, deferred });
  }
  return { ...entries };
});
