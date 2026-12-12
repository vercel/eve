import type { ToolResultPart, ToolSet } from "ai";

import { hasNativeAsyncContext } from "#context/container.js";
import { SandboxKey } from "#context/keys.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import {
  ContentFilteredModelResponseError,
  EmptyModelResponseError,
} from "#execution/model-port/call/errors.js";
import type { HarnessStepResult } from "#execution/model-port/step-hooks.js";
import type { StepRuntime } from "#execution/core/step-session.js";
import { isInvalidToolCall } from "#execution/tool-port/tool-call-input-errors.js";
import { createRuntimeToolResultFromMessagePart } from "#harness/action-result-helpers.js";
import { toJsonValue } from "#harness/call-facts.js";
import { normalizeAssistantStepFinishReason } from "#harness/finish-reason.js";
import { type HarnessModelMessage, resolveAssistantStepText } from "#harness/messages.js";
import { settleCall } from "#harness/session-machine/calls.js";
import { settleRun } from "#harness/session-machine/runs.js";
import type { TurnPosition } from "#harness/session-machine/view.js";
import type { HarnessEmitFn } from "#harness/types.js";
import { createLogger } from "#context/logging.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import type { HarnessTool } from "#shared/harness-definition.js";
import { extractToolResultCallIds } from "./response.js";
import { extractGatewayCostUsd, readGatewayGenerationId, runUsageOf } from "./usage.js";

const log = createLogger("harness.tool-loop");
const REASONING_TAIL_CHARS = 1_500;
const SANDBOX_FRAMEWORK_TOOLS = new Set([
  "bash",
  "edit_file",
  "glob",
  "grep",
  "read_file",
  "write_file",
]);

export function keepValidSkillReloadNotice(
  catalog: StepCatalog,
  message: HarnessModelMessage,
): boolean {
  const notice =
    message.role === "user" && message.kind === "context.instruction"
      ? (message.metadata?.["eve.skill-reload"] as
          | { name?: unknown; source?: unknown }
          | null
          | undefined)
      : undefined;
  if (notice === undefined) return true;
  const skill = typeof notice?.name === "string" ? catalog.skills.get(notice.name) : undefined;
  const current = skill?.source === undefined ? skill?.provenance : undefined;
  return (
    current !== undefined && JSON.stringify([current.scope, current.identity]) === notice?.source
  );
}

export function createToolPrewarmer(
  catalog: StepCatalog,
  runtime: StepRuntime,
  signal: AbortSignal,
): (toolName: string) => void {
  if (!hasNativeAsyncContext) return () => {};
  const prewarmed = new Set<string>();
  return (toolName) => {
    if (signal.aborted) return;
    let def: ReturnType<typeof catalog.get>;
    try {
      def = catalog.get(toolName);
    } catch (error) {
      log.debug("tool prewarm lookup failed", { error, toolName });
      return;
    }
    if (def === undefined) return;
    const run =
      def.prewarm ??
      (def.frameworkTool === true && SANDBOX_FRAMEWORK_TOOLS.has(def.name)
        ? async ({ abortSignal }: { readonly abortSignal: AbortSignal }) => {
            if (!abortSignal.aborted) await runtime.ctx.get(SandboxKey)?.open();
          }
        : undefined);
    const key = def.prewarm !== undefined ? (def.prewarmKey ?? def.name) : "sandbox";
    if (run === undefined || prewarmed.has(key)) return;
    prewarmed.add(key);
    void Promise.resolve()
      .then(() => run({ abortSignal: signal, ctx: runtime.ctx }))
      .catch((error: unknown) => log.debug("tool prewarm failed", { error, toolName }));
  };
}

export async function emitStepActions(
  emitFn: HarnessEmitFn,
  state: TurnPosition,
  step: HarnessStepResult,
  notRun: readonly ToolResultPart[],
): Promise<void> {
  for (const part of notRun) {
    await emitFn(settleCall(createRuntimeToolResultFromMessagePart(part, part.toolName)));
  }
  if (state.runId === undefined) return;
  const replyCall = (step.toolCalls ?? []).find(
    (candidate) => candidate.toolName === REPLY_TOOL_NAME && !isInvalidToolCall(candidate),
  );
  const value = replyCall === undefined ? undefined : toJsonValue(replyCall.input);
  await emitFn(
    settleRun(
      {
        finishReason: normalizeAssistantStepFinishReason(step.finishReason),
        generationId: readGatewayGenerationId(step.providerMetadata),
        outcome: "completed",
        runId: state.runId,
        usage: runUsageOf({
          costUsd: extractGatewayCostUsd(step.providerMetadata),
          usage: step.usage,
        }),
      },
      value === undefined
        ? undefined
        : {
            kind: "result",
            partId: `${state.runId}.result`,
            phase: "reply",
            runId: state.runId,
            value,
          },
    ),
  );
}

export function assertUsableResponse(
  stepResult: HarnessStepResult,
  responseMessages: Parameters<typeof extractToolResultCallIds>[0],
  options: { readonly allowEmptyStop: boolean; readonly hasInlineResults: boolean },
): void {
  if (stepResult.finishReason === "content-filter") {
    throw new ContentFilteredModelResponseError(
      readGatewayGenerationId(stepResult.providerMetadata),
    );
  }
  if (options.allowEmptyStop && stepResult.finishReason === "stop") return;
  const empty =
    stepResult.toolCalls.length === 0 &&
    stepResult.toolResults.length === 0 &&
    resolveAssistantStepText(stepResult.response.messages, stepResult.text) === null;
  if (empty && extractToolResultCallIds(responseMessages).size === 0 && !options.hasInlineResults) {
    const read = (parts: readonly { readonly type?: unknown; readonly text?: unknown }[]) =>
      parts.flatMap((p) =>
        p.type === "reasoning" && typeof p.text === "string" && p.text.length > 0 ? [p.text] : [],
      );
    let chunks = read(stepResult.content ?? []);
    if (chunks.length === 0) {
      chunks = responseMessages.flatMap((m) =>
        m.role === "assistant" && Array.isArray(m.content) ? read(m.content) : [],
      );
    }
    const combined = chunks.join("\n").trim();
    throw new EmptyModelResponseError({
      finishReason: stepResult.finishReason,
      reasoningTail: combined.length === 0 ? undefined : combined.slice(-REASONING_TAIL_CHARS),
    });
  }
}

export function narrowRequestTools(
  available: ToolSet,
  selected: Readonly<Record<string, HarnessTool>>,
): ToolSet {
  const out: ToolSet = {};
  for (const [name, tool] of Object.entries(selected)) {
    const existing = available[name];
    if (existing === undefined || tool.name !== name) {
      throw new Error(
        `The harness "request" stage offered a tool "${tool.name}" that is not in this call's tool set. Add tools in the "tools" stage instead.`,
      );
    }
    out[name] =
      typeof existing.description === "string" && existing.description !== tool.description
        ? { ...existing, description: tool.description }
        : existing;
  }
  if (available[REPLY_TOOL_NAME] !== undefined && out[REPLY_TOOL_NAME] === undefined) {
    out[REPLY_TOOL_NAME] = available[REPLY_TOOL_NAME];
  }
  return out;
}
