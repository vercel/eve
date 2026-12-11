import "#runtime/register-eve-host.js";
import { defaultEveHarness } from "#execution/core/default-harness.js";
import { stackOf, type HarnessLayer, type HarnessStack } from "#definitions/harness/stack.js";
import type { CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";
import {
  declared,
  type ResolvedMemoryDefinition,
  type ResolvedScheduleCollection,
} from "#runtime/types.js";
import { defineHarness } from "#shared/harness-definition.js";
import { scheduleCollectionToolSlot } from "#shared/schedule-collection-tools.js";
import {
  buildAgentStack,
  loadDynamicModelLayer,
  resolveEveDynamicModel,
  staticModelLayer,
  type AgentLayers,
} from "./compiled-stack.js";
import { connectionLayer } from "./connections.js";
import { hookLayer } from "./hooks.js";
import { dynamicInstructionsLayer } from "./instructions.js";
import { skillLayer } from "./skills.js";
import { subagentLayer } from "./subagents.js";
import { toolLayer, toolsLayer } from "./tools.js";

export interface MemoryLayerFactories {
  readonly memoryLayer: (memory: ResolvedMemoryDefinition) => HarnessLayer;
  readonly memoryToolsLayer: (memory: ResolvedMemoryDefinition) => HarnessLayer;
}

export async function buildCompiledAgentHarness(
  bundle: CompiledBundle,
  memory: MemoryLayerFactories,
): Promise<HarnessStack> {
  return buildAgentStack(await agentContentsOf(bundle, memory));
}

export async function agentContentsOf(
  bundle: CompiledBundle,
  memory: MemoryLayerFactories,
): Promise<AgentLayers> {
  const agent = bundle.resolvedAgent;
  const model = await loadDynamicModelLayer(bundle);
  const staticModel = staticModelLayer(bundle);
  const compaction = agent.config?.experimental?.compaction;
  const harness = stackOf(
    [
      ...(compaction === undefined
        ? []
        : [
            {
              harness: defineHarness({ compact: compaction }),
              label: agent.config?.source?.logicalPath ?? "agent.ts",
            },
          ]),
      { harness: defaultEveHarness, label: "eve" },
    ],
    (result) => resolveEveDynamicModel(result, bundle),
  );
  return {
    connections: declared(agent, "connection").map(connectionLayer),
    harness,
    files: {
      dynamicSubagents: bundle.subagentRegistry.dynamicResolvers.map(subagentLayer),
      hooks: declared(agent, "hook").map(hookLayer),
      memory: [
        ...declared(agent, "memory").map(memory.memoryLayer),
        ...declared(agent, "memory")
          .filter((entry) => entry.offersTools === true)
          .map(memory.memoryToolsLayer),
      ],
      scheduleTools: scheduleToolsLayers(
        declared(agent, "schedules").filter((collection) => collection.offersTools === true),
      ),
    },
    instructions: declared(agent, "instructions").map(dynamicInstructionsLayer),
    model: [staticModel, model].filter((layer) => layer !== undefined),
    skills: declared(agent, "skill").map(skillLayer),
    tools: declared(agent, "tool").map(toolLayer),
  };
}

function scheduleToolsLayers(
  collections: readonly ResolvedScheduleCollection[],
): readonly HarnessLayer[] {
  const scoped = new Map<string, ResolvedScheduleCollection[]>();
  const layers: HarnessLayer[] = [];
  for (const collection of collections) {
    const slug = scheduleCollectionToolSlot(collection);
    const source = { logicalPath: `tools/${slug}.ts`, slug };
    if (collection.namedScope === undefined) {
      layers.push(
        toolsLayer(source, async () => {
          const { scheduleCollectionTools } = await import("#schedules/tools/collection.js");
          return scheduleCollectionTools(collection.definition, collection.name);
        }),
      );
      continue;
    }
    const scopes = scoped.get(slug);
    if (scopes !== undefined) {
      scopes.push(collection);
      continue;
    }
    const opened = [collection];
    scoped.set(slug, opened);
    layers.push(
      toolsLayer(source, async () => {
        const { scheduleScopesTools } = await import("#schedules/tools/collection.js");
        return scheduleScopesTools(
          opened.map((scope) => ({
            collection: scope.name,
            definition: scope.definition,
            scope: scope.namedScope!.name,
            description: scope.namedScope!.description,
          })),
          slug,
        );
      }),
    );
  }
  return layers;
}
