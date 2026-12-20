import type { HookDefinition } from "#definitions/authoring/hook.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";

import type {
  InlineExtensionEntry,
  InlineExtensionSpec,
  InlineHooksDefinition,
  InlineInstructionsDefinition,
  InlineInstructionsEntry,
  InlineSkillsDefinition,
  InlineSubagentEntry,
  RuntimeAgentDefinition as AgentDefinition,
} from "./blueprint.js";
import type { RuntimeChannelInput } from "./types.js";

const MOUNTED_EXTENSION = Symbol.for("eve.mounted-extension");

function isInlineExtensionSpec(entry: InlineExtensionEntry): entry is InlineExtensionSpec {
  return (
    typeof entry === "object" &&
    entry !== null &&
    Reflect.get(entry, MOUNTED_EXTENSION) !== true &&
    !("schema" in entry && "config" in entry)
  );
}

export function instructionEntriesOf(
  instructions: InlineInstructionsDefinition | undefined,
): readonly (readonly [string | undefined, InlineInstructionsEntry])[] {
  if (instructions === undefined) return [];
  if (Array.isArray(instructions)) return instructions.map((entry) => [undefined, entry] as const);
  if (
    typeof instructions === "object" &&
    instructions !== null &&
    !("content" in instructions) &&
    !isDynamicSentinel(instructions)
  ) {
    return Object.entries(instructions);
  }
  return [[undefined, instructions as InlineInstructionsEntry]];
}

export function instructionListOf(
  instructions: InlineInstructionsDefinition | undefined,
): readonly InlineInstructionsEntry[] {
  return instructionEntriesOf(instructions).map(([, entry]) => entry);
}

export function hookListOf(
  hooks: InlineHooksDefinition | undefined,
): readonly (readonly [string, HookDefinition<any>])[] {
  if (hooks === undefined) return [];
  if (Array.isArray(hooks)) return hooks.map((hook, i) => [`hook-${i}`, hook] as const);
  return Object.entries(hooks);
}

export function skillEntriesOf(
  skills: InlineSkillsDefinition | undefined,
  prefix = "",
): readonly (readonly [string, unknown])[] {
  if (skills === undefined) return [];
  const raw: readonly (readonly [string, unknown])[] = Array.isArray(skills)
    ? skills.map((entry, i) => {
        if (isDynamicSentinel(entry)) return [`skill_${i}`, entry] as const;
        const n = (entry as NamedSkillDefinition).name;
        return [typeof n === "string" && n.length > 0 ? n : `skill-${i + 1}`, entry] as const;
      })
    : Object.entries(skills);
  return prefix === ""
    ? raw
    : raw.map(([name, entry]) =>
        isDynamicSentinel(entry)
          ? ([`${prefix}${name}`, entry] as const)
          : ([`${prefix}${name}`, entry] as const),
      );
}

export function flattenAgentConfigExtensions(def: AgentDefinition): AgentDefinition {
  if (def.extensions === undefined || Object.keys(def.extensions).length === 0) return def;
  const instructions: InlineInstructionsEntry[] = [...instructionListOf(def.instructions)];
  const tools: Record<string, NonNullable<AgentDefinition["tools"]>[string]> = { ...def.tools };
  const dynamicToolNamespaces = new Map<string, string>();
  const skills: Record<string, unknown> = Object.fromEntries(skillEntriesOf(def.skills));
  const hooks: Record<string, HookDefinition<any>> = Object.fromEntries(hookListOf(def.hooks));
  const connections: Record<string, NonNullable<AgentDefinition["connections"]>[string]> = {
    ...def.connections,
  };
  const channels: Record<string, RuntimeChannelInput> = { ...def.channels };
  const schedules: Record<string, NonNullable<AgentDefinition["schedules"]>[string]> = {
    ...def.schedules,
  };
  const subagents: Record<string, InlineSubagentEntry> = { ...def.subagents };

  for (const [namespace, entry] of Object.entries(def.extensions)) {
    if (!isInlineExtensionSpec(entry)) continue;
    const prefix = `${namespace}__`;
    instructions.push(...instructionListOf(entry.instructions));
    for (const [toolName, toolDef] of Object.entries(entry.tools ?? {})) {
      const namespaced = `${prefix}${toolName}`;
      if (isDynamicSentinel(toolDef)) dynamicToolNamespaces.set(namespaced, namespace);
      tools[namespaced] = toolDef;
    }
    for (const [skillName, skillDef] of skillEntriesOf(entry.skills, prefix)) {
      skills[skillName] = skillDef;
    }
    for (const [hookSlug, hookDef] of hookListOf(entry.hooks)) {
      hooks[`${prefix}${hookSlug}`] = hookDef;
    }
    for (const [connName, connDef] of Object.entries(entry.connections ?? {})) {
      connections[`${prefix}${connName}`] = connDef;
    }
    for (const [chName, chDef] of Object.entries(entry.channels ?? {})) {
      channels[`${prefix}${chName}`] = chDef;
    }
    for (const [schedName, schedDef] of Object.entries(entry.schedules ?? {})) {
      schedules[`${prefix}${schedName}`] = schedDef;
    }
    for (const [subName, subDef] of Object.entries(entry.subagents ?? {})) {
      subagents[`${prefix}${subName}`] = subDef;
    }
  }

  return {
    ...def,
    ...(Object.keys(channels).length > 0 && { channels }),
    ...(Object.keys(connections).length > 0 && { connections }),
    ...(Object.keys(hooks).length > 0 && { hooks }),
    ...(instructions.length > 0 && { instructions }),
    ...(Object.keys(schedules).length > 0 && { schedules }),
    ...(Object.keys(skills).length > 0 && { skills: skills as InlineSkillsDefinition }),
    ...(Object.keys(subagents).length > 0 && { subagents }),
    ...(Object.keys(tools).length > 0 && { tools }),
  };
}
