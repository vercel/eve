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
  RuntimeAgentDefinition,
  RuntimeChannelInput,
} from "./types.js";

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
  return prefix === "" ? raw : raw.map(([name, entry]) => [`${prefix}${name}`, entry] as const);
}

const MOUNTED_EXTENSION = Symbol.for("eve.mounted-extension");

function isInlineExtensionSpec(entry: InlineExtensionEntry): entry is InlineExtensionSpec {
  return (
    typeof entry === "object" &&
    entry !== null &&
    Reflect.get(entry, MOUNTED_EXTENSION) !== true &&
    !("schema" in entry && "config" in entry)
  );
}

export function flattenAgentConfigExtensions(def: RuntimeAgentDefinition): RuntimeAgentDefinition {
  if (def.extensions === undefined || Object.keys(def.extensions).length === 0) return def;
  const { extensions, ...rest } = def;
  const instructions: Record<string, InlineInstructionsEntry> = {};
  const baseInstructions = instructionEntriesOf(def.instructions);
  baseInstructions.forEach(([slot, entry], i) => {
    instructions[slot ?? (baseInstructions.length === 1 ? "instructions" : `instructions_${i}`)] =
      entry;
  });
  const tools: Record<string, NonNullable<RuntimeAgentDefinition["tools"]>[string]> = {
    ...def.tools,
  };
  const skills: Record<string, unknown> = Object.fromEntries(skillEntriesOf(def.skills));
  const hooks: Record<string, HookDefinition<any>> = Object.fromEntries(hookListOf(def.hooks));
  const connections: Record<string, NonNullable<RuntimeAgentDefinition["connections"]>[string]> = {
    ...def.connections,
  };
  const channels: Record<string, RuntimeChannelInput> = { ...def.channels };
  const schedules: Record<string, NonNullable<RuntimeAgentDefinition["schedules"]>[string]> = {
    ...def.schedules,
  };
  const subagents: Record<string, InlineSubagentEntry> = { ...def.subagents };

  for (const [namespace, entry] of Object.entries(extensions)) {
    if (!isInlineExtensionSpec(entry)) continue;
    const prefix = `${namespace}__`;
    const extInstrs = instructionEntriesOf(entry.instructions);
    extInstrs.forEach(([slot, val], i) => {
      const k = `${prefix}${slot ?? (extInstrs.length === 1 ? "instructions" : `instructions_${i}`)}`;
      if (!(k in instructions)) instructions[k] = val;
    });
    const addPrefixed = <T>(target: Record<string, T>, src?: Readonly<Record<string, T>>) => {
      for (const [k, v] of Object.entries(src ?? {})) {
        const nk = `${prefix}${k}`;
        if (!(nk in target)) target[nk] = v;
      }
    };
    addPrefixed(tools, entry.tools);
    for (const [k, v] of skillEntriesOf(entry.skills, prefix)) {
      if (!(k in skills)) skills[k] = v;
    }
    for (const [k, v] of hookListOf(entry.hooks)) {
      const nk = `${prefix}${k}`;
      if (!(nk in hooks)) hooks[nk] = v;
    }
    addPrefixed(connections, entry.connections);
    addPrefixed(channels, entry.channels);
    addPrefixed(schedules, entry.schedules);
    addPrefixed(subagents, entry.subagents);
  }

  return {
    ...rest,
    ...(Object.keys(channels).length > 0 && { channels }),
    ...(Object.keys(connections).length > 0 && { connections }),
    ...(Object.keys(hooks).length > 0 && { hooks }),
    ...(Object.keys(instructions).length > 0 && { instructions }),
    ...(Object.keys(schedules).length > 0 && { schedules }),
    ...(Object.keys(skills).length > 0 && { skills: skills as InlineSkillsDefinition }),
    ...(Object.keys(subagents).length > 0 && { subagents }),
    ...(Object.keys(tools).length > 0 && { tools }),
  };
}
