import { coreToolDefinition } from "#definitions/harness/context.js";
import { withAgentApprovalOnEntries } from "#approval/agent.js";
import type { ApprovalPolicy } from "#approval/definition.js";
import { section, SECTION_ORDER, type HarnessLayer } from "#definitions/harness/stack.js";
import { assembleCoreAgent, type CoreAgent, type CoreAgentInput } from "#embed/bare-core-agent.js";
import { defaultToolsExcluding, resolveSubagentTools } from "#embed/default-tools.js";
import { defaultEveHarness } from "#execution/core/default-harness.js";
import { pendingApprovalsNote } from "#harness/hitl/approval-prompt.js";

export {
  bindCoreAgentStepLifecycle,
  composeModelResolver,
  CORE_SUBAGENT_TOOL_NAME,
  CORE_TASK_CANCEL_TOOL_NAME,
  CORE_TASK_WAIT_TOOL_NAME,
  coreAgentStepLifecycleOf,
  createBareCoreAgent,
  defineTool,
  type BareCoreAgentInput,
  type CoreAgent,
  type CoreAgentInput,
  type CoreModelResolver,
  type CoreSubagentDefinition,
} from "#embed/bare-core-agent.js";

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

function coreAgentApprovalLayer(approval: ApprovalPolicy): HarnessLayer {
  return {
    id: "eve.agent-approval",
    label: "agent approval",
    resolveTools: async (_run, below) => {
      const lower = await below();
      const raw = new Map(
        Array.from(lower.entries, ([toolName, entry]) => [toolName, entry.definition] as const),
      );
      const wrapped = withAgentApprovalOnEntries(raw, approval);
      const entries = new Map(
        Array.from(lower.entries, ([toolName, entry]) => [
          toolName,
          { ...entry, definition: wrapped.get(toolName) ?? entry.definition },
        ]),
      );
      return { ...lower, agentApproval: approval, catalog: undefined, entries };
    },
  };
}

export function createCoreAgent(input: CoreAgentInput): CoreAgent {
  return assembleCoreAgent(input, {
    approvalLayer: coreAgentApprovalLayer,
    extraBaseLayers: [approvalsLayer],
    applyDefaults({ harnessProvidedToolNames, id, toolMap }) {
      if (input.defaultTools !== false) {
        const excluded = new Set([...toolMap.keys(), ...harnessProvidedToolNames]);
        for (const [name, def] of defaultToolsExcluding(excluded)) {
          toolMap.set(name, coreToolDefinition(name, def));
        }
      }
      for (const [name, def] of resolveSubagentTools(id, input.subagents, toolMap)) {
        toolMap.set(name, coreToolDefinition(name, def));
      }
    },
    implicitHarness: defaultEveHarness,
  });
}
