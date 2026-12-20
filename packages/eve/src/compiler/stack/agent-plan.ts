import type { Approval } from "#approval/definition.js";
import type { SandboxAccess } from "#shared/sandbox-session.js";
import {
  hasStage,
  stackOf,
  type HarnessLayer,
  type HarnessStack,
} from "#definitions/harness/stack.js";
import { approvalsLayer } from "#embed/core-agent.js";
import type { CompiledBundle } from "#runtime/sessions/session-agent-key.js";
import { defineHarness, stagesOf, type Harness } from "#shared/harness-definition.js";
import type { CatalogChannel } from "#shared/step-catalog.js";
import { defaultCoreHarness } from "#execution/core/default-harness.js";
import { catalogFloorLayerFor } from "./catalog.js";
import { connectionsLayer } from "./connections.js";
import {
  createRuntimeCapabilityHarness,
  createRuntimeDirectoryHarness,
} from "./default-runtime-harness.js";
import { instructionsLayerFor, type StaticInstructionEntry } from "./instructions.js";
import { skillsLayerFor, type StaticSkillEntry } from "./skills.js";

export type ResolveHarnessModel = Parameters<typeof stackOf>[1];

export interface AgentPlan {
  readonly id?: string;
  readonly nodeId?: string;
  readonly agentApproval?: Approval;
  readonly channels?: readonly CatalogChannel[];
  readonly sandboxProvider?: string;
  readonly workspaceSpec?: CompiledBundle["turnAgent"]["workspaceSpec"];
  readonly harness?: Harness;
  readonly harnessStack?: HarnessStack;
  readonly resolveHarnessModel?: ResolveHarnessModel;
  readonly model: {
    readonly parent?: HarnessLayer;
    readonly layers: readonly HarnessLayer[];
  };
  readonly instructions: {
    readonly static?: readonly StaticInstructionEntry[];
    readonly staticLayer?: HarnessLayer;
    readonly dynamic: readonly HarnessLayer[];
  };
  readonly skills: {
    readonly static?: readonly StaticSkillEntry[];
    readonly staticLayer?: HarnessLayer;
    readonly dynamic: readonly HarnessLayer[];
    readonly syncStaticToSandbox?: (access: SandboxAccess) => ReadonlySet<string>;
  };
  readonly tools: {
    readonly staticLayer?: HarnessLayer;
    readonly dynamic: readonly HarnessLayer[];
  };
  readonly connections: {
    readonly hasAny?: boolean;
    readonly dynamic: readonly HarnessLayer[];
  };
  readonly memory: readonly HarnessLayer[];
  readonly schedules: readonly HarnessLayer[];
  readonly subagents: readonly HarnessLayer[];
  readonly hooks: readonly HarnessLayer[];
}

function planRuntimeOptions(plan: AgentPlan) {
  return {
    hasDynamicSubagents: plan.subagents.length > 0,
    trackDynamicTools:
      plan.tools.dynamic.length > 0 || plan.subagents.length > 0 || plan.schedules.length > 0,
  };
}

function authoredFloorLayersOf(plan: AgentPlan): HarnessLayer[] {
  const staticSkillsLayer =
    plan.skills.staticLayer ??
    (plan.skills.static !== undefined
      ? skillsLayerFor({
          ...(plan.nodeId !== undefined && { nodeId: plan.nodeId }),
          ...(plan.sandboxProvider !== undefined && { sandboxProvider: plan.sandboxProvider }),
          skills: plan.skills.static,
          ...(plan.skills.syncStaticToSandbox !== undefined && {
            syncStaticToSandbox: plan.skills.syncStaticToSandbox,
          }),
        })
      : undefined);
  const staticInstructionsLayer =
    plan.instructions.staticLayer ??
    (plan.instructions.static !== undefined
      ? instructionsLayerFor(plan.instructions.static)
      : undefined);

  return [
    ...(staticSkillsLayer !== undefined ? [staticSkillsLayer] : []),
    ...[...plan.skills.dynamic].reverse(),
    ...(plan.connections.hasAny ? [connectionsLayer] : []),
    ...[...plan.schedules].reverse(),
    ...[...plan.tools.dynamic].reverse(),
    ...[...plan.memory].reverse(),
    ...[...plan.subagents].reverse(),
    ...(plan.tools.staticLayer !== undefined ? [plan.tools.staticLayer] : []),
    ...[...plan.connections.dynamic].reverse(),
    ...[...plan.instructions.dynamic].reverse(),
    ...(staticInstructionsLayer !== undefined ? [staticInstructionsLayer] : []),
    ...[...plan.model.layers].reverse(),
    ...[...plan.hooks].reverse(),
  ];
}

function catalogFloorForPlan(plan: AgentPlan, defer: boolean): HarnessLayer {
  return catalogFloorLayerFor({
    ...(plan.agentApproval !== undefined && { agentApproval: plan.agentApproval }),
    ...(plan.channels !== undefined && { channels: plan.channels }),
    defer,
    ...(plan.sandboxProvider !== undefined && { sandboxProvider: plan.sandboxProvider }),
    ...(plan.workspaceSpec !== undefined && { workspaceSpec: plan.workspaceSpec }),
  });
}

export function buildAgentStack(plan: AgentPlan): HarnessStack {
  const runtimeOptions = planRuntimeOptions(plan);
  const policyStack =
    plan.harnessStack ??
    stackOf(
      [
        {
          harness: createRuntimeDirectoryHarness(runtimeOptions),
          implicit: true,
          label: "eve.directory",
        },
        ...(plan.harness !== undefined
          ? [{ harness: plan.harness, label: plan.id ?? "agent.ts" }]
          : []),
        {
          harness: defineHarness({
            use: [createRuntimeCapabilityHarness(runtimeOptions), defaultCoreHarness],
          }),
          implicit: true,
          label: "eve",
        },
      ],
      plan.resolveHarnessModel,
    );
  const catalogFloor = catalogFloorForPlan(plan, hasStage(policyStack, "tools"));
  const layers: HarnessLayer[] = [
    ...(plan.model.parent !== undefined ? [plan.model.parent] : []),
    ...policyStack.layers,
    catalogFloor,
    approvalsLayer,
    ...authoredFloorLayersOf(plan),
  ];
  let activeStages = policyStack.activeStages;
  for (const layer of layers) {
    if (layer.definition !== undefined) activeStages |= stagesOf(layer.definition);
  }
  return {
    activeStages,
    layers,
    naked: policyStack.naked,
  };
}

export interface PlanCoreAgentLayers {
  readonly harness: Harness;
  readonly postLayers: readonly HarnessLayer[];
  readonly preLayers: readonly HarnessLayer[];
}

export function planToCoreAgentLayers(plan: AgentPlan): PlanCoreAgentLayers {
  const runtimeOptions = planRuntimeOptions(plan);
  const directory = createRuntimeDirectoryHarness(runtimeOptions);
  const capabilities = createRuntimeCapabilityHarness(runtimeOptions);
  const label = plan.id ?? "agent";
  const userProbe =
    plan.harness === undefined
      ? undefined
      : stackOf([{ harness: plan.harness, label }], plan.resolveHarnessModel);
  const harness =
    plan.harness === undefined
      ? defineHarness({ use: [directory, capabilities] })
      : userProbe?.naked === true
        ? plan.harness
        : defineHarness({ use: [directory, plan.harness, capabilities] });
  const effectiveStack = stackOf([{ harness, label }], plan.resolveHarnessModel);
  const catalogFloor = catalogFloorForPlan(plan, hasStage(effectiveStack, "tools"));
  return {
    harness,
    postLayers: [catalogFloor, ...authoredFloorLayersOf(plan)],
    preLayers: plan.model.parent !== undefined ? [plan.model.parent] : [],
  };
}
