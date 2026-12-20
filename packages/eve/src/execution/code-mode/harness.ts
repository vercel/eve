import { randomBytes } from "node:crypto";

import { isMcpContentBlockList } from "#connections/runtime/tool-result.js";
import { activeAlsContext } from "#context/container.js";
import { programEntry, programInputIssue } from "#execution/catalog/catalog-tools.js";
import { connectionToolOutputSchema } from "#execution/catalog/connection-entry.js";
import { searchDirectoryCatalog } from "#execution/catalog/search.js";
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
import {
  ProgramCallError,
  runProgramSandbox,
  type ProgramRequest,
} from "#execution/code-mode/sandbox.js";
import {
  FRAMEWORK_TOOL,
  liveRegistrationFields,
  registrationOf,
  type DurableCancelProjection,
  type DurableCancelView,
  type DurableToolAdmission,
} from "#execution/core/tool-registration.js";
import type { WorkflowProgramOptions } from "#execution/core/workflow-entry-point.js";
import {
  defineDurableTool,
  DurableBatchTimeoutError,
  DurableJournalLimitError,
  type DurableToolBody,
  type DurableToolOutcome,
} from "#execution/durable/index.js";
import {
  DEFAULT_WORKFLOW_PROGRAM_MAX_SUBAGENTS,
  parseWorkflowProgramOptions,
} from "#execution/dynamic-workflow/schema.js";
import { toJsonValue } from "#harness/call-facts.js";
import { MAX_NOTED_CALLS, truncateNotedInput } from "#harness/interrupted-attempt.js";
import { isRunnableTool } from "#harness/tools.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { toErrorMessage } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { ToolDefinition } from "#tools/definition.js";
import { defineJsonSchema, toOutputSchema } from "#tools/schema.js";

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
type PendingVmCall = {
  readonly id: string;
  readonly input: JsonValue;
  readonly interruptionId: string;
  readonly name: string;
};
type InterruptedVmStep = {
  readonly continuation: string;
  readonly pending: readonly PendingVmCall[];
  readonly status: "interrupted";
};
type CodeModeCursor = {
  readonly counts: Readonly<Record<string, number>>;
  readonly round: number;
  readonly unfinished: readonly ProgramUnfinishedCall[];
  readonly vm: InterruptedVmStep;
};

const programAdmission: DurableToolAdmission = {
  checkEntry(catalog, name, input) {
    if (name === SEARCH_TOOL_NAME) {
      if (catalog.excluded?.has(SEARCH_TOOL_NAME)) {
        return {
          code: "UNAVAILABLE",
          issue: `"${SEARCH_TOOL_NAME}" is not available in this call.`,
        };
      }
      const entry = catalog.get(SEARCH_TOOL_NAME);
      return entry !== undefined && isRunnableTool(entry)
        ? { entry, input: input ?? {} }
        : { code: "UNAVAILABLE", issue: `"${SEARCH_TOOL_NAME}" is not available in this session.` };
    }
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
  formatInputIssue: (catalog, entry, message) =>
    programInputIssue(catalog.callable, entry, message),
  async resolveOutputSchema(catalog, name, _entry, output) {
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
    return remote.protocol === "mcp" && isMcpContentBlockList(output)
      ? undefined
      : toOutputSchema(remote.schema);
  },
};

function readPendingVmCall(entry: unknown): PendingVmCall | undefined {
  if (
    !isObject(entry) ||
    typeof entry.id !== "string" ||
    typeof entry.interruptionId !== "string"
  ) {
    return undefined;
  }
  const name =
    typeof entry.name === "string" && entry.name.length > 0
      ? entry.name
      : entry.kind === "search"
        ? SEARCH_TOOL_NAME
        : undefined;
  if (name === undefined) return undefined;
  return {
    id: entry.id,
    input: (entry.input === undefined ? {} : entry.input) as JsonValue,
    interruptionId: entry.interruptionId,
    name,
  };
}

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
  const pending: PendingVmCall[] = [];
  for (const item of value.vm.pending) {
    const normalized = readPendingVmCall(item);
    if (normalized === undefined) return undefined;
    pending.push(normalized);
  }
  return {
    counts: value.counts as Readonly<Record<string, number>>,
    round: value.round,
    unfinished: value.unfinished as readonly ProgramUnfinishedCall[],
    vm: {
      continuation: value.vm.continuation,
      pending,
      status: "interrupted",
    },
  };
}

const initStats = (saved: CodeModeCursor | undefined) => ({
  counts: (saved === undefined ? {} : { ...saved.counts }) as Record<string, number>,
  unfinished: saved === undefined ? [] : saved.unfinished.map((item) => ({ ...item })),
});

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

function recordCallOutcome(
  counts: Record<string, number>,
  unfinished: ProgramUnfinishedCall[],
  tool: string,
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
      tool,
    });
  }
}

const formatProgramOutcome = (
  outcome:
    | { readonly error: string; readonly logs?: readonly string[] }
    | { readonly result: JsonValue; readonly logs?: readonly string[] },
  counts: Readonly<Record<string, number>>,
  unfinished: readonly ProgramUnfinishedCall[],
): JsonObject => ({
  ...programResult(
    "error" in outcome ? { ...outcome, error: programFailure(outcome.error, counts) } : outcome,
    counts,
  ),
  ...(unfinished.length > 0 && { notCompleted: unfinished.map((call) => ({ ...call })) }),
});

function codeModeOnCancel({ batches, cursor }: DurableCancelView): DurableCancelProjection {
  const { counts, unfinished } = initStats(readCodeModeCursor(cursor));
  for (const batch of batches) {
    for (const call of batch.calls) {
      recordCallOutcome(counts, unfinished, call.name, call.input, call.outcome);
    }
  }
  return {
    isError: true,
    output: formatProgramOutcome({ error: PROGRAM_STEERED_MESSAGE }, counts, unfinished),
  };
}

const codeModeBodies = new Map<number, DurableToolBody<CodeModeToolInput>>();

function codeModeBody(maxSubagents: number): DurableToolBody<CodeModeToolInput> {
  const existing = codeModeBodies.get(maxSubagents);
  if (existing !== undefined) return existing;
  const body: DurableToolBody<CodeModeToolInput> = async (input, ctx) => {
    const code = isObject(input) && typeof input.js === "string" ? input.js : "";
    const signingKey = await ctx.step("key", () => randomBytes(32).toString("base64url"));
    const savedCursor = readCodeModeCursor(ctx.cursor.read());
    const { counts, unfinished } = initStats(savedCursor);
    let savedVm = savedCursor?.vm;
    let continuation: string | undefined;
    let resolutions: readonly {
      readonly interruptionId: string;
      readonly value: DurableToolOutcome;
    }[] = [];
    let previousBatchId: string | undefined;
    const isSteered = () => ctx.steeringSignal?.aborted === true;
    const failProgram = (error: string, logs?: readonly string[]): never =>
      ctx.fail(
        formatProgramOutcome({ error, ...(logs !== undefined && { logs }) }, counts, unfinished),
        error,
      );

    const runVmRound = async () => {
      const pendingByIndex = new Map<number, Omit<PendingVmCall, "interruptionId">>();
      const guard = (
        request: ProgramRequest,
        label: string,
        run: () => Promise<JsonValue> | JsonValue,
      ) => {
        if (request.resumed !== undefined) {
          const settled = request.resumed.resolution as DurableToolOutcome;
          if (settled.ok) return settled.value;
          throw new ProgramCallError(settled.message);
        }
        if (isSteered()) throw new ProgramCallError(PROGRAM_STEERED_MESSAGE);
        if (request.index > PROGRAM_MAX_CALLS) {
          throw new ProgramCallError(
            `EXECUTE_CALL_LIMIT_REACHED: a program may make at most ${String(PROGRAM_MAX_CALLS)} calls; "${label}" was not called.`,
          );
        }
        return run();
      };
      const queue = (request: ProgramRequest, name: string, rawInput: unknown) => {
        pendingByIndex.set(request.index, {
          id: String(request.index),
          input: toJsonValue(rawInput ?? {}),
          name,
        });
        return request.interrupt();
      };
      const outcome = await runProgramSandbox({
        abortSignal: ctx.signal,
        callId: ctx.callId,
        code,
        errorName: "ToolError",
        handlers: {
          call: {
            handle: async (request, payload) => {
              if (request.resumed !== undefined) return guard(request, "", () => null);
              if (!isObject(payload) || typeof payload.name !== "string" || payload.name === "") {
                throw new ProgramCallError(
                  "Call a tool as tools.<name>(input), by its exact name.",
                );
              }
              const name = payload.name;
              return guard(request, name, () => {
                if (name === SEARCH_TOOL_NAME) {
                  throw new ProgramCallError(
                    `"${name}" can't be called from a program; use search({ query }).`,
                  );
                }
                return queue(request, name, payload.input);
              });
            },
            label: "tools call",
          },
          search: {
            handle: async (request, payload) =>
              guard(request, "search", async () => {
                const searchInput = isObject(payload) ? payload.input : undefined;
                const policy = ctx.toolPolicy(SEARCH_TOOL_NAME);
                if (policy === "excluded") {
                  throw new ProgramCallError(
                    `"${SEARCH_TOOL_NAME}" is not available in this call.`,
                  );
                }
                if (policy === "open") {
                  try {
                    const direct = await ctx.runOpenTool?.(SEARCH_TOOL_NAME, searchInput);
                    if (direct !== undefined) return direct.value;
                    return toJsonValue(
                      await searchDirectoryCatalog({
                        ctx: activeAlsContext(),
                        directory: ctx.toolDirectory,
                        input: (searchInput ?? {}) as {
                          readonly limit?: number;
                          readonly query?: string;
                        },
                      }),
                    );
                  } catch (error) {
                    throw new ProgramCallError(toErrorMessage(error));
                  }
                }
                return queue(request, SEARCH_TOOL_NAME, searchInput);
              }),
            label: "search()",
          },
        },
        prelude: PROGRAM_TOOL_PRELUDE,
        resume: continuation === undefined ? undefined : { continuation, resolutions },
        security: { maxAgeMs: CONTINUATION_MAX_AGE_MS, signingKey },
      });
      if (outcome.status !== "interrupted") return outcome;
      return {
        continuation: outcome.continuation,
        pending: outcome.pending.map(({ index, interruptionId }) => {
          const entry = pendingByIndex.get(index);
          if (entry === undefined) {
            throw new Error(`Program call ${String(index)} stopped the program without a reason.`);
          }
          return { ...entry, interruptionId };
        }),
        status: "interrupted" as const,
      };
    };

    try {
      let remainingTimeoutMs = PROGRAM_TIMEOUT_MS;
      for (let round = savedCursor?.round ?? 0; ; round += 1) {
        if (isSteered()) failProgram(PROGRAM_STEERED_MESSAGE);
        if (remainingTimeoutMs <= 0) {
          failProgram(`Program timed out after ${String(PROGRAM_TIMEOUT_MS)} ms.`);
        }
        const roundStart = Date.now();
        let vm = savedVm;
        savedVm = undefined;
        if (vm === undefined) {
          const stepResult = await runVmRound();
          remainingTimeoutMs -= Math.max(0, Date.now() - roundStart);
          if (stepResult.status === "completed") {
            return formatProgramOutcome(
              { logs: stepResult.logs, result: stepResult.result },
              counts,
              unfinished,
            );
          }
          if (stepResult.status === "failed") return failProgram(stepResult.error, stepResult.logs);
          vm = stepResult;
          await ctx.cursor.save(
            {
              counts: { ...counts },
              round,
              unfinished: unfinished.map((item) => ({ ...item })),
              vm,
            } satisfies CodeModeCursor,
            { ...(previousBatchId !== undefined && { compactBatchesBefore: [previousBatchId] }) },
          );
        }
        if (isSteered()) failProgram(PROGRAM_STEERED_MESSAGE);
        if (remainingTimeoutMs <= 0) {
          failProgram(`Program timed out after ${String(PROGRAM_TIMEOUT_MS)} ms.`);
        }
        const batchId = `batch:${String(round)}`;
        const batchStart = Date.now();
        const outcomes = await ctx.callTools(
          batchId,
          vm.pending.map(({ id, input: callInput, name }) => ({
            id,
            input: callInput,
            kind: "call",
            name,
          })),
          {
            maxConcurrency: PROGRAM_MAX_INLINE_CALLS,
            maxSubagents,
            timeoutMs: remainingTimeoutMs,
          },
        );
        remainingTimeoutMs -= Math.max(0, Date.now() - batchStart);
        vm.pending.forEach((entry, i) =>
          recordCallOutcome(counts, unfinished, entry.name, entry.input, outcomes[i]!),
        );
        continuation = vm.continuation;
        resolutions = vm.pending.map(({ interruptionId }, i) => ({
          interruptionId,
          value: outcomes[i]!,
        }));
        previousBatchId = batchId;
      }
    } catch (error) {
      if (error instanceof DurableJournalLimitError || error instanceof DurableBatchTimeoutError)
        failProgram(toErrorMessage(error));
      throw error;
    }
  };
  codeModeBodies.set(maxSubagents, body);
  return body;
}

export function codeModeTool(
  options?: Pick<CodeModeHarnessOptions, "maxSubagents"> & {
    readonly exclude?: readonly string[];
  },
): ToolDefinition<CodeModeToolInput, JsonValue> {
  const { exclude, maxSubagents } = parseWorkflowProgramOptions({
    ...(options?.exclude !== undefined && { exclude: options.exclude }),
    maxSubagents: options?.maxSubagents ?? DEFAULT_WORKFLOW_PROGRAM_MAX_SUBAGENTS,
    tools: true,
  });
  const excludedSet = exclude === undefined ? undefined : new Set(exclude);
  const admission: DurableToolAdmission =
    excludedSet === undefined
      ? programAdmission
      : {
          ...programAdmission,
          checkEntry: (catalog, name, entry) => {
            if (excludedSet.has(name)) {
              return {
                code: "UNAVAILABLE" as const,
                issue: `Tool "${name}" is excluded from this program; call it directly instead.`,
              };
            }
            return programAdmission.checkEntry!(catalog, name, entry);
          },
        };
  const description = [
    "Run an async JavaScript function body in the foreground that calls your tools, connections, and agents, and returns one JSON-serializable value.",
    "Runs in the foreground: the current turn waits until the program finishes and receives its result directly.",
    'Call any callable tool, connection tool, or agent by its flat catalog name as `await tools.<name>(input)` (use `tools["name"](input)` when the name is not an identifier).',
    ...(exclude === undefined
      ? []
      : ["Some tools and agents are unavailable in this program. Call those directly instead."]),
    "Call `await search({ query })` to find tools that are not in your tool list.",
    "`await ctx.agent(name, { message, outputSchema? })` is available as an alias for `await tools[name](...)` (also accepts `model` and `reasoning` when the target tool declares them, such as `agent({ models })`).",
    "Each call resolves to the tool's output (or an agent's reply, or a value matching `outputSchema` when provided); a failed or rejected call throws.",
    "Start independent calls together with `Promise.all` so concurrent work runs together and approvals are requested at once, and await every call before returning.",
    "There is no fetch, file system, timers, or imports. `console.log` output is captured and returned with the result.",
    `The program may make at most ${String(PROGRAM_MAX_CALLS)} total calls and invoke at most ${String(maxSubagents)} agents.`,
  ].join(" ");
  return Object.assign(
    defineDurableTool<CodeModeToolInput>({
      admission,
      description,
      inputSchema: codeModeInputSchema,
      onCancel: codeModeOnCancel,
      onSteer: "cancel",
      program: { ...(exclude !== undefined && { exclude }), maxSubagents, tools: true },
      run: codeModeBody(maxSubagents),
      toModelOutput: truncateProgramModelOutput,
    }),
    { [FRAMEWORK_TOOL]: true },
  );
}

export function programFields(
  workflowProgram: WorkflowProgramOptions | undefined,
): ReturnType<typeof liveRegistrationFields> {
  if (workflowProgram === undefined) return {};
  if (workflowProgram.tools !== true) return { workflowProgram };
  return liveRegistrationFields(
    registrationOf(
      codeModeTool({
        ...(workflowProgram.exclude !== undefined && { exclude: workflowProgram.exclude }),
        maxSubagents: workflowProgram.maxSubagents,
      }),
    ),
  );
}

export function codeModeHarness(options?: CodeModeHarnessOptions): Harness {
  return defineHarness({
    provideTools: {
      [options?.name ?? "workflow"]: codeModeTool(
        options?.maxSubagents === undefined ? undefined : { maxSubagents: options.maxSubagents },
      ),
    },
  });
}
