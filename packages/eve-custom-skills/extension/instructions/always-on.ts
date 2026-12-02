import { defineDynamic, defineInstructions, type DynamicContext } from "eve/instructions";

import { renderAlwaysOnSection, renderUnavailableNote } from "../lib/render.ts";
import { loadMemoizedTurnSkills, type ScopeSkills } from "../lib/runtime.ts";

function renderAlwaysOn(scopes: readonly ScopeSkills[]): string | null {
  const sections = scopes.flatMap(({ scope, skills }) => {
    const section = renderAlwaysOnSection(
      skills.filter((skill) => skill.applicationMode === "always"),
      scope,
    );
    return section === null ? [] : [section];
  });
  const unavailable = scopes.filter((loaded) => loaded.unavailable === true);
  if (unavailable.length > 0) {
    sections.push(renderUnavailableNote(unavailable.map(({ scope }) => scope)));
  }
  return sections.length > 0 ? sections.join("\n\n") : null;
}

export default defineDynamic(async (ctx: DynamicContext) => {
  const content = await loadMemoizedTurnSkills(ctx, renderAlwaysOn);
  return content !== null ? defineInstructions({ content }) : null;
});
