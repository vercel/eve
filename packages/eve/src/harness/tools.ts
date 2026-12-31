import { resolvedCoreHost, type WebSearchProviderPort } from "#context/core-host.js";
import type { ContextReader } from "#context/key.js";
import { mintClearance, requireClearance, type Clearance } from "#harness/clearance.js";
import type { ToolDirectory } from "#shared/harness-definition.js";
import type { ToolSet } from "ai";

import type { ModelProfile } from "#execution/model-port/prompt-cache.js";
import { isObject } from "#shared/guards.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { resolveApprovalPolicy } from "#approval/definition.js";
import type { HarnessToolMap } from "#harness/types.js";
import { buildCallbackContext } from "#context/build-callback-context.js";
import { isAuthorizationSignal } from "#harness/authorization.js";
import { type ApprovalMemory, evaluateApproval } from "#approval/evaluation.js";
import type { ApprovalDecision } from "#approval/status.js";
import { toModelSchema } from "#tools/schema.js";
import { normalizeToolJsonOutput } from "#shared/tool-output-serialization.js";
import { createLogger } from "#context/logging.js";
import type { ToolExecuteOptions } from "#tools/definition.js";
import { isAsyncIterable } from "#shared/async-iterable.js";
import { snapshotValue } from "#shared/value-delta.js";

const log = /*#__PURE__*/ createLogger("harness.tools");

export function buildToolSet(input: {
  readonly describe: (definition: HarnessToolDefinition) => string;
  readonly disabledProviderTools?: ReadonlySet<string>;
  readonly tools: HarnessToolMap;
}): ToolSet {
  const tools: Record<string, ToolSet[string]> = {};
  const disabled = input.disabledProviderTools;

  for (const definition of input.tools.values()) {
    if (disabled?.has(definition.name)) {
      continue;
    }
    tools[definition.name] = {
      description: input.describe(definition),
      inputSchema: toModelSchema(definition.inputSchema, "input"),
      strict: false,
      outputSchema: toModelSchema(definition.outputSchema, "output"),
    };
  }

  return tools as ToolSet;
}

export type RunnableTool = HarnessToolDefinition & {
  readonly execute: NonNullable<HarnessToolDefinition["execute"]>;
};

export function isRunnableTool(
  definition: HarnessToolDefinition | undefined,
): definition is RunnableTool {
  return definition?.execute !== undefined;
}

export function invokeTool(
  definition: RunnableTool,
  input: unknown,
  options: ToolExecuteOptions,
  clearance: Clearance,
): Promise<unknown> | AsyncIterable<unknown> {
  const { execute } = definition;
  let output: unknown;
  try {
    requireClearance(clearance, options.toolCallId);
    output = execute(input, options);
  } catch (error) {
    return Promise.reject(error);
  }

  if (isAsyncIterable(output)) {
    return normalizeToolExecuteIterable(output, definition.name, options);
  }

  return Promise.resolve(output).then((value) =>
    normalizeToolExecuteOutput(value, definition.name, options),
  );
}

async function* normalizeToolExecuteIterable(
  output: AsyncIterable<unknown>,
  toolName: string,
  options: ToolExecuteOptions,
): AsyncIterable<unknown> {
  for await (const value of output) {
    yield await normalizeToolExecuteOutput(value, toolName, options);
  }
}

async function normalizeToolExecuteOutput(
  output: unknown,
  toolName: string,
  options: ToolExecuteOptions,
): Promise<unknown> {
  if (isAuthorizationSignal(output)) return output;
  return normalizeToolJsonOutput({
    boundary: "execute",
    output,
    toolCallId: options.toolCallId,
    toolName,
  });
}

export async function buildToolSetWithProviderTools(input: {
  readonly describe: (definition: HarnessToolDefinition) => string;
  readonly disabledProviderTools?: ReadonlySet<string>;
  readonly profile: ModelProfile;
  readonly tools: HarnessToolMap;
  readonly webSearchProvider?: WebSearchProviderPort;
}): Promise<ToolSet> {
  const disabled = input.disabledProviderTools;
  const tools: ToolSet = { ...buildToolSet(input) };

  for (const definition of input.tools.values()) {
    const handling = definition.behavior?.handling;
    if (handling?.kind === "provider-tool" && !disabled?.has(definition.name)) {
      const webSearchProvider =
        input.webSearchProvider ?? resolvedCoreHost().provider.webSearchProvider;
      const backend = webSearchProvider.resolveWebSearchBackend(input.profile, handling);
      if (backend === null) {
        log.debug("model has no web search backend; leaving the tool out", {
          gateway: input.profile.gateway,
          modelProvider: input.profile.provider,
          searchProvider: handling.provider,
          tool: definition.name,
        });
        delete tools[definition.name];
      } else if (definition.execute === undefined) {
        tools[definition.name] = await webSearchProvider.resolveWebSearchProviderTool(
          backend,
          handling,
        );
      }
    }
  }

  return tools;
}

const APPROVAL_TOOL_DIRECTORY: unique symbol = Symbol.for("eve.approval-tool-directory");
const APPROVAL_CONTEXT_CONTAINER: unique symbol = Symbol.for("eve.approvalContextContainer");

export function attachApprovalToolDirectory<T extends object>(
  target: T,
  directory: ToolDirectory | undefined,
): T {
  if (directory !== undefined) {
    Object.defineProperty(target, APPROVAL_TOOL_DIRECTORY, {
      enumerable: true,
      value: directory,
    });
  }
  return target;
}

export function approvalToolDirectoryOf(value: object | undefined): ToolDirectory | undefined {
  return value === undefined
    ? undefined
    : (Reflect.get(value, APPROVAL_TOOL_DIRECTORY) as ToolDirectory | undefined);
}

export function attachApprovalContext<T extends object>(
  target: T,
  ctx: ContextReader | undefined,
): T {
  if (ctx !== undefined) {
    Object.defineProperty(target, APPROVAL_CONTEXT_CONTAINER, {
      configurable: true,
      enumerable: true,
      value: ctx,
    });
  }
  return target;
}

export function approvalContextOf(value: object | undefined): ContextReader | undefined {
  return value === undefined
    ? undefined
    : (Reflect.get(value, APPROVAL_CONTEXT_CONTAINER) as ContextReader | undefined);
}

interface ApprovalCall {
  readonly callId: string;
  readonly ctx?: ContextReader;
  readonly input: unknown;
  readonly abortSignal?: AbortSignal;
  readonly approvalMemory?: ApprovalMemory;
  readonly recheck?: boolean;
  readonly toolDirectory?: ToolDirectory;
}

export interface GateDecision extends ApprovalDecision {
  readonly clearance?: Clearance;
}

export async function decideApproval(
  definition: HarnessToolDefinition,
  call: ApprovalCall,
): Promise<GateDecision> {
  const decision: ApprovalDecision =
    definition.approval === undefined
      ? { denied: false }
      : await evaluateApproval(
          resolveApprovalPolicy(definition.approval),
          attachApprovalContext(
            attachApprovalToolDirectory(
              {
                ...buildCallbackContext(call.ctx),
                abortSignal: call.abortSignal ?? new AbortController().signal,
                callId: call.callId,
                toolInput: isObject(call.input)
                  ? call.recheck === true || Object.isFrozen(call.input)
                    ? snapshotValue(call.input)
                    : call.input
                  : undefined,
                toolName: definition.name,
              },
              call.toolDirectory,
            ),
            call.ctx,
          ),
          { memory: call.approvalMemory, recheck: call.recheck },
        );
  if (decision.denied || decision.awaitsPerson === true) return decision;
  return { ...decision, clearance: mintClearance(call.callId, decision.clearedBy) };
}
