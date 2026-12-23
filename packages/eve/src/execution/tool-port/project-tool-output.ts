import type { ModelMessage, ToolResultPart } from "ai";

import type { AttachmentStager } from "#context/core-host.js";
import type { ContextAccessor } from "#context/key.js";
import { createLogger } from "#context/logging.js";
import { harnessObserverContext } from "#definitions/harness/context.js";
import { hasStage, runProjectToolOutput, type HarnessStack } from "#definitions/harness/stack.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import {
  asErrorModelOutput,
  authoredToolOutputs,
  skipProjectionOutputs,
  toolCallModelOutput,
} from "#execution/tool-port/tool-call-io.js";
import {
  normalizeToolModelOutput,
  type ToolModelOutputContextOptions,
} from "#execution/tool-port/tool-model-output.js";
import {
  isDetachingResumable,
  startsTasks,
  type HarnessToolDefinition,
} from "#harness/execute-tool.js";
import type { HarnessToolLookup } from "#harness/types.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import type { ErrorInfo } from "#protocol/session-events/envelope.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { estimateBase64ByteLength, utf8ByteLength } from "#shared/bytes.js";
import type { HarnessToolResultOutcome } from "#shared/harness-definition.js";
import { definedFields } from "#shared/objects.js";
import {
  defaultToolModelOutput,
  type ToolModelOutput,
  type ToolModelOutputPart,
} from "#tools/model-output.js";

const log = /*#__PURE__*/ createLogger("harness.project-tool-output");

export const MAX_INLINE_HISTORY_FILE_BYTES = 3 * 1024 * 1024;
export const MAX_INLINE_HISTORY_RESULT_BYTES = 10 * 1024 * 1024;

type Out = ToolResultPart["output"];
type Part = Extract<Out, { type: "content" }>["value"][number];

export interface ProjectToolOutputScope {
  readonly attachments: AttachmentStager;
  readonly ctx: ContextAccessor;
  readonly history: readonly ModelMessage[];
  readonly stack: HarnessStack;
  readonly view?: SessionView;
}

export const toolOutputScope = (
  r: Pick<StepRuntime, "config" | "ctx" | "hostPorts">,
  s: Pick<SessionStore, "session" | "view">,
): ProjectToolOutputScope =>
  definedFields({
    attachments: r.hostPorts.host.attachments,
    ctx: r.ctx,
    history: typeof s.session === "function" ? s.session().history : [],
    stack: r.config.harness,
    view: typeof s.view === "function" ? s.view().projection.view : undefined,
  });

const inlineDataOf = (p: Part) => {
  const r = p as Record<string, unknown>;
  const d = r.type === "file" ? (r.data as Record<string, unknown> | undefined) : undefined;
  const data =
    d?.type === "data"
      ? d.data
      : r.type === "file-data" || r.type === "image-data" || r.type === "media"
        ? r.data
        : undefined;
  return typeof data === "string" && typeof r.mediaType === "string"
    ? {
        data,
        filename: typeof r.filename === "string" ? r.filename : undefined,
        mediaType: r.mediaType,
      }
    : undefined;
};

const decodedBytes = (data: string) => {
  const i = data.startsWith("data:") ? data.indexOf(",") : -1;
  if (i >= 0 && !data.slice(5, i).endsWith(";base64")) return data.length - i - 1;
  return estimateBase64ByteLength(i >= 0 ? data.slice(i + 1) : data);
};

function toContentView(value: readonly Part[]): ToolModelOutput {
  const parts: ToolModelOutputPart[] = [];
  for (const p of value) {
    const r = p as Record<string, unknown>;
    const info = inlineDataOf(p);
    const d = r.type === "file" ? (r.data as Record<string, unknown> | undefined) : undefined;
    const u = typeof r.mediaType === "string" && d?.type === "url" ? d.url : undefined;
    const url = u instanceof URL ? u.href : typeof u === "string" ? u : undefined;
    if (r.type === "text" && typeof r.text === "string") parts.push({ text: r.text, type: "text" });
    else if (info || url !== undefined) {
      parts.push(
        definedFields({
          data: info
            ? ({ data: info.data, type: "data" } as const)
            : ({ type: "url", url: url! } as const),
          filename: typeof r.filename === "string" ? r.filename : undefined,
          mediaType: (info?.mediaType ?? r.mediaType) as string,
          type: "file" as const,
        }),
      );
    }
  }
  return parts.length ? { type: "content", value: parts } : { type: "text", value: "" };
}

const outcomeOf = (output: Out | ToolModelOutput): HarnessToolResultOutcome =>
  output.type === "execution-denied" ? "denied" : output.type.startsWith("error-") ? "error" : "ok";

function mayExceedJsonByteLimit(value: unknown, limit: number): boolean {
  let estimate = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      estimate += current.length * 6 + 3;
    } else if (current === null || typeof current !== "object") {
      estimate += 26;
    } else if (
      "toJSON" in current &&
      typeof (current as { toJSON?: unknown }).toJSON === "function"
    ) {
      return true;
    } else if (Array.isArray(current)) {
      estimate += 3;
      for (let i = current.length - 1; i >= 0; i -= 1) stack.push(current[i]);
    } else {
      estimate += 3;
      for (const [k, v] of Object.entries(current)) {
        estimate += k.length * 6 + 5;
        stack.push(v);
      }
    }
    if (estimate > limit) return true;
  }
  return false;
}

function capOversizedText(
  value: string,
  toolName: string,
  label: "tool error output" | "tool output",
): string | undefined {
  if (value.length * 4 <= MAX_INLINE_HISTORY_RESULT_BYTES) return undefined;
  const bytes = utf8ByteLength(value);
  if (bytes <= MAX_INLINE_HISTORY_RESULT_BYTES) return undefined;
  log.warn(`${label} exceeds inline history limit`, { bytes, toolName });
  const suffix = `\n[truncated: ${label} (${bytes} bytes) exceeded the inline history limit]`;
  const maxBytes = MAX_INLINE_HISTORY_RESULT_BYTES - utf8ByteLength(suffix);
  let lo = 0;
  let hi = Math.min(value.length, Math.max(0, maxBytes));
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (utf8ByteLength(value.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  if (
    lo > 0 &&
    lo < value.length &&
    value.charCodeAt(lo - 1) >= 0xd800 &&
    value.charCodeAt(lo - 1) <= 0xdbff
  ) {
    lo -= 1;
  }
  return `${value.slice(0, lo)}${suffix}`;
}

function capInlineOutput(output: Out, toolName: string): Out {
  switch (output.type) {
    case "error-text": {
      const capped = capOversizedText(output.value, toolName, "tool error output");
      return capped === undefined ? output : { type: "error-text", value: capped };
    }
    case "error-json": {
      if (!mayExceedJsonByteLimit(output.value, MAX_INLINE_HISTORY_RESULT_BYTES)) return output;
      const text = JSON.stringify(output.value) ?? "";
      const capped = capOversizedText(text, toolName, "tool error output");
      return capped === undefined ? output : { type: "error-text", value: capped };
    }
    case "text": {
      const capped = capOversizedText(output.value, toolName, "tool output");
      return capped === undefined ? output : { type: "text", value: capped };
    }
    case "json": {
      if (!mayExceedJsonByteLimit(output.value, MAX_INLINE_HISTORY_RESULT_BYTES)) return output;
      const text = JSON.stringify(output.value) ?? "";
      const capped = capOversizedText(text, toolName, "tool output");
      return capped === undefined ? output : { type: "text", value: capped };
    }
    case "execution-denied": {
      if (output.reason === undefined) return output;
      const capped = capOversizedText(output.reason, toolName, "tool error output");
      return capped === undefined ? output : { reason: capped, type: "execution-denied" };
    }
    case "content": {
      let changed = false;
      const next = output.value.map((part): Part => {
        if (part.type === "text" && typeof part.text === "string") {
          const capped = capOversizedText(part.text, toolName, "tool output");
          if (capped !== undefined) {
            changed = true;
            return { ...part, text: capped };
          }
        }
        return part;
      });
      return changed ? { ...output, value: next } : output;
    }
    default: {
      const _exhaustive: never = output;
      return _exhaustive;
    }
  }
}

function errorInfoFromOutput(output: Out | ToolModelOutput): ErrorInfo | undefined {
  if (output.type === "error-text") {
    return { code: "ACTION_RESULT_FAILED", message: output.value };
  }
  if (output.type === "error-json") {
    const value = output.value;
    if (value !== null && typeof value === "object") {
      const rec = value as Record<string, unknown>;
      if (
        typeof rec.code === "string" &&
        rec.code.length > 0 &&
        typeof rec.message === "string" &&
        rec.message.length > 0
      ) {
        return { code: rec.code, message: rec.message };
      }
    }
    const serialized = JSON.stringify(value);
    return {
      code: "ACTION_RESULT_FAILED",
      message:
        typeof serialized === "string" && serialized.length > 0 ? serialized : "Action failed.",
    };
  }
  return undefined;
}

export const projectModelOutput = (
  scope: Pick<ProjectToolOutputScope, "ctx" | "history" | "stack" | "view">,
  input: {
    readonly authoredProjection: boolean;
    readonly callId: string;
    readonly error?: ErrorInfo;
    readonly outcome?: HarnessToolResultOutcome;
    readonly output: ToolModelOutput;
    readonly toolInput?: unknown;
    readonly toolName: string;
    readonly withStorage?: boolean;
  },
) => {
  const outcome = input.outcome ?? outcomeOf(input.output);
  const callRow = scope.view?.calls[input.callId];
  const toolInput = input.toolInput !== undefined ? input.toolInput : callRow?.input;
  const error =
    input.error ??
    (outcome === "error"
      ? (callRow?.error ?? callRow?.inputError ?? errorInfoFromOutput(input.output))
      : undefined);
  return runProjectToolOutput(
    scope.stack,
    (storage) =>
      definedFields({
        ...harnessObserverContext(
          scope.ctx,
          definedFields({ history: scope.history, view: scope.view }),
        ),
        authoredProjection: input.authoredProjection,
        callId: input.callId,
        error,
        outcome,
        storage: input.withStorage === false ? undefined : storage,
        toolInput,
        toolName: input.toolName,
      }),
    input.output,
  );
};

export async function projectAndFinalizeToolOutput(
  scope: ProjectToolOutputScope,
  input: {
    readonly authoredProjection?: boolean;
    readonly callId: string;
    readonly definition?: HarnessToolDefinition;
    readonly error?: ErrorInfo;
    readonly outcome?: HarnessToolResultOutcome;
    readonly output: Out;
    readonly toolInput?: unknown;
    readonly toolName: string;
  },
): Promise<Out> {
  const { callId, definition, output, toolName } = input;
  const outcome = input.outcome ?? outcomeOf(output);
  let current = output;
  let mode: "sandbox" | "inline" = "inline";
  if (
    !skipProjectionOutputs.has(output) &&
    toolName !== REPLY_TOOL_NAME &&
    !definition?.frameworkAction &&
    (!startsTasks(definition) || isDetachingResumable(definition)) &&
    scope.stack !== undefined &&
    hasStage(scope.stack, "toolResult")
  ) {
    const view: ToolModelOutput =
      output.type === "content"
        ? toContentView(output.value)
        : output.type === "text" || output.type === "json" || output.type === "error-text"
          ? output
          : output.type === "error-json"
            ? { type: "json", value: output.value }
            : output.type === "execution-denied"
              ? { type: "text", value: output.reason ?? "" }
              : { type: "text", value: "" };
    const callRow = scope.view?.calls[callId];
    const resolvedError =
      input.error ??
      (outcome === "error"
        ? (callRow?.error ?? callRow?.inputError ?? errorInfoFromOutput(output))
        : undefined);
    const projected = await projectModelOutput(scope, {
      authoredProjection:
        input.authoredProjection ??
        (authoredToolOutputs.has(output) || definition?.toModelOutput !== undefined),
      callId,
      ...(resolvedError !== undefined && { error: resolvedError }),
      outcome,
      output: view,
      ...(input.toolInput !== undefined && { toolInput: input.toolInput }),
      toolName,
    });
    mode = projected.inlineFileStorage;
    if (projected.output !== view) {
      const normalized = normalizeToolModelOutput({
        allowSandboxUrls: true,
        output: projected.output,
        toolCallId: callId,
        toolName,
      });
      if (output.type === "execution-denied") {
        if (normalized.type === "text" || normalized.type === "error-text") {
          current =
            normalized.value !== "" || output.reason !== undefined
              ? { reason: normalized.value, type: "execution-denied" }
              : { type: "execution-denied" };
        } else if (normalized.type === "json") {
          current = { reason: JSON.stringify(normalized.value), type: "execution-denied" };
        } else {
          const text = normalized.value
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n");
          current =
            text !== "" || output.reason !== undefined
              ? { reason: text, type: "execution-denied" }
              : { type: "execution-denied" };
        }
      } else if (output.type === "error-json" || output.type === "error-text") {
        if (normalized.type === "text" || normalized.type === "error-text") {
          current = { type: "error-text", value: normalized.value };
        } else if (normalized.type === "json") {
          current = { type: "error-json", value: normalized.value };
        } else {
          const text = normalized.value
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n");
          current = { type: "error-text", value: text };
        }
      } else {
        current = normalized as Out;
      }
    }
  }
  current = capInlineOutput(current, toolName);
  if (current.type !== "content" || !current.value.some(inlineDataOf)) return current;
  const [stagedMsg] = await scope.attachments.stageToolResultMedia(
    [
      {
        content: [{ output: current, toolCallId: callId, toolName, type: "tool-result" }],
        role: "tool",
      },
    ],
    scope.ctx,
    { mode },
  );
  const stagedPart = stagedMsg?.role === "tool" ? stagedMsg.content[0] : undefined;
  const base = stagedPart?.type === "tool-result" ? stagedPart.output : current;
  if (base.type !== "content") return base;
  let total = 0;
  let changed = false;
  const next = base.value.map((part): Part => {
    const info = inlineDataOf(part);
    if (!info) return part;
    const bytes = decodedBytes(info.data);
    if (
      bytes <= MAX_INLINE_HISTORY_FILE_BYTES &&
      total + bytes <= MAX_INLINE_HISTORY_RESULT_BYTES
    ) {
      total += bytes;
      return part;
    }
    log.warn("inline file exceeds history limit", { bytes, mediaType: info.mediaType, toolName });
    changed = true;
    return {
      text: `Returned file ${info.filename ?? "file"} (${info.mediaType}, ${bytes} bytes) exceeded the inline history limit and could not be stored in a sandbox.`,
      type: "text",
    };
  });
  return changed ? { ...base, value: next } : base;
}

export interface ProjectToolSettlementInput {
  readonly callId: string;
  readonly contextOptions?: ToolModelOutputContextOptions;
  readonly ctx: Pick<ContextAccessor, "get" | "set">;
  readonly definition?: HarnessToolDefinition;
  readonly error?: ErrorInfo;
  readonly isError?: boolean;
  readonly output: unknown;
  readonly projectErrorOutput?: boolean;
  readonly raw?: boolean;
  readonly scope?: ProjectToolOutputScope;
  readonly toolInput?: unknown;
  readonly toolName: string;
}

export async function projectToolSettlement(input: ProjectToolSettlementInput): Promise<Out> {
  const { callId, definition, output, scope, toolName } = input;
  const isError = input.isError === true;
  const useDefinition =
    input.raw !== true &&
    definition !== undefined &&
    (!startsTasks(definition) || isDetachingResumable(definition)) &&
    (!isError || input.projectErrorOutput === true);
  let projected: Out;
  if (useDefinition) {
    const base = await toolCallModelOutput(
      input.ctx,
      definition,
      output,
      callId,
      input.contextOptions,
    );
    projected = isError ? asErrorModelOutput(base) : base;
  } else if (typeof output === "string") {
    projected = { type: isError ? "error-text" : "text", value: output };
  } else {
    const normalized = normalizeToolModelOutput({
      output: defaultToolModelOutput(output),
      toolCallId: callId,
      toolName,
    });
    projected = isError ? asErrorModelOutput(normalized) : normalized;
  }
  if (scope === undefined || input.raw === true) return projected;
  return await projectAndFinalizeToolOutput(scope, {
    callId,
    definition,
    ...(input.error !== undefined && { error: input.error }),
    output: projected,
    ...(input.toolInput !== undefined && { toolInput: input.toolInput }),
    toolName,
  });
}

export async function finalizeToolResultMessages<T extends ModelMessage>(
  messages: readonly T[],
  scope: ProjectToolOutputScope,
  tools?: HarnessToolLookup,
): Promise<T[]> {
  if (!messages.some((m) => m.role === "tool")) return [...messages];
  const callInputs = new Map<string, unknown>();
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part.type === "tool-call") callInputs.set(part.toolCallId, part.input);
    }
  }
  return Promise.all(
    messages.map(async (m) => {
      if (m.role !== "tool") return m;
      let changed = false;
      const content = await Promise.all(
        m.content.map(async (p) => {
          if (p.type !== "tool-result") return p;
          const out = await projectAndFinalizeToolOutput(scope, {
            callId: p.toolCallId,
            definition: tools?.get(p.toolName),
            output: p.output,
            ...(callInputs.has(p.toolCallId) && { toolInput: callInputs.get(p.toolCallId) }),
            toolName: p.toolName,
          });
          if (out === p.output) return p;
          changed = true;
          return { ...p, output: out };
        }),
      );
      return changed ? ({ ...m, content } as T) : m;
    }),
  );
}
