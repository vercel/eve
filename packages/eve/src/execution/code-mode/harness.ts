import { randomBytes } from "node:crypto";

import { asSchema } from "ai";

import { isMcpContentBlockList } from "#connections/runtime/tool-result.js";
import {
  programEntry,
  programInputIssue,
  programSearch,
} from "#execution/catalog/catalog-tools.js";
import { connectionToolOutputSchema } from "#execution/catalog/connection-entry.js";
import {
  PROGRAM_MAX_CALLS,
  PROGRAM_MAX_INLINE_CALLS,
  PROGRAM_TIMEOUT_MS,
} from "#execution/code-mode/limits.js";
import { programCallKind, splitProgramAgentInput } from "#execution/code-mode/program-calls.js";
import {
  programFailure,
  programResult,
  truncateProgramModelOutput,
} from "#execution/code-mode/result.js";
import { ProgramCallError, runProgramSandbox } from "#execution/code-mode/sandbox.js";
import { STACK_CONTINUATION_BUILDER } from "#execution/core/continuation-driver.js";
import {
  DEFAULT_WORKFLOW_PROGRAM_MAX_SUBAGENTS,
  parseWorkflowProgramOptions,
} from "#execution/dynamic-workflow/schema.js";
import { toJsonValue } from "#harness/call-facts.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { MAX_NOTED_CALLS, truncateNotedInput } from "#harness/interrupted-attempt.js";
import { isRunnableTool } from "#harness/tools.js";
import {
  attachDurableToolHooks,
  BUILTIN_DURABLE_BODY,
  BUILTIN_DURABLE_ON_STEER,
  BUILTIN_DURABLE_TOOL,
  defineDurableTool,
  DurableBatchTimeoutError,
  DurableJournalLimitError,
  DurableToolOutputError,
  readDurableCursor,
  saveDurableCursor,
  tryInlineDurableSearch,
  withStackDurableBatchContinuation,
  type DurableToolBody,
  type DurableToolCallHooks,
  type DurableToolOutcome,
  type DurableToolRequest,
} from "#execution/durable/index.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import type { ToolDefinition } from "#tools/definition.js";
import { frameworkTool } from "#tools/provided/framework-tool.js";
import { defineJsonSchema, toModelSchema, toOutputSchema } from "#tools/schema.js";
import { attachWorkflowProgramOptions } from "#tools/workflow-program-input.js";

export const PROGRAM_STEERED_MESSAGE = "Stopped early because a new message arrived.";

const CONTINUATION_MAX_AGE_MS = 365 * 24 * 60 * 60 * 1000;

const PROGRAM_TOOL_PRELUDE = [
  `const tools = new Proxy(Object.freeze({}), { get: (_target, name) => typeof name !== "string" || name === "then" || name === "toJSON" ? undefined : (input) => __bridge("call", { name, input: input === undefined ? {} : input }) });`,
  `const search = (input) => __bridge("search", { input });`,
  `const ctx = Object.freeze({ agent: (name, input) => __bridge("call", { name, input: input === undefined ? {} : input }) });`,
].join(" ");

export interface CodeModeHarnessOptions {
  readonly maxSubagents?: number;
  readonly name?: string;
}

interface CodeModeToolInput {
  readonly js: string;
}

type ProgramUnfinishedCall = {
  readonly input: string;
  readonly outcome: string;
  readonly tool: string;
};

type PendingVmCall =
  | {
      readonly id: string;
      readonly input: JsonValue;
      readonly interruptionId: string;
      readonly kind: "call";
      readonly name: string;
    }
  | {
      readonly id: string;
      readonly input: JsonValue;
      readonly interruptionId: string;
      readonly kind: "search";
    };

type InterruptedVmStep = {
  readonly continuation: string;
  readonly pending: readonly PendingVmCall[];
  readonly status: "interrupted";
};

type VmStepResult =
  | { readonly logs: readonly string[]; readonly result: JsonValue; readonly status: "completed" }
  | { readonly error: string; readonly logs: readonly string[]; readonly status: "failed" }
  | InterruptedVmStep;

type CodeModeCursor = {
  readonly counts: Readonly<Record<string, number>>;
  readonly round: number;
  readonly unfinished: readonly ProgramUnfinishedCall[];
  readonly vm: InterruptedVmStep;
};

function readCodeModeCursor(value: JsonValue | undefined): CodeModeCursor | undefined {
  if (
    !isObject(value) ||
    typeof value.round !== "number" ||
    !isObject(value.counts) ||
    !Array.isArray(value.unfinished) ||
    !isObject(value.vm) ||
    value.vm.status !== "interrupted" ||
    typeof value.vm.continuation !== "string" ||
    !Array.isArray(value.vm.pending)
  ) {
    return undefined;
  }
  return value as CodeModeCursor;
}

const codeModeInputSchema = defineJsonSchema<CodeModeToolInput>({
  additionalProperties: false,
  properties: {
    js: {
      description:
        'JavaScript statements executed inside an async function. Supply only the body, without a surrounding function declaration or arrow function. Call tools, connections, and agents as `await tools.<name>(input)` (`tools["name"](input)` when the name is not an identifier), find unlisted tools with `await search({ query })`, or use `await ctx.agent(name, { message, outputSchema? })` as an alias for agent calls (also accepts `model` and `reasoning` when the target tool declares them, such as `agent({ models })`). Return one JSON-serializable value.',
      type: "string",
    },
  },
  required: ["js"],
  type: "object",
});

function readCall(payload: unknown): { readonly name: string; readonly input: unknown } {
  if (!isObject(payload) || typeof payload.name !== "string" || payload.name === "") {
    throw new ProgramCallError("Call a tool as tools.<name>(input), by its exact name.");
  }
  return { input: payload.input, name: payload.name };
}

function readSearch(payload: unknown): unknown {
  return isObject(payload) ? payload.input : undefined;
}

function callLimitMessage(name: string): string {
  return `EXECUTE_CALL_LIMIT_REACHED: a program may make at most ${String(PROGRAM_MAX_CALLS)} calls; "${name}" was not called.`;
}

function recordCallOutcome(
  counts: Record<string, number>,
  unfinished: ProgramUnfinishedCall[],
  toolName: string,
  input: JsonValue,
  outcome: DurableToolOutcome,
): void {
  if (outcome.ok || outcome.code === "INVALID_OUTPUT") {
    counts.completed = (counts.completed ?? 0) + 1;
    return;
  }
  if (outcome.outcome === undefined) return;
  counts[outcome.outcome] = (counts[outcome.outcome] ?? 0) + 1;
  if (unfinished.length < MAX_NOTED_CALLS) {
    unfinished.push({
      input: truncateNotedInput(JSON.stringify(input ?? {})),
      outcome: outcome.outcome,
      tool: toolName,
    });
  }
}

function formatProgramOutcome(
  outcome:
    | { readonly error: string; readonly logs?: readonly string[] }
    | { readonly result: JsonValue; readonly logs?: readonly string[] },
  counts: Readonly<Record<string, number>>,
  unfinished: readonly ProgramUnfinishedCall[],
): JsonObject {
  const failed = "error" in outcome;
  return {
    ...programResult(
      failed ? { ...outcome, error: programFailure(outcome.error, counts) } : outcome,
      counts,
    ),
    ...(unfinished.length > 0 && {
      notCompleted: unfinished.map((call) => ({ ...call })),
    }),
  };
}

async function resolveProgramOutputSchema(
  catalog: StepCatalog,
  name: string,
  directSchema: HarnessToolDefinition["outputSchema"],
  output: JsonValue,
): Promise<HarnessToolDefinition["outputSchema"]> {
  if (directSchema !== undefined) return directSchema;
  if (catalog.callable.registry === undefined) return undefined;
  const remote = await connectionToolOutputSchema(
    catalog.callable.registry,
    catalog.callable.connections,
    name,
  );
  if (remote === undefined) return undefined;
  if (
    remote.protocol === "openapi" &&
    (!isObject(output) ||
      typeof output.status !== "number" ||
      output.status < 200 ||
      output.status >= 300 ||
      output.status === 204 ||
      output.status === 205)
  ) {
    return undefined;
  }
  if (remote.protocol === "mcp" && isMcpContentBlockList(output)) {
    return undefined;
  }
  return toOutputSchema(remote.schema);
}

const CODE_MODE_HOOKS: DurableToolCallHooks = {
  checkEntry(catalog, name, input) {
    const resolved = programEntry(catalog.callable, name);
    if ("issue" in resolved) return { issue: resolved.issue };
    const kind = programCallKind(resolved.entry);
    const split = kind === "agent" ? splitProgramAgentInput(name, input) : { input };
    if ("issue" in split) return { issue: split.issue };
    return {
      entry: resolved.entry,
      input: split.input,
      isAgent: kind === "agent",
      ...("outputSchema" in split &&
        split.outputSchema !== undefined && { outputSchema: split.outputSchema }),
    };
  },
  formatInputIssue(catalog, entry, message) {
    return programInputIssue(catalog.callable, entry, message);
  },
  onCancel({ batches, cursor }) {
    const saved = readCodeModeCursor(cursor);
    const counts: Record<string, number> = saved === undefined ? {} : { ...saved.counts };
    const unfinished: ProgramUnfinishedCall[] =
      saved === undefined ? [] : saved.unfinished.map((item) => ({ ...item }));
    for (const batch of batches) {
      for (const call of batch.calls) {
        recordCallOutcome(counts, unfinished, call.name, call.input, call.outcome);
      }
    }
    return {
      isError: true,
      output: formatProgramOutcome({ error: PROGRAM_STEERED_MESSAGE }, counts, unfinished),
    };
  },
  async search(catalog, input, ctx) {
    return toJsonValue(await programSearch(catalog.callable, input, ctx));
  },
  async tryInlineSearch(catalog, excluded, input, ctx) {
    if (excluded.has(SEARCH_TOOL_NAME)) {
      throw new ProgramCallError(`"${SEARCH_TOOL_NAME}" is not available in this call.`);
    }
    const searchEntry = catalog.get(SEARCH_TOOL_NAME);
    if (
      searchEntry !== undefined &&
      searchEntry.approval !== undefined &&
      isRunnableTool(searchEntry)
    ) {
      return undefined;
    }
    try {
      return toJsonValue(await programSearch(catalog.callable, input, ctx));
    } catch (error) {
      throw new ProgramCallError(toErrorMessage(error));
    }
  },
  async validateOutput(catalog, name, entry, value) {
    const outputSchema = await resolveProgramOutputSchema(
      catalog,
      name,
      entry?.outputSchema,
      value,
    );
    if (outputSchema === undefined) return undefined;
    const schema = asSchema(toModelSchema(outputSchema, "output"));
    const checked = await schema.validate?.(value);
    if (checked === undefined || checked.success) return undefined;
    return `InvalidToolOutput: "${name}" returned a value that doesn't match its output schema: ${toErrorMessage(checked.error)}`;
  },
};

const codeModeBodies = new Map<number, DurableToolBody<CodeModeToolInput>>();

function codeModeBody(maxSubagents: number): DurableToolBody<CodeModeToolInput> {
  const existing = codeModeBodies.get(maxSubagents);
  if (existing !== undefined) return existing;
  const body: DurableToolBody<CodeModeToolInput> = async (input, ctx) => {
    const code = isObject(input) && typeof input.js === "string" ? input.js : "";
    const signingKey = await ctx.step("key", () => randomBytes(32).toString("base64url"));
    const savedCursor = readCodeModeCursor(readDurableCursor(ctx));
    const counts: Record<string, number> =
      savedCursor === undefined ? {} : { ...savedCursor.counts };
    const unfinished: ProgramUnfinishedCall[] =
      savedCursor === undefined ? [] : savedCursor.unfinished.map((item) => ({ ...item }));
    let savedVm: InterruptedVmStep | undefined = savedCursor?.vm;
    let continuation: string | undefined;
    let resolutions: readonly {
      readonly interruptionId: string;
      readonly value: DurableToolOutcome;
    }[] = [];
    let previousBatchId: string | undefined;

    const isSteered = () => ctx.steeringSignal?.aborted === true;
    const programError = (error: string, logs?: readonly string[]) =>
      new DurableToolOutputError(
        formatProgramOutcome({ error, ...(logs !== undefined && { logs }) }, counts, unfinished),
        error,
      );

    const runVmRound = async (): Promise<VmStepResult> => {
      const pendingByIndex = new Map<
        number,
        | {
            readonly id: string;
            readonly input: JsonValue;
            readonly kind: "call";
            readonly name: string;
          }
        | { readonly id: string; readonly input: JsonValue; readonly kind: "search" }
      >();
      const unwrapResolution = (resolution: unknown): JsonValue => {
        const settled = resolution as DurableToolOutcome;
        if (settled.ok) return settled.value;
        throw new ProgramCallError(settled.message);
      };
      const outcome = await runProgramSandbox({
        abortSignal: ctx.signal,
        callId: ctx.callId,
        code,
        errorName: "ToolError",
        handlers: {
          call: {
            handle: async (request, payload) => {
              if (request.resumed !== undefined) {
                return unwrapResolution(request.resumed.resolution);
              }
              const { input: callInput, name } = readCall(payload);
              if (ctx.steeringSignal?.aborted === true) {
                throw new ProgramCallError(PROGRAM_STEERED_MESSAGE);
              }
              if (request.index > PROGRAM_MAX_CALLS) {
                throw new ProgramCallError(callLimitMessage(name));
              }
              pendingByIndex.set(request.index, {
                id: String(request.index),
                input: toJsonValue(callInput ?? {}),
                kind: "call",
                name,
              });
              return request.interrupt();
            },
            label: "tools call",
          },
          search: {
            handle: async (request, payload) => {
              if (request.resumed !== undefined) {
                return unwrapResolution(request.resumed.resolution);
              }
              const searchInput = readSearch(payload);
              if (ctx.steeringSignal?.aborted === true) {
                throw new ProgramCallError(PROGRAM_STEERED_MESSAGE);
              }
              if (request.index > PROGRAM_MAX_CALLS) {
                throw new ProgramCallError(callLimitMessage("search"));
              }
              const fast = await tryInlineDurableSearch(ctx, searchInput);
              if (fast !== undefined) return fast;
              pendingByIndex.set(request.index, {
                id: String(request.index),
                input: toJsonValue(searchInput ?? {}),
                kind: "search",
              });
              return request.interrupt();
            },
            label: "search()",
          },
        },
        prelude: PROGRAM_TOOL_PRELUDE,
        resume:
          continuation === undefined
            ? undefined
            : {
                continuation,
                resolutions,
              },
        security: { maxAgeMs: CONTINUATION_MAX_AGE_MS, signingKey },
      });
      if (outcome.status !== "interrupted") return outcome;
      const pending: PendingVmCall[] = outcome.pending.map(({ index, interruptionId }) => {
        const entry = pendingByIndex.get(index);
        if (entry === undefined) {
          throw new Error(`Program call ${String(index)} stopped the program without a reason.`);
        }
        return { ...entry, interruptionId };
      });
      return {
        continuation: outcome.continuation,
        pending,
        status: "interrupted",
      };
    };

    try {
      let remainingTimeoutMs = PROGRAM_TIMEOUT_MS;
      for (let round = savedCursor?.round ?? 0; ; round += 1) {
        if (isSteered()) throw programError(PROGRAM_STEERED_MESSAGE);
        if (remainingTimeoutMs <= 0) {
          throw programError(`Program timed out after ${String(PROGRAM_TIMEOUT_MS)} ms.`);
        }
        const roundStart = Date.now();
        let vm: InterruptedVmStep;
        if (savedVm !== undefined) {
          vm = savedVm;
          savedVm = undefined;
        } else {
          const stepResult = await runVmRound();
          remainingTimeoutMs -= Math.max(0, Date.now() - roundStart);
          if (stepResult.status === "completed") {
            return formatProgramOutcome(
              { logs: stepResult.logs, result: stepResult.result },
              counts,
              unfinished,
            );
          }
          if (stepResult.status === "failed") throw programError(stepResult.error, stepResult.logs);
          vm = stepResult;
          const nextCursor: CodeModeCursor = {
            counts: { ...counts },
            round,
            unfinished: unfinished.map((item) => ({ ...item })),
            vm,
          };
          await saveDurableCursor(ctx, nextCursor, {
            ...(previousBatchId !== undefined && { compactBatchesBefore: [previousBatchId] }),
          });
        }
        if (isSteered()) throw programError(PROGRAM_STEERED_MESSAGE);
        if (remainingTimeoutMs <= 0) {
          throw programError(`Program timed out after ${String(PROGRAM_TIMEOUT_MS)} ms.`);
        }
        const batchId = `batch:${String(round)}`;
        const requests: DurableToolRequest[] = vm.pending.map((entry) =>
          entry.kind === "call"
            ? { id: entry.id, input: entry.input, kind: "call", name: entry.name }
            : { id: entry.id, input: entry.input, kind: "search" },
        );
        const batchStart = Date.now();
        const outcomes = await ctx.callTools(batchId, requests, {
          maxConcurrency: PROGRAM_MAX_INLINE_CALLS,
          maxSubagents,
          timeoutMs: remainingTimeoutMs,
        });
        remainingTimeoutMs -= Math.max(0, Date.now() - batchStart);
        for (let i = 0; i < vm.pending.length; i += 1) {
          const entry = vm.pending[i]!;
          recordCallOutcome(
            counts,
            unfinished,
            entry.kind === "search" ? SEARCH_TOOL_NAME : entry.name,
            entry.input,
            outcomes[i]!,
          );
        }
        continuation = vm.continuation;
        resolutions = vm.pending.map((entry, index) => ({
          interruptionId: entry.interruptionId,
          value: outcomes[index]!,
        }));
        previousBatchId = batchId;
      }
    } catch (error) {
      if (error instanceof DurableJournalLimitError || error instanceof DurableBatchTimeoutError) {
        throw programError(toErrorMessage(error));
      }
      throw error;
    }
  };
  attachDurableToolHooks(body, CODE_MODE_HOOKS);
  codeModeBodies.set(maxSubagents, body);
  return body;
}

export function codeModeDurableProperties(maxSubagents?: number): Record<symbol, unknown> {
  const limit = maxSubagents ?? DEFAULT_WORKFLOW_PROGRAM_MAX_SUBAGENTS;
  return {
    [BUILTIN_DURABLE_BODY]: codeModeBody(limit),
    [BUILTIN_DURABLE_ON_STEER]: "cancel",
    [BUILTIN_DURABLE_TOOL]: true,
    [STACK_CONTINUATION_BUILDER]: withStackDurableBatchContinuation,
  };
}

export function codeModeTool(
  options?: Pick<CodeModeHarnessOptions, "maxSubagents"> & {
    readonly exclude?: readonly string[];
  },
): ToolDefinition<CodeModeToolInput, JsonValue> {
  const parsed = parseWorkflowProgramOptions({
    ...(options?.exclude !== undefined && { exclude: options.exclude }),
    maxSubagents: options?.maxSubagents ?? DEFAULT_WORKFLOW_PROGRAM_MAX_SUBAGENTS,
    tools: true,
  });
  const description = [
    "Run an async JavaScript function body in the foreground that calls your tools, connections, and agents, and returns one JSON-serializable value.",
    "Runs in the foreground: the current turn waits until the program finishes and receives its result directly.",
    'Call any callable tool, connection tool, or agent by its flat catalog name as `await tools.<name>(input)` (use `tools["name"](input)` when the name is not an identifier).',
    ...(parsed.exclude === undefined
      ? []
      : ["Some tools and agents are unavailable in this program. Call those directly instead."]),
    "Call `await search({ query })` to find tools that are not in your tool list.",
    "`await ctx.agent(name, { message, outputSchema? })` is available as an alias for `await tools[name](...)` (also accepts `model` and `reasoning` when the target tool declares them, such as `agent({ models })`).",
    "Each call resolves to the tool's output (or an agent's reply, or a value matching `outputSchema` when provided); a failed or rejected call throws.",
    "Start independent calls together with `Promise.all` so concurrent work runs together and approvals are requested at once, and await every call before returning.",
    "There is no fetch, file system, timers, or imports. `console.log` output is captured and returned with the result.",
    `The program may make at most ${String(PROGRAM_MAX_CALLS)} total calls and invoke at most ${String(parsed.maxSubagents)} agents.`,
  ].join(" ");
  const tool = defineDurableTool<CodeModeToolInput>({
    description,
    inputSchema: codeModeInputSchema,
    onSteer: "cancel",
    run: codeModeBody(parsed.maxSubagents),
    toModelOutput: truncateProgramModelOutput,
  });
  return attachWorkflowProgramOptions(frameworkTool(tool), {
    ...(parsed.exclude !== undefined && { exclude: parsed.exclude }),
    maxSubagents: parsed.maxSubagents,
    tools: true,
  });
}

export function codeModeHarness(options?: CodeModeHarnessOptions): Harness {
  const name = options?.name ?? "workflow";
  return defineHarness({
    provideTools: {
      [name]: codeModeTool(
        options?.maxSubagents === undefined ? undefined : { maxSubagents: options.maxSubagents },
      ),
    },
  });
}
