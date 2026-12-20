import type { ModelMessage, ToolResultPart } from "ai";

import type { AttachmentStager } from "#context/core-host.js";
import type { ContextAccessor } from "#context/key.js";
import { createLogger } from "#context/logging.js";
import { harnessObserverContext } from "#definitions/harness/context.js";
import { hasStage, runProjectToolOutput, type HarnessStack } from "#definitions/harness/stack.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import { authoredToolOutputs, skipProjectionOutputs } from "#execution/tool-port/tool-call-io.js";
import { normalizeToolModelOutput } from "#execution/tool-port/tool-model-output.js";
import { startsTasks, type HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessToolLookup } from "#harness/types.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { definedFields } from "#shared/objects.js";
import type { ToolModelOutput, ToolModelOutputPart } from "#tools/model-output.js";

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

const decodedBytes = (data: string): number => {
  const i = data.startsWith("data:") ? data.indexOf(",") : -1;
  if (i >= 0 && !data.slice(5, i).endsWith(";base64")) return data.length - i - 1;
  const s = (i >= 0 ? data.slice(i + 1) : data).replace(/\s+/g, "");
  return Math.max(0, ((s.length * 3) >> 2) - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0));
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

export const projectModelOutput = (
  scope: Pick<ProjectToolOutputScope, "ctx" | "history" | "stack" | "view">,
  input: {
    readonly authoredProjection: boolean;
    readonly callId: string;
    readonly output: ToolModelOutput;
    readonly toolName: string;
    readonly withStorage?: boolean;
  },
) =>
  runProjectToolOutput(
    scope.stack,
    (storage) =>
      definedFields({
        ...harnessObserverContext(
          scope.ctx,
          definedFields({ history: scope.history, view: scope.view }),
        ),
        authoredProjection: input.authoredProjection,
        callId: input.callId,
        storage: input.withStorage === false ? undefined : storage,
        toolName: input.toolName,
      }),
    input.output,
  );

export async function projectAndFinalizeToolOutput(
  scope: ProjectToolOutputScope,
  input: {
    readonly authoredProjection?: boolean;
    readonly callId: string;
    readonly definition?: HarnessToolDefinition;
    readonly output: Out;
    readonly toolName: string;
  },
): Promise<Out> {
  const { callId, definition, output, toolName } = input;
  let current = output;
  let mode: "sandbox" | "inline" = "inline";
  if (
    !output.type.startsWith("error-") &&
    output.type !== "execution-denied" &&
    !skipProjectionOutputs.has(output) &&
    toolName !== REPLY_TOOL_NAME &&
    !definition?.frameworkAction &&
    !startsTasks(definition) &&
    hasStage(scope.stack, "projectToolOutput")
  ) {
    const view: ToolModelOutput =
      output.type === "content"
        ? toContentView(output.value)
        : output.type === "text" || output.type === "json"
          ? output
          : { type: "text", value: "" };
    const projected = await projectModelOutput(scope, {
      authoredProjection:
        input.authoredProjection ??
        (authoredToolOutputs.has(output) || definition?.toModelOutput !== undefined),
      callId,
      output: view,
      toolName,
    });
    mode = projected.inlineFileStorage;
    if (projected.output !== view) {
      current = normalizeToolModelOutput({
        allowSandboxUrls: true,
        output: projected.output,
        toolCallId: callId,
        toolName,
      }) as Out;
    }
  }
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
  if (base.type !== "content" || !base.value.some(inlineDataOf)) return base;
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

export async function finalizeToolResultMessages<T extends ModelMessage>(
  messages: readonly T[],
  scope: ProjectToolOutputScope,
  tools?: HarnessToolLookup,
): Promise<T[]> {
  if (!messages.some((m) => m.role === "tool")) return [...messages];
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
