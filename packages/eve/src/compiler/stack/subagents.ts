import type { ModelMessage } from "ai";
import { isRemoteAgentDefinition } from "#compiler/normalize-subagent.js";
import { assertNotConnectionOwned } from "#shared/connection-ownership.js";
import type { ContextContainer } from "#context/container.js";
import type { ContextReader } from "#context/key.js";
import type { DurableDynamicSubagentSelection } from "#execution/agent-sessions/target.js";
import { createPreparedWorkflowToolHarnessDefinition } from "#execution/tools/workflow/harness-definition.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { appliedSession } from "#harness/session-machine/current.js";
import type { HarnessSession } from "#harness/types.js";
import { eveNamespaceReservation } from "#protocol/runtime-tools.js";
import {
  compiledBundleOf,
  requireCompiledBundle,
  type CompiledBundle,
} from "#runtime/sessions/session-agent-key.js";
import { normalizeDynamicSubagentAgentConfig } from "#runtime/subagents/dynamic-agent-config.js";
import {
  normalizeDynamicRemoteAgent,
  type RemoteAgentCredentials,
} from "#runtime/subagents/dynamic-remote-agent-config.js";
import {
  createPreparedRuntimeSubagentTool,
  type ResolvedDynamicSubagentResolver,
} from "#runtime/subagents/registry.js";
import type { AgentToolExposure, RuntimeModelReference } from "#shared/agent-definition.js";
import { parseJsonValue, type JsonValue } from "#shared/json.js";
import {
  authoredEvaluate,
  dynamicLayer,
  entryVersions,
  mergeToolEntries,
  sessionConnectionNames,
  slotsOf,
} from "#definitions/cached-slot.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import { bindingOf } from "#definitions/remote.js";

type Selection = Exclude<DurableDynamicSubagentSelection, null>;

const TRACKED_SUBAGENT_RESULT = Symbol("eve.tracked-subagent-result");
interface TrackedSubagentResult {
  readonly [TRACKED_SUBAGENT_RESULT]: true;
  readonly messages: readonly ModelMessage[];
  readonly raw: unknown;
}

function isTrackedSubagentResult(value: unknown): value is TrackedSubagentResult {
  return typeof value === "object" && value !== null && TRACKED_SUBAGENT_RESULT in value;
}

export interface SubagentNodeInfo {
  readonly modelMetadata: CompiledBundle["modelMetadata"];
  readonly nodeId?: string;
  readonly parentModel?: RuntimeModelReference;
  readonly staticToolNames?: ReadonlySet<string>;
}

export function subagentLayerFor(
  resolver: ResolvedDynamicSubagentResolver,
  node?: SubagentNodeInfo,
): HarnessLayer {
  const id = `subagent:${resolver.nodeId}`;
  const evaluate = authoredEvaluate(resolver.evaluate);
  return dynamicLayer(
    { id, label: resolver.logicalPath },
    async (evaluation) => {
      let messages: readonly ModelMessage[] | undefined;
      const tracked = Object.defineProperties(
        {},
        {
          ...Object.getOwnPropertyDescriptors(evaluation),
          messages: {
            configurable: true,
            enumerable: true,
            value: async () => (messages = await evaluation.messages()),
          },
        },
      ) as typeof evaluation;
      const raw = await evaluate(tracked);
      if (messages === undefined || raw === null || raw === undefined) return raw;
      return { [TRACKED_SUBAGENT_RESULT]: true, messages, raw } satisfies TrackedSubagentResult;
    },
    {
      finalize: async (evaluated, ctx) => {
        const messages = isTrackedSubagentResult(evaluated) ? evaluated.messages : undefined;
        const result = isTrackedSubagentResult(evaluated) ? evaluated.raw : evaluated;
        if (result === null || result === undefined) return null;
        const { credentials, selection } = await selectionOf(ctx, resolver, result, node);
        const finalSelection =
          messages !== undefined &&
          selection.kind === "subagent" &&
          selection.agentConfig.experimental?.harness !== undefined &&
          selection.agentConfig.experimental.harness !== false &&
          selection.agentConfig.experimental.harness.kind === "resolver"
            ? {
                ...selection,
                agentConfig: {
                  ...selection.agentConfig,
                  experimental: {
                    ...selection.agentConfig.experimental,
                    harness: {
                      ...selection.agentConfig.experimental.harness,
                      needsMessages: true as const,
                    },
                  },
                },
              }
            : selection;
        const value = parseJsonValue(JSON.parse(JSON.stringify(finalSelection)));
        if (credentials !== undefined) return { live: credentials, value };
        return messages !== undefined && finalSelection !== selection
          ? { live: messages, value }
          : { value };
      },
      tools: (lower, kept, run) => {
        const tool = subagentTool(run.container, id, kept?.value ?? null);
        return tool === undefined
          ? lower
          : {
              ...lower,
              entries: mergeToolEntries(
                lower.entries,
                new Map([[tool.name, { definition: tool, source: id }]]),
              ),
            };
      },
    },
  );
}

export function readDynamicSubagentSelections(
  ctx: ContextReader,
  options?: { readonly includeBindings?: boolean },
): Readonly<Record<string, Selection>> {
  const includeBindings = options?.includeBindings !== false;
  const selections: Record<string, Selection> = {};
  for (const { id, slot } of slotsOf(ctx, "subagent")) {
    const selection = slot.value as Selection | null;
    if (selection === null) continue;
    const nodeId = id.slice("subagent:".length);
    const harness =
      selection.kind === "subagent" ? selection.agentConfig.experimental?.harness : undefined;
    if (
      includeBindings &&
      selection.kind === "remote" &&
      selection.remoteAgent.credentials === true
    ) {
      selections[nodeId] = { ...selection, binding: bindingOf(ctx, nodeId) };
    } else if (
      includeBindings &&
      selection.kind === "subagent" &&
      harness !== undefined &&
      harness !== false &&
      harness.kind === "resolver"
    ) {
      const baseBinding = bindingOf(ctx, nodeId);
      const messages =
        harness.needsMessages === true
          ? ((Array.isArray(slot.live) ? (slot.live as readonly ModelMessage[]) : undefined) ??
            appliedSession<HarnessSession>(ctx)?.history ??
            [])
          : undefined;
      const binding = parseJsonValue(
        JSON.parse(
          JSON.stringify(messages !== undefined ? { ...baseBinding, messages } : baseBinding),
        ),
      );
      selections[nodeId] = {
        ...selection,
        agentConfig: {
          ...selection.agentConfig,
          experimental: {
            ...selection.agentConfig.experimental,
            harness: {
              binding,
              kind: "resolver",
              ...(harness.needsMessages === true && { needsMessages: true }),
            },
          },
        },
      };
    } else {
      selections[nodeId] = selection;
    }
  }
  return selections;
}

function subagentTool(
  ctx: ContextReader,
  id: string,
  value: JsonValue,
): HarnessToolDefinition | undefined {
  const selection = value as Selection | null;
  if (selection === null) return undefined;
  const tool =
    selection.kind === "subagent" ? selection.agentConfig.tool : selection.remoteAgent.tool;
  if (tool === false) return undefined;
  return {
    ...createPreparedWorkflowToolHarnessDefinition(selection.prepared),
    version: entryVersions(ctx, id)(value),
  };
}

async function selectionOf(
  ctx: ContextContainer,
  resolver: ResolvedDynamicSubagentResolver,
  result: unknown,
  node?: SubagentNodeInfo,
): Promise<{ readonly selection: Selection; readonly credentials?: RemoteAgentCredentials }> {
  assertNotConnectionOwned({
    connectionNames: sessionConnectionNames(ctx),
    name: resolver.name,
    remedy: "Rename the subagent directory.",
    subject: "Dynamic subagent",
  });
  const location = {
    logicalPath: resolver.logicalPath,
    name: resolver.name,
    nodeId: resolver.nodeId,
    sourceId: resolver.sourceId,
    sourceKind: resolver.sourceKind,
  };
  if (isRemoteAgentDefinition(result)) {
    const { config: configured, credentials } = await normalizeDynamicRemoteAgent({
      name: resolver.name,
      value: result,
    });
    const remoteAgent =
      resolver.tool === false ? { ...configured, tool: false as const } : configured;
    assertToolNameAvailable(ctx, resolver, remoteAgent.tool, node);
    const prepared = createPreparedRuntimeSubagentTool({
      ...location,
      description: remoteAgent.description,
      kind: "remote",
      path: remoteAgent.path,
      tool: remoteAgent.tool,
      url: remoteAgent.url,
    });
    const selection: Selection = { kind: "remote", prepared, remoteAgent };
    return credentials === undefined ? { selection } : { credentials, selection };
  }
  const configured = await normalizeDynamicSubagentAgentConfig({
    modelMetadata:
      node !== undefined ? node.modelMetadata : requireCompiledBundle(ctx).modelMetadata,
    name: resolver.name,
    ...(node?.parentModel !== undefined && { parentModel: node.parentModel }),
    ...(node?.nodeId !== undefined && { parentNodeId: node.nodeId }),
    state: ctx,
    value: result,
  });
  const agentConfig =
    resolver.tool === false ? { ...configured, tool: false as const } : configured;
  assertToolNameAvailable(ctx, resolver, agentConfig.tool, node);
  const prepared = createPreparedRuntimeSubagentTool({
    ...location,
    description: agentConfig.description,
    kind: "subagent",
    tool: agentConfig.tool,
  });
  return { selection: { agentConfig, kind: "subagent", prepared } };
}

function assertToolNameAvailable(
  ctx: ContextContainer,
  resolver: ResolvedDynamicSubagentResolver,
  tool: AgentToolExposure | undefined,
  node?: SubagentNodeInfo,
): void {
  const reservation = eveNamespaceReservation(resolver.name);
  if (reservation !== undefined) {
    throw new Error(
      `Dynamic subagent "${resolver.name}" from "${resolver.logicalPath}" uses the reserved name "${resolver.name}". ${reservation}; rename the subagent.`,
    );
  }
  if (tool === false) return;
  const hasStaticTool =
    node !== undefined
      ? node.staticToolNames?.has(resolver.name) === true
      : compiledBundleOf(ctx)?.toolRegistry.toolsByName.has(resolver.name) === true;
  if (!hasStaticTool) return;
  throw new Error(
    `Dynamic subagent "${resolver.name}" from "${resolver.logicalPath}" collides with the tool "${resolver.name}". Set the subagent's tool to false when that tool wraps it.`,
  );
}
