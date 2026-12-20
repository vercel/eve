import type { Approval } from "#approval/definition.js";
import {
  activeAlsContext,
  readActiveContextKey,
  updateActiveVirtualContext,
} from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { SandboxKey } from "#context/keys.js";
import type { SandboxAccess } from "#shared/sandbox-session.js";
import {
  hasStage,
  stackOf,
  type HarnessLayer,
  type HarnessStack,
} from "#definitions/harness/stack.js";
import { approvalsLayer } from "#embed/core-agent.js";
import { defaultCoreHarness } from "#execution/core/default-harness.js";
import { readSubscriptionAccessFromContext } from "#execution/subscriptions/harness.js";
import type { CompiledBundle } from "#execution/session/session-agent-key.js";
import type { ResolvedChannelDefinition } from "#compiler/types.js";
import {
  defineHarness,
  HARNESS_STAGE,
  resolveHarnessMount,
  activeStagesOf,
  stagesOf,
  type HarnessMount,
} from "#shared/harness-definition.js";
import type { CatalogChannel } from "#shared/step-catalog.js";
import { catalogFloorLayerFor } from "#execution/catalog/floor-layer.js";
import { connectionsLayer } from "./connections.js";
import {
  createRuntimeCapabilityHarness,
  createRuntimeDirectoryHarness,
  createRuntimeDirectoryPruneHarness,
} from "./default-runtime-harness.js";
import {
  instructionsLayerFor,
  type StaticInstructionEntry,
} from "#execution/instructions/layer.js";
import {
  readSkillsForPlan,
  skillsLayerFor,
  type SkillsLayerOptions,
  type StaticSkillEntry,
} from "#execution/skills/layer.js";

export type ResolveHarnessModel = Parameters<typeof stackOf>[1];

export interface AgentPlan {
  readonly id?: string;
  readonly nodeId?: string;
  readonly agentApproval?: Approval;
  readonly channels?: readonly CatalogChannel[];
  readonly resolveHostCwd?: () => Promise<string | undefined>;
  readonly sandboxProvider?: string;
  readonly workspaceSpec?: CompiledBundle["turnAgent"]["workspaceSpec"];
  readonly harness?: HarnessMount;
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

export interface AssembledAgentPlan {
  readonly harness: HarnessMount;
  readonly postLayers: readonly HarnessLayer[];
  readonly preLayers: readonly HarnessLayer[];
}

function staticSkillsOptionsOf(plan: AgentPlan): SkillsLayerOptions | undefined {
  if (plan.skills.static !== undefined) {
    return {
      ...(plan.nodeId !== undefined && { nodeId: plan.nodeId }),
      ...(plan.sandboxProvider !== undefined && { sandboxProvider: plan.sandboxProvider }),
      skills: plan.skills.static,
      ...(plan.skills.syncStaticToSandbox !== undefined && {
        syncStaticToSandbox: plan.skills.syncStaticToSandbox,
      }),
    };
  }
  if (plan.skills.staticLayer === undefined) {
    return {
      ...(plan.nodeId !== undefined && { nodeId: plan.nodeId }),
      ...(plan.sandboxProvider !== undefined && { sandboxProvider: plan.sandboxProvider }),
      skills: [],
    };
  }
  return undefined;
}

const WorkspaceHostCwdKey = new ContextKey<string>("eve.step.workspace.hostCwd");
const cachedHostCwdBySandbox = new WeakMap<object, string>();

async function resolveSandboxHostCwd(): Promise<string | undefined> {
  const fromContext = readActiveContextKey(WorkspaceHostCwdKey);
  if (fromContext !== undefined) return fromContext;
  const access = readActiveContextKey(SandboxKey);
  if (access === undefined) return undefined;
  const cached = cachedHostCwdBySandbox.get(access);
  if (cached !== undefined) return cached;
  try {
    const sandbox = await access.get();
    if (sandbox == null) return undefined;
    const cwd = sandbox.resolvePath(".");
    cachedHostCwdBySandbox.set(access, cwd);
    updateActiveVirtualContext(WorkspaceHostCwdKey, () => cwd);
    return cwd;
  } catch {
    return undefined;
  }
}

function planRuntimeOptions(plan: AgentPlan) {
  const staticSkills = staticSkillsOptionsOf(plan);
  const orderedDynamicIds = plan.skills.dynamic.flatMap((layer) =>
    layer.id !== undefined ? [layer.id] : [],
  );
  const readSkills = () =>
    readSkillsForPlan(
      staticSkills !== undefined
        ? { ...staticSkills, orderedDynamicIds }
        : orderedDynamicIds.length > 0
          ? { orderedDynamicIds }
          : undefined,
    );
  const subscriptionConfig = {
    ...(plan.agentApproval !== undefined && { agentApproval: plan.agentApproval }),
    ...(plan.channels !== undefined && {
      channels: plan.channels as readonly ResolvedChannelDefinition[],
    }),
  };
  const readSubscriptions = (overrides?: Parameters<typeof readSubscriptionAccessFromContext>[2]) =>
    readSubscriptionAccessFromContext(subscriptionConfig, activeAlsContext(), overrides);
  const resolveHostCwd =
    plan.resolveHostCwd ?? (plan.sandboxProvider === "host" ? resolveSandboxHostCwd : undefined);
  return {
    hasDynamicSubagents: plan.subagents.length > 0,
    readSkills,
    readSubscriptions,
    ...(resolveHostCwd !== undefined && { resolveHostCwd }),
    ...(plan.sandboxProvider !== undefined && { sandboxProvider: plan.sandboxProvider }),
    trackDynamicTools:
      plan.tools.dynamic.length > 0 || plan.subagents.length > 0 || plan.schedules.length > 0,
    ...(plan.workspaceSpec !== undefined && { workspaceSpec: plan.workspaceSpec }),
  };
}

function authoredFloorLayersOf(plan: AgentPlan): HarnessLayer[] {
  const staticSkillsLayer =
    plan.skills.staticLayer ??
    (plan.skills.static !== undefined ? skillsLayerFor(staticSkillsOptionsOf(plan)) : undefined);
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
  });
}

function planHarnessParts(plan: AgentPlan, options?: { readonly skipTaskTools?: boolean }) {
  const runtimeOptions = planRuntimeOptions(plan);
  const directory = createRuntimeDirectoryHarness(runtimeOptions);
  const directoryPrune = createRuntimeDirectoryPruneHarness(runtimeOptions);
  const capabilities = createRuntimeCapabilityHarness({
    ...runtimeOptions,
    ...(options?.skipTaskTools === true && { skipTaskTools: true }),
  });
  const label = plan.id ?? "agent.ts";
  const mounted = resolveHarnessMount(plan.harness);
  const naked = plan.harnessStack !== undefined ? plan.harnessStack.naked : mounted.replaceDefaults;
  const hasToolsStage =
    plan.harnessStack !== undefined
      ? hasStage(plan.harnessStack, "selectTools")
      : !naked ||
        (mounted.harness !== undefined &&
          (activeStagesOf(mounted.harness) & HARNESS_STAGE.selectTools) !== 0);
  const memoryCompactionLayers: HarnessLayer[] = plan.memory
    .filter((layer) => layer.definition?.compact !== undefined)
    .map(
      (layer) =>
        stackOf([
          {
            harness: defineHarness({ compact: layer.definition!.compact }),
            label: `${layer.label}.compaction`,
          },
        ]).layers[0]!,
    );
  const floorMemory = plan.memory.map((layer) => {
    if (layer.definition?.compact === undefined) return layer;
    const { compact: _moved, ...rest } = layer.definition;
    return stackOf([{ harness: defineHarness(rest), label: layer.label }]).layers[0]!;
  });
  const preLayers = [
    ...(plan.model.parent !== undefined ? [plan.model.parent] : []),
    ...memoryCompactionLayers,
  ];
  const postLayers = [
    catalogFloorForPlan(plan, hasToolsStage),
    ...authoredFloorLayersOf({ ...plan, memory: floorMemory }),
  ];
  return {
    capabilities,
    directory,
    directoryPrune,
    label,
    mounted,
    naked,
    postLayers,
    preLayers,
  };
}

export function assembleAgentPlanLayers(
  plan: AgentPlan,
  options?: { readonly skipTaskTools?: boolean },
): AssembledAgentPlan {
  const { capabilities, directory, directoryPrune, mounted, naked, postLayers, preLayers } =
    planHarnessParts(plan, options);
  const harness: HarnessMount = naked
    ? mounted.harness !== undefined
      ? { replace: mounted.harness }
      : false
    : defineHarness({
        use: [
          directoryPrune,
          ...(mounted.harness !== undefined ? [mounted.harness] : []),
          directory,
          capabilities,
        ],
      });
  const finalPreLayers =
    !naked && preLayers.some((l) => l.label === "compiled-disabled-tools")
      ? [...stackOf([{ harness: directoryPrune, label: "directory-prune" }]).layers, ...preLayers]
      : preLayers;
  return { harness, postLayers, preLayers: finalPreLayers };
}

export function buildAgentStack(plan: AgentPlan): HarnessStack {
  const { capabilities, directory, directoryPrune, label, mounted, postLayers, preLayers } =
    planHarnessParts(plan);
  const policyStack =
    plan.harnessStack ??
    stackOf(
      [
        { harness: directoryPrune, implicit: true, label: "eve.directory.prune" },
        ...(mounted.harness !== undefined ? [{ harness: mounted.harness, label }] : []),
        { harness: directory, implicit: true, label: "eve.directory" },
        {
          harness: defineHarness({
            use: [capabilities, defaultCoreHarness],
          }),
          implicit: true,
          label: "eve",
        },
      ],
      plan.resolveHarnessModel,
      { replaceDefaults: mounted.replaceDefaults },
    );
  const [catalogFloor, ...authoredFloor] = postLayers;
  const layers: HarnessLayer[] = [
    ...preLayers,
    ...policyStack.layers,
    ...(catalogFloor !== undefined ? [catalogFloor] : []),
    approvalsLayer,
    ...authoredFloor,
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
