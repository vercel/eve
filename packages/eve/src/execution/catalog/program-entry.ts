import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import {
  SEARCH_TOOL_NAME,
  SKILL_TOOL_NAME,
  STOP_SUBSCRIPTION_TOOL,
  SUBSCRIBE_TOOL,
} from "#protocol/catalog-tools.js";
import { eveNamespaceReservation } from "#protocol/runtime-tools.js";
import { closestNames } from "./rank.js";
import type { CatalogSkill } from "#execution/catalog/skills.js";
import { programCallKind } from "#execution/code-mode/program-calls.js";

export interface ProgramCallable {
  readonly deferred: ReadonlyMap<string, HarnessToolDefinition>;
  readonly get: (name: string) => HarnessToolDefinition | undefined;
  readonly skills: ReadonlyMap<string, CatalogSkill>;
}

export function programEntry(
  callable: ProgramCallable,
  name: string,
): { readonly entry: HarnessToolDefinition } | { readonly issue: string } {
  if (name === SEARCH_TOOL_NAME) {
    return { issue: `"${name}" can't be called from a program; use search({ query }).` };
  }
  const direct = { issue: `"${name}" is in your tool list; call it directly.` };
  if (name === SUBSCRIBE_TOOL || name === STOP_SUBSCRIPTION_TOOL) {
    const entry = callable.get(name);
    return entry?.frameworkTool && entry.rootOnly && entry.execute ? { entry } : direct;
  }
  if (eveNamespaceReservation(name) !== undefined) return direct;
  const entry = callable.get(name);
  if (entry === undefined) {
    return { issue: unknownEntryMessage(name, callable, "search({ query })") };
  }
  if (!callableByName(entry)) return direct;
  if (entry.endsTurn !== undefined && entry.endsTurn !== false) {
    return { issue: `"${name}" ends your turn, so a program can't call it; call it directly.` };
  }
  const kind = programCallKind(entry);
  if (kind === "serve") {
    return {
      issue: `"${name}" keeps a task open between calls, which a program can't hold; call it directly.`,
    };
  }
  if (kind === "program") {
    return {
      issue: `"${name}" runs a workflow program, which a program can't nest. Call tools or agents directly from this program, or call "${name}" directly.`,
    };
  }
  return { entry };
}

const BUILTIN_DURABLE_TOOL = Symbol.for("eve:builtin-durable-tool");
const CORE_SUBAGENT_TOOL = Symbol.for("eve:core-subagent-tool");

export function callableByName(definition: HarnessToolDefinition): boolean {
  return (
    definition.deferred === true ||
    (eveNamespaceReservation(definition.name) === undefined &&
      (definition.execute !== undefined ||
        definition.workflowId !== undefined ||
        definition.workflowProgram !== undefined ||
        Reflect.get(definition, BUILTIN_DURABLE_TOOL) === true ||
        Reflect.get(definition, CORE_SUBAGENT_TOOL) === true))
  );
}

export function unknownEntryMessage(
  name: string,
  callable: ProgramCallable,
  search: string = SEARCH_TOOL_NAME,
): string {
  if (callable.skills.has(name)) {
    return `"${name}" is a skill; load it with ${SKILL_TOOL_NAME}({ name: "${name}" }).`;
  }
  const candidates = [...callable.deferred.values()].map(({ description, name }) => ({
    description,
    name,
  }));
  const suggestions = closestNames(name, candidates);
  const hint =
    suggestions.length > 0
      ? ` Closest tools: ${suggestions.join(", ")}.`
      : ` Find tools with ${search}.`;
  return `No tool named "${name}".${hint}`;
}
