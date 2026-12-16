import {
  defineDynamic as defineDynamicDefinition,
  type DefineDynamic,
} from "#dynamic/definition.js";
import type {
  NamedSkillDefinition,
  SkillFileContent,
  SkillPackageDefinition,
} from "#shared/skill-definition.js";
import type { ExactDefinition } from "#definitions/authoring/exact.js";
import { SKILL_BRAND } from "#shared/skill-definition.js";

export type { NamedSkillDefinition, SkillFileContent, SkillPackageDefinition };

/**
 * Public definition for skill instructions lowered from authored markdown
 * or authored directly in TypeScript via {@link defineSkill}.
 *
 * Identity is derived from the file path under `agent/skills/`; authored
 * definitions do not carry a `name` field.
 */
export type SkillDefinition = SkillPackageDefinition;

/**
 * Defines a skill in TypeScript using the same shape discovery produces from
 * markdown, with optional package-relative sibling files.
 *
 * When used as the default export of a file in `agent/skills/`, this
 * produces a static skill. When used inside a `defineDynamic` handler,
 * the brand stamp lets the lifecycle code detect single-entry vs
 * map-of-entries return shapes.
 */
export function defineSkill<TSkill extends SkillDefinition>(
  definition: ExactDefinition<TSkill, SkillDefinition>,
): TSkill {
  Object.defineProperty(definition, SKILL_BRAND, { value: true });
  return definition;
}

/** What a dynamic skill resolver returns: one skill named after the file, a map, or `null`. */
export type DynamicSkillResult =
  | SkillPackageDefinition
  | Readonly<Record<string, SkillPackageDefinition>>
  | null;

/** `defineDynamic()` for `agent/skills/`: returns a skill, a map of them, or `null`. */
export const defineDynamic = defineDynamicDefinition as DefineDynamic<DynamicSkillResult>;
