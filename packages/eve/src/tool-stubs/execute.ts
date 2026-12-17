import { findStubTarget, stubCallId } from "#tool-stubs/target.js";
import type { StubScope } from "#tool-stubs/types.js";
import { toolStubOutput } from "#tool-stubs/output.js";
import { contextStorage, type AlsContext } from "#context/container.js";
import { SessionKey, ToolStubsKey } from "#context/keys.js";
import {
  ToolStubPlaybackKey,
  type ToolStubPlayback,
} from "#execution/session/step-scope/providers/tool-stubs-key.js";
import { normalizeToolModelOutput } from "#execution/tool-port/tool-model-output.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { ToolExecuteOptions } from "#tools/definition.js";
import { isAsyncIterable } from "#shared/async-iterable.js";
import { defineJsonSchema } from "#tools/schema.js";

const stubWrappedTools = new WeakSet<HarnessToolDefinition>();
const observedStubErrors = new WeakSet<object>();

const PROVIDER_TOOL_STUB_INPUT = defineJsonSchema({
  type: "object",
  properties: { query: { type: "string", description: "What to search for." } },
  required: ["query"],
  additionalProperties: false,
});

export function withToolStub(
  definition: HarnessToolDefinition,
  scope: StubScope,
): HarnessToolDefinition {
  if (stubWrappedTools.has(definition)) return definition;
  if (definition.behavior?.handling?.kind === "provider-tool") {
    return findStubTarget(scope, definition.name) === undefined
      ? definition
      : withProviderToolStub(definition);
  }
  const rawExecute = definition.execute;
  const rawToModelOutput = definition.toModelOutput;
  if (rawExecute === undefined && rawToModelOutput === undefined) return definition;
  const wrapped: HarnessToolDefinition = {
    ...definition,
    ...(rawExecute !== undefined && {
      execute: (input: unknown, options: ToolExecuteOptions) =>
        executeWithToolStub(definition.name, input, options, () => rawExecute(input, options)),
    }),
    ...(rawToModelOutput !== undefined && {
      toModelOutput: (output, context) =>
        observeToolOutput(definition.name, [{ callId: context.callId }], async () => {
          const projected = await rawToModelOutput(output, context);
          normalizeToolModelOutput({
            output: projected,
            toolCallId: context.callId,
            toolName: definition.name,
          });
          return projected;
        }),
    }),
  };
  stubWrappedTools.add(wrapped);
  return wrapped;
}

function withProviderToolStub(definition: HarnessToolDefinition): HarnessToolDefinition {
  const { handling: _handling, ...behavior } = definition.behavior!;
  const wrapped: HarnessToolDefinition = {
    ...definition,
    behavior,
    inputSchema: PROVIDER_TOOL_STUB_INPUT,
    execute: (input: unknown, options: ToolExecuteOptions) =>
      executeWithToolStub(definition.name, input, options, () => {
        throw new Error(
          `Provider tool "${definition.name}" has no local implementation; its stub must be unconditional.`,
        );
      }),
  };
  stubWrappedTools.add(wrapped);
  return wrapped;
}

export function executeWithToolStub(
  tool: string,
  input: unknown,
  options: ToolExecuteOptions,
  execute: () => unknown,
): unknown {
  const stub = contextStubCall(tool, input, options.toolCallId, options.ctx);
  if (stub === undefined) return execute();
  return executeStubbedTool(stub.playback, stub.call, options, execute);
}

async function* executeStubbedTool(
  playback: ToolStubPlayback,
  call: { readonly callId: string; readonly input: unknown; readonly tool: string },
  options: ToolExecuteOptions,
  execute: () => unknown,
): AsyncIterable<unknown> {
  options.abortSignal?.throwIfAborted();
  const result = await playback.call(call);
  if (result.kind === "error") throw new Error(result.error);
  if (result.kind === "stub") {
    yield toolStubOutput(result.outcome);
    return;
  }
  const output = await execute();
  if (isAsyncIterable(output)) yield* output;
  else yield output;
}

function contextStubCall(
  tool: string,
  input: unknown,
  callId: string,
  ctx: AlsContext | undefined,
) {
  if (ctx === undefined) return undefined;
  const target = findStubTarget(ctx.get(ToolStubsKey), tool);
  if (target === undefined) return undefined;
  const session = ctx.require(SessionKey);
  return {
    playback: ctx.require(ToolStubPlaybackKey),
    call: {
      tool: target.tool,
      input,
      callId: stubCallId(session.sessionId, session.turn.id, callId),
    },
  };
}

export async function recordToolStubFailure(
  tool: string,
  callId: string | undefined,
  turnId?: string,
): Promise<void> {
  const context = contextStorage.getStore();
  const scope = context?.get(ToolStubsKey);
  if (scope === undefined || callId === undefined) return;
  if (findStubTarget(scope, tool) === undefined) return;
  const session = context!.require(SessionKey);
  await context!
    .require(ToolStubPlaybackKey)
    .fail(
      stubCallId(session.sessionId, turnId ?? session.turn.id, callId),
      `Stubbed tool "${tool}" failed during output processing.`,
    );
}

export async function observeToolOutput<T>(
  tool: string,
  calls: readonly { readonly callId: string; readonly turnId?: string }[],
  project: () => T | Promise<T>,
  recover?: (error: unknown) => T,
): Promise<T> {
  try {
    return await project();
  } catch (error) {
    const alreadyObserved =
      typeof error === "object" && error !== null && observedStubErrors.has(error);
    if (!alreadyObserved) {
      if (typeof error === "object" && error !== null) observedStubErrors.add(error);
      try {
        for (const call of calls) await recordToolStubFailure(tool, call.callId, call.turnId);
      } catch (reportingError) {
        throw new AggregateError(
          [error, reportingError],
          "Tool output processing and failure reporting failed.",
          { cause: error },
        );
      }
    }
    if (recover !== undefined) return recover(error);
    throw error;
  }
}
