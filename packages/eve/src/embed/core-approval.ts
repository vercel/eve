import type { Approval } from "#approval/definition.js";
import { section, SECTION_ORDER, stackOf, type HarnessLayer } from "#definitions/harness/stack.js";
import { assembleCoreAgent, type CoreAgent, type CoreAgentInput } from "#embed/bare-core-agent.js";
import { subagentToolsHarness } from "#embed/subagents-harness.js";
import { defaultHitlHandlers } from "#execution/hitl/intake.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { pendingApprovalsNote } from "#harness/hitl/approval-prompt.js";
import { resolveHarnessMount } from "#shared/harness-definition.js";

export const approvalsLayer: HarnessLayer = {
  id: "eve.approvals",
  label: "pending approval notes",
  resolveSystem: async (run, below) => {
    const existing = await below();
    const view = run.where.call === undefined ? undefined : run.where.step?.view?.();
    const note = view === undefined ? undefined : pendingApprovalsNote(view);
    return note === undefined
      ? existing
      : [
          ...existing,
          section("eve.approvals", note, { order: SECTION_ORDER.approvals, part: "own" }),
        ];
  },
};

function coreAgentApprovalLayer(approval: Approval): HarnessLayer {
  return {
    id: "eve.agent-approval",
    label: "agent approval",
    resolveTools: async (_run, below) => ({
      ...(await below()),
      agentApproval: approval,
      catalog: undefined,
    }),
  };
}

export function assembleApprovalCoreAgent(
  input: CoreAgentInput,
  defaults?: Pick<
    NonNullable<Parameters<typeof assembleCoreAgent>[1]>,
    "extraBaseLayers" | "implicitHarness"
  >,
): CoreAgent {
  const compiledToolNames = new Set<string>();
  const { harness: mountedHarness } = resolveHarnessMount(input.harness);
  const mountedLayers =
    mountedHarness !== undefined
      ? stackOf([{ harness: mountedHarness, label: "eve.harness" }]).layers
      : [];
  for (const layer of [...(input.preLayers ?? []), ...(input.postLayers ?? []), ...mountedLayers]) {
    for (const name of layer.staticTools?.keys() ?? []) {
      compiledToolNames.add(name);
    }
  }
  const subagentLayers =
    input.subagents !== undefined && Object.keys(input.subagents).length > 0
      ? stackOf([
          {
            harness: subagentToolsHarness(
              input.subagents,
              undefined,
              compiledToolNames.size > 0 ? compiledToolNames : undefined,
            ),
            label: "eve.subagents",
          },
        ]).layers
      : [];
  const extraLayers = [...subagentLayers, ...(defaults?.extraBaseLayers ?? [])];
  const core = assembleCoreAgent(input, {
    ...defaults,
    approvalLayer: coreAgentApprovalLayer,
    extraBaseLayers: [approvalsLayer, ...extraLayers],
    hitl: defaultHitlHandlers,
  });
  const tools = core.tools as Map<string, HarnessToolDefinition>;
  for (const layer of extraLayers) {
    for (const [name, entry] of layer.staticTools ?? []) {
      if (!tools.has(name)) tools.set(name, entry.definition);
    }
  }
  return core;
}
