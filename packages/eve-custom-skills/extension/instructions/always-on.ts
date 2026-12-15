import { defineDynamic, defineInstructions, type DynamicContext } from "eve/instructions";

import { renderAlwaysOnSection, renderUnavailableNote } from "../lib/render.ts";
import { loadMemoizedTurnSkills, type ScopeSkills } from "../lib/runtime.ts";
import type { SkillScope } from "../lib/types.ts";

interface ProjectedAlwaysOnScope {
  readonly section: string | null;
  readonly unavailableScope?: Pick<SkillScope, "name" | "key" | "label" | "shared">;
}

function projectAlwaysOnScope({ scope, skills, unavailable }: ScopeSkills): ProjectedAlwaysOnScope {
  const section = renderAlwaysOnSection(
    skills.filter((skill) => skill.applicationMode === "always"),
    scope,
  );
  return {
    section,
    ...(unavailable === true && {
      unavailableScope: {
        name: scope.name,
        key: scope.key,
        label: scope.label,
        shared: scope.shared,
      },
    }),
  };
}

function combineAlwaysOn(projected: readonly ProjectedAlwaysOnScope[]): string {
  const sections = projected.flatMap(({ section }) => (section === null ? [] : [section]));
  const unavailable = projected.flatMap(({ unavailableScope }) =>
    unavailableScope ? [unavailableScope] : [],
  );
  if (unavailable.length > 0) {
    sections.push(renderUnavailableNote(unavailable));
  }
  return sections.join("\n\n");
}

export default defineDynamic(async (ctx: DynamicContext) => {
  const content = await loadMemoizedTurnSkills(ctx, projectAlwaysOnScope, combineAlwaysOn);
  return content ? defineInstructions({ content }) : null;
});
