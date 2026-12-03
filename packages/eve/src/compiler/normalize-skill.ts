import type { CompiledDefinition, CompiledSkillDefinition } from "#compiler/manifest.js";
import {
  dynamicDefinition,
  loadModuleBackedDefinition,
  requireModuleBackedDefinitionLoadOptions,
  type SourceDefinitionCompileOptions,
} from "#compiler/normalize-helpers.js";
import { stripLogicalPathExtension } from "#discover/filesystem.js";
import type { SkillSourceRef } from "#discover/manifest.js";
import { normalizeSkillDefinition } from "#internal/authored-definition/core.js";
import { eveNamespaceReservation } from "#protocol/runtime-tools.js";

type CompiledSkillEntry =
  | { readonly kind: "skill"; readonly definition: CompiledSkillDefinition }
  | { readonly kind: "dynamic"; readonly definition: CompiledDefinition };

export function assertSkillNameAvailable(skill: {
  readonly logicalPath: string;
  readonly name: string;
}): void {
  const reservation = eveNamespaceReservation(skill.name);
  if (reservation !== undefined) {
    throw new Error(
      `Skill "${skill.logicalPath}" uses the reserved name "${skill.name}". Rename its path; ${reservation}.`,
    );
  }
}

export async function compileSkillSource(
  _agentRoot: string,
  source: SkillSourceRef,
  options: SourceDefinitionCompileOptions,
): Promise<CompiledSkillEntry> {
  if (source.sourceKind === "skill-package") {
    return {
      definition: {
        assetsPath: source.assetsPath,
        content: source.content,
        deferred: source.deferred,
        description: source.description,
        license: source.license,
        logicalPath: source.logicalPath,
        metadata: source.metadata === undefined ? undefined : { ...source.metadata },
        name: source.name,
        owner: options.owner,
        referencesPath: source.referencesPath,
        rootPath: source.rootPath,
        scriptsPath: source.scriptsPath,
        skillFilePath: source.skillFilePath,
        skillId: source.skillId,
        sourceId: source.sourceId,
        sourceKind: "skill-package",
      },
      kind: "skill",
    };
  }

  const name = stripLogicalPathExtension(source.logicalPath).replace(/^skills\//, "");
  let raw: unknown;
  let message: string;
  if (source.sourceKind === "markdown") {
    raw = source.definition;
    message = `Expected the compiled skill definition at "${source.logicalPath}" to match the public eve shape.`;
  } else {
    const loadOptions = requireModuleBackedDefinitionLoadOptions(options, source.logicalPath);
    raw = await loadModuleBackedDefinition({ ...loadOptions, kind: "skill", source });
    const dynamic = dynamicDefinition("skill", source, raw, name);
    if (dynamic !== undefined) return { definition: dynamic, kind: "dynamic" };
    message = `Expected the skill export "${source.exportName ?? "default"}" from "${source.logicalPath}" to match the public eve shape.`;
  }

  const def = normalizeSkillDefinition(raw, message);
  const base = {
    content: def.content,
    deferred: def.deferred,
    description: def.description,
    files: def.files,
    license: def.license,
    logicalPath: source.logicalPath,
    metadata: def.metadata === undefined ? undefined : { ...def.metadata },
    name,
    sourceId: source.sourceId,
  };
  return {
    definition:
      source.sourceKind === "markdown"
        ? { ...base, owner: options.owner, sourceKind: "markdown" }
        : { ...base, sourceKind: "module" },
    kind: "skill",
  };
}
