import type { ResolveHarnessModel } from "#definitions/harness/model-stage.js";
import type { HarnessLayer, HarnessStack, Section, ToolEntry } from "#definitions/harness/stack.js";
import { coreToolDefinition } from "#definitions/harness/tool-definition.js";
import { registrationOf } from "#execution/core/tool-registration.js";
import * as HD from "#shared/harness-definition.js";
import { definedFields } from "#shared/objects.js";
import type { WebSearchToolDefinition } from "#shared/web-search.js";
import type { ToolDefinition } from "#tools/definition.js";

export const SECTION_ORDER = {
  approvals: 300,
  dynamicInstructions: 100,
  instructions: 10,
  skills: 40,
  workspace: 20,
} as const;

export const section = (
  key: string,
  text: string,
  options: {
    readonly cacheControl?: true;
    readonly order: number;
    readonly part?: Section["part"];
    readonly staticPrefix?: true;
  },
): Section => ({
  ...(options.cacheControl === true && { cacheControl: true }),
  key,
  order: options.order,
  part: options.part ?? "base",
  ...(options.staticPrefix === true && { staticPrefix: true }),
  text,
});

function publicLayer(
  definition: HD.HarnessDefinition,
  label: string,
  index: number,
  resolveModel?: ResolveHarnessModel,
): HarnessLayer {
  const staticTools =
    definition.tools === undefined
      ? undefined
      : new Map<string, ToolEntry>(
          Object.entries(definition.tools).flatMap(([name, def]) => {
            if (def === undefined) return [];
            const reg = registrationOf(def as object);
            return [
              [
                name,
                definedFields<ToolEntry>({
                  definition: coreToolDefinition(
                    name,
                    def as ToolDefinition<any, any> | WebSearchToolDefinition,
                  ),
                  route: reg?.kind === "route" ? reg.route : undefined,
                  source: label,
                }),
              ] as const,
            ];
          }),
        );
  return definedFields<HarnessLayer>({
    definition,
    id: `harness:${label}:${index}`,
    label,
    resolveHarnessModel: resolveModel,
    staticTools,
  });
}

export function stackOf(
  entries: readonly {
    readonly harness: HD.Harness;
    readonly implicit?: true;
    readonly label: string;
  }[],
  resolveModel?: ResolveHarnessModel,
  options?: { readonly replaceDefaults?: boolean },
): HarnessStack {
  const replaceDefaults = options?.replaceDefaults === true;
  const resolved: { readonly definition: HD.HarnessDefinition; readonly label: string }[] = [];
  let activeStages = 0;
  for (const { harness, implicit, label } of entries) {
    if (implicit === true && replaceDefaults) continue;
    HD.visitHarnessLayers(harness.layers, (definition) => {
      const stages = HD.stagesOf(definition);
      if (stages !== 0) {
        resolved.push({ definition, label });
        activeStages |= stages;
      }
    });
  }
  return {
    activeStages,
    layers: resolved.map(({ definition, label }, i) =>
      publicLayer(definition, label, resolved.length - 1 - i, resolveModel),
    ),
    naked: replaceDefaults,
  };
}
