import { createLogger } from "#context/logging.js";
import { SUBAGENT_SESSION_MARKER } from "#embed/core-subagents.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import { EVE_SESSION_ID_HEADER } from "#protocol/session-http.js";
import { activeTurn, waiting } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { Delivery } from "#shared/delivery.js";
import type { Answer } from "#shared/input.js";
import type { MessageContent, MessagePart } from "#shared/message-content.js";
import { normalizeAndSpillMessageContent, resolveAttachmentLimits } from "./attachments.js";
import type { AuthorizedCaller, FetchHandler, SessionAccessPolicy } from "./fetch-handler.js";
import { callerToSessionAuth, readLimitedJsonObject } from "./http-security.js";
import { getRuntimeBackend } from "./internal.js";
import type { EveRuntime } from "./types.js";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const utf8 = new TextEncoder();
const uiStreamLog = createLogger("eve.runtime.ui-message-stream");

type UIFinishReason =
  | "stop"
  | "length"
  | "content-filter"
  | "tool-calls"
  | "error"
  | "interrupted"
  | "other";

type WireUIMessageChunk =
  | { readonly type: "start"; readonly messageId?: string }
  | { readonly type: "start-step" }
  | { readonly type: "finish-step" }
  | { readonly type: "text-start"; readonly id: string }
  | { readonly type: "text-delta"; readonly id: string; readonly delta: string }
  | { readonly type: "text-end"; readonly id: string }
  | { readonly type: "reasoning-start"; readonly id: string }
  | { readonly type: "reasoning-delta"; readonly id: string; readonly delta: string }
  | { readonly type: "reasoning-end"; readonly id: string }
  | { readonly type: "file"; readonly url: string; readonly mediaType: string }
  | {
      readonly type: "tool-input-start";
      readonly toolCallId: string;
      readonly toolName: string;
    }
  | {
      readonly type: "tool-input-delta";
      readonly toolCallId: string;
      readonly inputTextDelta: string;
    }
  | {
      readonly type: "tool-input-available";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly input: unknown;
      readonly title?: string;
    }
  | {
      readonly type: "tool-input-error";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly input: unknown;
      readonly errorText: string;
      readonly title?: string;
    }
  | {
      readonly type: "tool-approval-request";
      readonly approvalId: string;
      readonly toolCallId: string;
      readonly reason?: string;
    }
  | {
      readonly type: "tool-approval-response";
      readonly approvalId: string;
      readonly approved: boolean;
      readonly reason?: string;
    }
  | {
      readonly type: "tool-output-available";
      readonly toolCallId: string;
      readonly output: unknown;
      readonly preliminary?: boolean;
    }
  | {
      readonly type: "tool-output-error";
      readonly toolCallId: string;
      readonly errorText: string;
    }
  | { readonly type: "tool-output-denied"; readonly toolCallId: string }
  | { readonly type: `data-${string}`; readonly id?: string; readonly data: unknown }
  | { readonly type: "error"; readonly errorText: string }
  | { readonly type: "abort"; readonly reason?: string }
  | {
      readonly type: "finish";
      readonly finishReason?: UIFinishReason;
      readonly messageMetadata?: EveUIMessageMetadata;
    };

interface KnownCallInfo {
  readonly toolName: string;
  readonly input: unknown;
  readonly title?: string;
  readonly hidden?: boolean;
}

function accumulateUIMessageUsage(
  prev: EveUIMessageUsage | undefined,
  next: Usage,
): EveUIMessageUsage {
  const inputTokens = (prev?.inputTokens ?? 0) + next.inputTokens;
  const outputTokens = (prev?.outputTokens ?? 0) + next.outputTokens;
  const cacheReadTokens = (prev?.cacheReadTokens ?? 0) + next.cacheReadTokens;
  const cacheWriteTokens = (prev?.cacheWriteTokens ?? 0) + next.cacheWriteTokens;
  const costUsd =
    prev?.costUsd !== undefined || next.costUsd !== undefined
      ? (prev?.costUsd ?? 0) + (next.costUsd ?? 0)
      : undefined;
  return {
    ...(cacheReadTokens > 0 && { cacheReadTokens }),
    ...(cacheWriteTokens > 0 && { cacheWriteTokens }),
    ...(costUsd !== undefined && { costUsd }),
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

function buildMessageMetadata(
  modelId: string | undefined,
  usage: EveUIMessageUsage | undefined,
): EveUIMessageMetadata | undefined {
  if (modelId === undefined && usage === undefined) return undefined;
  return {
    ...(modelId !== undefined && { modelId }),
    ...(usage !== undefined && { usage }),
  };
}

/** Input accepted by {@link toUIMessageStreamResponse}: either a {@link Delivery} or an event stream. */
export type UIMessageStreamSource = Delivery | AsyncIterable<SessionStreamEvent>;

/** Options accepted by {@link toUIMessageStreamResponse}. */
export interface UIMessageStreamResponseOptions {
  /** Optional assistant message ID included on the initial `start` chunk. */
  readonly messageId?: string;
  /** Additional HTTP headers merged onto the SSE response. */
  readonly headers?:
    | Headers
    | Readonly<Record<string, string>>
    | readonly (readonly [string, string])[];
  /** HTTP status code for the response. Defaults to `200`. */
  readonly status?: number;
  /** Aborts reading from the underlying eve event stream. */
  readonly signal?: AbortSignal;
  /** Emit reasoning parts (`reasoning-start`/`reasoning-delta`/`reasoning-end`). Defaults to `true`. */
  readonly sendReasoning?: boolean;
  /** Optional session ID attached via the `x-eve-session-id` header. */
  readonly sessionId?: string;
}

/** Context passed to {@link UIMessageHandlerOptions.resolveSessionId}. */
export interface UIMessageHandlerSessionContext {
  /** HTTP method of the incoming request (`"GET"` or `"POST"`). */
  readonly method: "GET" | "POST";
  /** Parsed JSON request body on `POST` requests. */
  readonly body?: Readonly<Record<string, unknown>>;
}

/** Options accepted by {@link createUIMessageHandler}. Fail-closed: pass `authorize` + `canAccessSession`, or `public: true`. */
export type UIMessageHandlerOptions = {
  /** Custom session ID resolver overriding body `id` / query `id` / `/:id/stream` extraction. */
  readonly resolveSessionId?: (
    request: Request,
    context: UIMessageHandlerSessionContext,
  ) => Promise<string | undefined> | string | undefined;
  /** Emit reasoning chunks in the UI Message Stream. Defaults to `true`. */
  readonly sendReasoning?: boolean;
  /** Additional HTTP headers merged onto streaming responses. */
  readonly headers?:
    | Headers
    | Readonly<Record<string, string>>
    | readonly (readonly [string, string])[];
} & (
  | {
      /** Authenticates each incoming request. Returning `null` or `undefined` rejects with `401`. */
      readonly authorize: (
        request: Request,
      ) => Promise<AuthorizedCaller | null | undefined> | AuthorizedCaller | null | undefined;
      /** Per-session authorization check run after `authorize()` (returning `false` yields `403`), or `"any"` to explicitly allow all authenticated callers. */
      readonly canAccessSession: SessionAccessPolicy;
      readonly public?: never;
    }
  | {
      /** Explicitly allows unauthenticated requests (for local demos, tests, or browser-local handlers). */
      readonly public: true;
      readonly authorize?: never;
      readonly canAccessSession?: never;
    }
);

export type UIMessageRouteOptions = UIMessageHandlerOptions;

interface InternalStreamOptions extends UIMessageStreamResponseOptions {
  readonly knownCalls?: ReadonlyMap<string, KnownCallInfo>;
}

function isDelivery(source: UIMessageStreamSource): source is Delivery {
  return (
    typeof source === "object" &&
    source !== null &&
    "deliveryId" in source &&
    "sessionId" in source &&
    typeof (source as Delivery).stream === "function"
  );
}

function normalizeFinishReason(raw: string | undefined): UIFinishReason | undefined {
  if (raw === undefined) return undefined;
  switch (raw) {
    case "stop":
    case "length":
    case "content-filter":
    case "tool-calls":
    case "error":
    case "interrupted":
    case "other":
      return raw;
    default:
      return "other";
  }
}

function delegatedApprovalToolCallId(parentCallId: string, interactionId: string): string {
  return `${parentCallId}:delegated:${interactionId}`;
}

function sseDataLine(chunk: WireUIMessageChunk): Uint8Array {
  return utf8.encode(`data: ${JSON.stringify(chunk)}\n\n`);
}

function sseDoneLine(): Uint8Array {
  return utf8.encode("data: [DONE]\n\n");
}

function buildResponseHeaders(
  input:
    | Headers
    | Readonly<Record<string, string>>
    | readonly (readonly [string, string])[]
    | undefined,
): Headers {
  const headers = new Headers();
  if (input === undefined) return headers;
  if (input instanceof Headers) {
    input.forEach((value, key) => headers.set(key, value));
  } else if (Array.isArray(input)) {
    for (const [key, value] of input) headers.append(key, value);
  } else {
    for (const [key, value] of Object.entries(input)) headers.set(key, value);
  }
  return headers;
}

function createUIMessageStreamResponseInternal(
  source: UIMessageStreamSource | ((signal: AbortSignal) => AsyncIterable<SessionStreamEvent>),
  options: InternalStreamOptions = {},
): Response {
  const sendReasoning = options.sendReasoning !== false;
  const sessionId =
    options.sessionId ??
    (typeof source !== "function" && isDelivery(source) ? source.sessionId : undefined);
  const headers = buildResponseHeaders(options.headers);
  headers.set("content-type", "text/event-stream");
  headers.set("x-vercel-ai-ui-message-stream", "v1");
  headers.set("cache-control", "no-store");
  headers.set("x-accel-buffering", "no");
  if (!headers.has("connection")) headers.set("connection", "keep-alive");
  if (sessionId !== undefined && !headers.has(EVE_SESSION_ID_HEADER)) {
    headers.set(EVE_SESSION_ID_HEADER, sessionId);
  }

  const abort = new AbortController();
  const forwardAbort = () => abort.abort(options.signal?.reason);
  if (options.signal !== undefined) {
    if (options.signal.aborted) abort.abort(options.signal.reason);
    else options.signal.addEventListener("abort", forwardAbort, { once: true });
  }

  const iterable =
    typeof source === "function"
      ? source(abort.signal)
      : isDelivery(source)
        ? source.stream({ signal: abort.signal })
        : source;

  const openParts = new Map<string, { readonly kind: "text" | "reasoning"; streamed: string }>();
  const closedParts = new Set<string>();
  const seenCalls = new Map<string, { inputStarted: boolean; inputAvailable: boolean }>();
  const ignoredCalls = new Set<string>(
    options.knownCalls === undefined
      ? []
      : [...options.knownCalls.entries()]
          .filter(([, info]) => info.hidden === true)
          .map(([callId]) => callId),
  );
  const seenApprovals = new Set<string>();
  const delegatedApprovals = new Set<string>();

  let inStep = false;
  let finished = false;
  let closed = false;
  let lastFinishReason: UIFinishReason | undefined;
  let lastModelId: string | undefined;
  let turnUsage: EveUIMessageUsage | undefined;
  let iterator: AsyncIterator<SessionStreamEvent> | undefined;

  const cleanup = async () => {
    options.signal?.removeEventListener("abort", forwardAbort);
    const active = iterator;
    iterator = undefined;
    await active?.return?.().catch(() => undefined);
  };

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (!abort.signal.aborted) {
        controller.enqueue(
          sseDataLine({
            ...(options.messageId !== undefined && { messageId: options.messageId }),
            type: "start",
          }),
        );
      }
    },
    async pull(controller) {
      if (closed) return;
      const enqueue = (chunk: WireUIMessageChunk) => {
        if (!abort.signal.aborted && !closed) controller.enqueue(sseDataLine(chunk));
      };

      const closeOpenParts = () => {
        for (const [partId, entry] of openParts) {
          enqueue({
            id: partId,
            type: entry.kind === "reasoning" ? "reasoning-end" : "text-end",
          });
          closedParts.add(partId);
        }
        openParts.clear();
      };

      const closeStep = () => {
        closeOpenParts();
        if (inStep) {
          enqueue({ type: "finish-step" });
          inStep = false;
        }
      };

      const finishStream = (reason: UIFinishReason) => {
        if (finished) return;
        closeStep();
        const messageMetadata = buildMessageMetadata(lastModelId, turnUsage);
        enqueue({
          finishReason: reason,
          ...(messageMetadata !== undefined && { messageMetadata }),
          type: "finish",
        });
        finished = true;
      };

      const closeOnce = async () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          closed = true;
        }
        await cleanup();
      };

      try {
        iterator ??= iterable[Symbol.asyncIterator]();
        while (!abort.signal.aborted && !closed && (controller.desiredSize ?? 1) > 0) {
          const next = await iterator.next();
          if (next.done || abort.signal.aborted) {
            if (!abort.signal.aborted) {
              finishStream(lastFinishReason ?? "stop");
              controller.enqueue(sseDoneLine());
            }
            await closeOnce();
            return;
          }
          const event = next.value;
          switch (event.type) {
            case "model.requested": {
              if ("turnId" in event.data.owner) {
                closeStep();
                enqueue({ type: "start-step" });
                inStep = true;
              }
              break;
            }
            case "model.started": {
              lastModelId = event.data.modelId;
              break;
            }
            case "model.settled": {
              const reason = normalizeFinishReason(event.data.finishReason);
              if (reason !== undefined) lastFinishReason = reason;
              break;
            }
            case "usage.recorded": {
              if (event.data.kind === "model") {
                turnUsage = accumulateUIMessageUsage(turnUsage, event.data.usage);
              }
              break;
            }
            case "data.emitted": {
              const { id, kind, value } = event.data;
              if (kind === "eve-interaction") break;
              enqueue({
                data: value,
                ...(id !== undefined && { id }),
                type: `data-${kind}`,
              });
              break;
            }
            case "content.delta": {
              const partId = event.data.partId;
              if (closedParts.has(partId)) break;
              const existing = openParts.get(partId);
              const rawKind = event.data.kind ?? existing?.kind;
              if (rawKind !== "text" && rawKind !== "reasoning") break;
              const kind: "text" | "reasoning" = rawKind === "reasoning" ? "reasoning" : "text";
              if (kind === "reasoning" && !sendReasoning) {
                closedParts.add(partId);
                break;
              }
              let tracked = existing;
              if (tracked === undefined) {
                const created = { kind, streamed: "" };
                openParts.set(partId, created);
                tracked = created;
                enqueue({
                  id: partId,
                  type: kind === "reasoning" ? "reasoning-start" : "text-start",
                });
              }
              if (event.data.delta.length > 0) {
                tracked.streamed += event.data.delta;
                enqueue({
                  delta: event.data.delta,
                  id: partId,
                  type: kind === "reasoning" ? "reasoning-delta" : "text-delta",
                });
              }
              break;
            }
            case "content.completed": {
              const partId = event.data.partId;
              if (closedParts.has(partId)) break;
              const kind = event.data.kind;
              if (kind === "text" || (kind === "reasoning" && sendReasoning)) {
                const text =
                  typeof event.data.value === "string"
                    ? event.data.value
                    : (event.data.fallbackText ?? "");
                const existing = openParts.get(partId);
                if (existing === undefined) {
                  if (text.length > 0) {
                    enqueue({
                      id: partId,
                      type: kind === "reasoning" ? "reasoning-start" : "text-start",
                    });
                    enqueue({
                      delta: text,
                      id: partId,
                      type: kind === "reasoning" ? "reasoning-delta" : "text-delta",
                    });
                    enqueue({
                      id: partId,
                      type: kind === "reasoning" ? "reasoning-end" : "text-end",
                    });
                  }
                } else {
                  if (
                    text.startsWith(existing.streamed) &&
                    text.length > existing.streamed.length
                  ) {
                    enqueue({
                      delta: text.slice(existing.streamed.length),
                      id: partId,
                      type: kind === "reasoning" ? "reasoning-delta" : "text-delta",
                    });
                  }
                  enqueue({
                    id: partId,
                    type: kind === "reasoning" ? "reasoning-end" : "text-end",
                  });
                  openParts.delete(partId);
                }
                closedParts.add(partId);
              } else if (
                kind === "file" &&
                event.data.value !== null &&
                typeof event.data.value === "object"
              ) {
                const fileRec = event.data.value as Record<string, unknown>;
                const url = typeof fileRec.url === "string" ? fileRec.url : undefined;
                const mediaType =
                  typeof fileRec.mediaType === "string"
                    ? fileRec.mediaType
                    : (event.data.mediaType ?? "application/octet-stream");
                if (url !== undefined) {
                  enqueue({ mediaType, type: "file", url });
                }
                closedParts.add(partId);
              } else if (kind === "result" && event.data.value !== undefined) {
                enqueue({ data: event.data.value, id: partId, type: "data-result" });
                closedParts.add(partId);
              }
              break;
            }
            case "call.input": {
              const callId = event.data.callId;
              if (event.data.kind === "control") {
                ignoredCalls.add(callId);
                break;
              }
              if (ignoredCalls.has(callId)) break;
              let callState = seenCalls.get(callId);
              if (callState === undefined && event.data.name !== undefined) {
                callState = { inputAvailable: false, inputStarted: true };
                seenCalls.set(callId, callState);
                enqueue({
                  toolCallId: callId,
                  toolName: event.data.name,
                  type: "tool-input-start",
                });
              }
              if (callState?.inputStarted === true && event.data.delta.length > 0) {
                enqueue({
                  inputTextDelta: event.data.delta,
                  toolCallId: callId,
                  type: "tool-input-delta",
                });
              }
              break;
            }
            case "call.requested": {
              const callId = event.data.callId;
              if (
                event.data.capability.hidden === true ||
                event.data.capability.kind === "control"
              ) {
                ignoredCalls.add(callId);
                break;
              }
              seenCalls.set(callId, { inputAvailable: true, inputStarted: false });
              if (event.data.inputError !== undefined) {
                enqueue({
                  errorText: event.data.inputError.message,
                  input: event.data.input ?? {},
                  ...(event.data.capability.label !== undefined && {
                    title: event.data.capability.label,
                  }),
                  toolCallId: callId,
                  toolName: event.data.capability.name,
                  type: "tool-input-error",
                });
              } else {
                enqueue({
                  input: event.data.input ?? {},
                  ...(event.data.capability.label !== undefined && {
                    title: event.data.capability.label,
                  }),
                  toolCallId: callId,
                  toolName: event.data.capability.name,
                  type: "tool-input-available",
                });
              }
              break;
            }
            case "call.progress": {
              const callId = event.data.callId;
              if (ignoredCalls.has(callId)) break;
              if (!seenCalls.has(callId)) {
                const known = options.knownCalls?.get(callId);
                if (known !== undefined) {
                  seenCalls.set(callId, { inputAvailable: true, inputStarted: false });
                  enqueue({
                    input: known.input,
                    ...(known.title !== undefined && { title: known.title }),
                    toolCallId: callId,
                    toolName: known.toolName,
                    type: "tool-input-available",
                  });
                }
              }
              if (seenCalls.get(callId)?.inputAvailable !== true) break;
              enqueue({
                output: event.data.output,
                preliminary: true,
                toolCallId: callId,
                type: "tool-output-available",
              });
              break;
            }
            case "interaction.opened": {
              const { interactionId, origin, request, subject } = event.data;
              if (request.kind === "approval" && "callId" in subject) {
                if (!ignoredCalls.has(subject.callId)) {
                  const originCall = origin?.call;
                  if (originCall !== undefined) {
                    if (delegatedApprovals.size === 0) {
                      closeStep();
                      enqueue({ type: "start-step" });
                      inStep = true;
                    }
                    delegatedApprovals.add(interactionId);
                    const delegatedCallId = delegatedApprovalToolCallId(
                      subject.callId,
                      interactionId,
                    );
                    seenCalls.set(delegatedCallId, { inputAvailable: true, inputStarted: false });
                    enqueue({
                      input: originCall.input ?? {},
                      toolCallId: delegatedCallId,
                      toolName: originCall.name,
                      type: "tool-input-available",
                    });
                    seenApprovals.add(interactionId);
                    enqueue({
                      approvalId: interactionId,
                      ...(request.prompt.length > 0 && { reason: request.prompt }),
                      toolCallId: delegatedCallId,
                      type: "tool-approval-request",
                    });
                  } else {
                    if (!seenCalls.has(subject.callId)) {
                      const known = options.knownCalls?.get(subject.callId);
                      if (known !== undefined) {
                        seenCalls.set(subject.callId, {
                          inputAvailable: true,
                          inputStarted: false,
                        });
                        enqueue({
                          input: known.input,
                          ...(known.title !== undefined && { title: known.title }),
                          toolCallId: subject.callId,
                          toolName: known.toolName,
                          type: "tool-input-available",
                        });
                      }
                    }
                    seenApprovals.add(interactionId);
                    enqueue({
                      approvalId: interactionId,
                      ...(request.prompt.length > 0 && { reason: request.prompt }),
                      toolCallId: subject.callId,
                      type: "tool-approval-request",
                    });
                  }
                }
              } else {
                enqueue({
                  data: {
                    interactionId,
                    ...(origin !== undefined && { origin }),
                    request,
                    subject,
                  },
                  id: interactionId,
                  type: "data-eve-interaction",
                });
              }
              break;
            }
            case "interaction.settled": {
              const { interactionId, outcome, reason } = event.data;
              delegatedApprovals.delete(interactionId);
              if (
                seenApprovals.has(interactionId) &&
                (outcome === "accepted" || outcome === "declined")
              ) {
                enqueue({
                  approvalId: interactionId,
                  approved: outcome === "accepted",
                  ...(reason !== undefined && { reason }),
                  type: "tool-approval-response",
                });
              }
              break;
            }
            case "call.settled": {
              const callId = event.data.callId;
              if (ignoredCalls.has(callId)) break;
              if (!seenCalls.has(callId)) {
                const known = options.knownCalls?.get(callId);
                if (known !== undefined) {
                  seenCalls.set(callId, { inputAvailable: true, inputStarted: false });
                  enqueue({
                    input: known.input,
                    ...(known.title !== undefined && { title: known.title }),
                    toolCallId: callId,
                    toolName: known.toolName,
                    type: "tool-input-available",
                  });
                }
              }
              if (event.data.outcome === "completed") {
                enqueue({
                  output: event.data.output === undefined ? null : event.data.output,
                  toolCallId: callId,
                  type: "tool-output-available",
                });
              } else if (event.data.outcome === "rejected") {
                enqueue({
                  toolCallId: callId,
                  type: "tool-output-denied",
                });
              } else {
                enqueue({
                  errorText:
                    event.data.error?.message ??
                    event.data.reason ??
                    `Tool call ${event.data.outcome}.`,
                  toolCallId: callId,
                  type: "tool-output-error",
                });
              }
              break;
            }
            case "turn.paused": {
              finishStream("tool-calls");
              break;
            }
            case "turn.settled": {
              if (event.data.outcome === "failed") {
                if (event.data.error !== undefined) {
                  uiStreamLog.error("UI message stream turn failed.", {
                    error: event.data.error,
                    sessionId,
                  });
                }
                closeStep();
                enqueue({
                  errorText: "Turn failed.",
                  type: "error",
                });
                finishStream("error");
              } else if (event.data.outcome === "cancelled") {
                closeStep();
                enqueue({ reason: "cancelled", type: "abort" });
                finishStream("interrupted");
              } else {
                finishStream(lastFinishReason ?? "stop");
              }
              break;
            }
            case "delivery.settled": {
              if (event.data.outcome === "awaiting-input") {
                finishStream("tool-calls");
              } else if (event.data.outcome === "failed" || event.data.outcome === "refused") {
                if (!finished) {
                  closeStep();
                  enqueue({
                    errorText: event.data.reason ?? `Delivery ${event.data.outcome}.`,
                    type: "error",
                  });
                  finishStream("error");
                }
              }
              break;
            }
            default:
              break;
          }
        }

        if (abort.signal.aborted) {
          await closeOnce();
        }
      } catch (error) {
        if (!abort.signal.aborted && !closed) {
          uiStreamLog.error("UI message stream failed.", { error });
          try {
            enqueue({ errorText: "Stream failed.", type: "error" });
            finishStream("error");
            controller.enqueue(sseDoneLine());
          } catch {
            closed = true;
            await cleanup();
            return;
          }
        }
        await closeOnce();
      }
    },
    async cancel(reason) {
      closed = true;
      abort.abort(reason);
      await cleanup();
    },
  });

  return new Response(body, { headers, status: options.status ?? 200 });
}

/**
 * Projects an eve {@link Delivery} or {@link SessionStreamEvent} async iterable into a
 * Web-standard SSE `Response` speaking the AI SDK UI Message Stream v1 protocol
 * (`x-vercel-ai-ui-message-stream: v1`), directly consumable by `@ai-sdk/react`'s `useChat`.
 */
export function toUIMessageStreamResponse(
  deliveryOrStream: UIMessageStreamSource,
  options?: UIMessageStreamResponseOptions,
): Response {
  return createUIMessageStreamResponseInternal(deliveryOrStream, options);
}

function jsonError(status: number, error: string): Response {
  return Response.json({ error, ok: false }, { headers: { "cache-control": "no-store" }, status });
}

function rootSessionIdOf(sessionId: string): string {
  const index = sessionId.indexOf(SUBAGENT_SESSION_MARKER);
  return index > 0 ? sessionId.slice(0, index) : sessionId;
}

function decodeSegment(raw: string): string | undefined {
  try {
    const decoded = decodeURIComponent(raw);
    if (decoded.length === 0 || decoded === "." || decoded === "..") return undefined;
    return decoded;
  } catch {
    return undefined;
  }
}

async function readJsonBody(
  request: Request,
  maxBytes: number,
): Promise<
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly response: Response }
> {
  const parsed = await readLimitedJsonObject(request, maxBytes);
  if (!parsed.ok) return { ok: false, response: jsonError(parsed.status, parsed.error) };
  return parsed;
}

function knownCallsFromView(view: SessionView): Map<string, KnownCallInfo> {
  const knownCalls = new Map<string, KnownCallInfo>();
  for (const call of Object.values(view.calls)) {
    const hidden = call.capability.hidden === true || call.capability.kind === "control";
    knownCalls.set(call.callId, {
      ...(hidden && { hidden: true }),
      input: call.input ?? {},
      ...(call.capability.label !== undefined && { title: call.capability.label }),
      toolName: call.capability.name,
    });
  }
  return knownCalls;
}

function extractGetSessionId(url: URL): string | undefined {
  const fromQuery =
    url.searchParams.get("id") ??
    url.searchParams.get("sessionId") ??
    url.searchParams.get("chatId");
  if (fromQuery !== null && fromQuery.length > 0 && fromQuery !== "." && fromQuery !== "..") {
    return fromQuery;
  }
  const segments = url.pathname.split("/").filter((s) => s.length > 0);
  if (segments.length >= 2 && segments[segments.length - 1] === "stream") {
    return decodeSegment(segments[segments.length - 2]!);
  }
  return undefined;
}

function extractPostSessionId(url: URL, body: Record<string, unknown>): string {
  const candidate =
    typeof body.id === "string" && body.id.length > 0
      ? body.id
      : typeof body.sessionId === "string" && body.sessionId.length > 0
        ? body.sessionId
        : (url.searchParams.get("id") ?? url.searchParams.get("sessionId"));
  if (candidate !== null && candidate !== undefined && candidate.length > 0) {
    return candidate;
  }
  return `session_${crypto.randomUUID()}`;
}

function parseExplicitAnswers(raw: unknown): readonly Answer[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: Answer[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") return undefined;
    const rec = item as Record<string, unknown>;
    if (typeof rec.interactionId !== "string" || rec.interactionId.length === 0) return undefined;
    out.push({
      interactionId: rec.interactionId,
      ...(typeof rec.optionId === "string" && { optionId: rec.optionId }),
      ...(typeof rec.text === "string" && { text: rec.text }),
    });
  }
  return out;
}

function extractUserMessageContent(message: Record<string, unknown>): MessageContent | undefined {
  if (Array.isArray(message.parts)) {
    const parts: MessagePart[] = [];
    for (const rawPart of message.parts) {
      if (rawPart === null || typeof rawPart !== "object") continue;
      const part = rawPart as Record<string, unknown>;
      if (part.type === "text" && typeof part.text === "string") {
        parts.push({ text: part.text, type: "text" });
      } else if (
        part.type === "file" &&
        typeof part.url === "string" &&
        typeof part.mediaType === "string"
      ) {
        parts.push({
          data: part.url,
          ...(typeof part.filename === "string" && { filename: part.filename }),
          mediaType: part.mediaType,
          type: "file",
        });
      }
    }
    if (parts.length === 1 && parts[0]!.type === "text" && parts[0]!.text.length > 0) {
      return parts[0]!.text;
    }
    if (parts.length > 0) return parts;
  }
  if (typeof message.content === "string" && message.content.length > 0) {
    return message.content;
  }
  if (Array.isArray(message.content)) {
    const parts: MessagePart[] = [];
    for (const rawPart of message.content) {
      if (rawPart === null || typeof rawPart !== "object") continue;
      const part = rawPart as Record<string, unknown>;
      if (part.type === "text" && typeof part.text === "string") {
        parts.push({ text: part.text, type: "text" });
      }
    }
    if (parts.length === 1 && parts[0]!.type === "text" && parts[0]!.text.length > 0) {
      return parts[0]!.text;
    }
    if (parts.length > 0) return parts;
  }
  return undefined;
}

interface ExtractedToolApproval {
  readonly answer: Answer;
  readonly callId?: string;
  readonly toolName?: string;
  readonly input?: unknown;
}

function extractToolApprovals(message: Record<string, unknown>): readonly ExtractedToolApproval[] {
  if (!Array.isArray(message.parts)) return [];
  const approvals: ExtractedToolApproval[] = [];
  for (const rawPart of message.parts) {
    if (rawPart === null || typeof rawPart !== "object") continue;
    const part = rawPart as Record<string, unknown>;
    const partType = typeof part.type === "string" ? part.type : "";
    const isToolPart = partType === "dynamic-tool" || partType.startsWith("tool-");
    if (!isToolPart || part.state !== "approval-responded") continue;
    const approval = part.approval;
    if (approval === null || typeof approval !== "object") continue;
    const approvalRec = approval as Record<string, unknown>;
    if (typeof approvalRec.id !== "string" || typeof approvalRec.approved !== "boolean") continue;
    const reason =
      typeof approvalRec.reason === "string" && approvalRec.reason.length > 0
        ? approvalRec.reason
        : undefined;
    const toolName =
      partType === "dynamic-tool"
        ? typeof part.toolName === "string"
          ? part.toolName
          : undefined
        : partType.slice("tool-".length);
    approvals.push({
      answer: {
        interactionId: approvalRec.id,
        optionId: approvalRec.approved ? "approve" : "deny",
        ...(reason !== undefined && { text: reason }),
      },
      ...(typeof part.toolCallId === "string" && { callId: part.toolCallId }),
      input: part.input,
      ...(toolName !== undefined && { toolName }),
    });
  }
  return approvals;
}

async function* sliceActiveTurnStream(
  source: AsyncIterable<SessionStreamEvent>,
  turnId: string,
  skipPausedBeforeLine = 0,
): AsyncGenerator<SessionStreamEvent> {
  let started = false;
  for await (const event of source) {
    if (!started) {
      if (event.type === "session.ended") return;
      if (event.type === "turn.started" && event.data.turnId === turnId) {
        started = true;
      } else {
        continue;
      }
    }
    if (
      event.meta.position.line < skipPausedBeforeLine &&
      ((event.type === "turn.paused" && event.data.turnId === turnId) ||
        (event.type === "delivery.settled" && event.data.outcome === "awaiting-input"))
    ) {
      continue;
    }
    yield event;
    if (event.type === "session.ended") return;
    if (event.type === "turn.settled" && event.data.turnId === turnId) return;
    if (event.type === "turn.paused" && event.data.turnId === turnId) return;
  }
}

function rootDeliveryOfTurn(view: SessionView, turnId: string) {
  let earliest: SessionView["deliveries"][string] | undefined;
  for (const entry of Object.values(view.deliveries)) {
    if (entry.turnId !== turnId) continue;
    if (earliest === undefined || entry.introducedAt < earliest.introducedAt) {
      earliest = entry;
    }
  }
  return earliest;
}

async function* sliceDeliveryStream(
  source: AsyncIterable<SessionStreamEvent>,
  deliveryId: string,
): AsyncGenerator<SessionStreamEvent> {
  let started = false;
  for await (const event of source) {
    if (!started) {
      if (event.type === "session.ended") return;
      if (event.type === "delivery.admitted" && event.data.deliveryId === deliveryId) {
        started = true;
      } else {
        continue;
      }
    }
    yield event;
    if (event.type === "session.ended") return;
    if (event.type === "delivery.settled" && event.data.deliveryId === deliveryId) return;
  }
}

/** Structural UI message part projected by {@link toUIMessages} for `@ai-sdk/react` `useChat` hydration. */
export type EveUIMessagePart =
  | {
      type: "step-start";
    }
  | {
      type: "text";
      text: string;
      state?: "streaming" | "done";
    }
  | {
      type: "reasoning";
      text: string;
      state?: "streaming" | "done";
    }
  | {
      type: "file";
      mediaType: string;
      url: string;
      filename?: string;
    }
  | {
      type: `tool-${string}`;
      toolCallId: string;
      title?: string;
      state: "input-available";
      input: unknown;
    }
  | {
      type: `tool-${string}`;
      toolCallId: string;
      title?: string;
      state: "approval-requested";
      input: unknown;
      approval: { id: string };
    }
  | {
      type: `tool-${string}`;
      toolCallId: string;
      title?: string;
      state: "approval-responded";
      input: unknown;
      approval: { id: string; approved: boolean; reason?: string };
    }
  | {
      type: `tool-${string}`;
      toolCallId: string;
      title?: string;
      state: "output-available";
      input: unknown;
      output: unknown;
      approval?: { id: string; approved: true; reason?: string };
    }
  | {
      type: `tool-${string}`;
      toolCallId: string;
      title?: string;
      state: "output-error";
      input: unknown;
      errorText: string;
      approval?: { id: string; approved: true; reason?: string };
    }
  | {
      type: `tool-${string}`;
      toolCallId: string;
      title?: string;
      state: "output-denied";
      input: unknown;
      approval: { id: string; approved: false; reason?: string };
    }
  | {
      type: "data-eve-interaction";
      id?: string;
      data: unknown;
    }
  | {
      type: "data-result";
      id?: string;
      data: unknown;
    }
  | {
      type: `data-${string}`;
      id?: string;
      data: unknown;
    };

/** Token and optional cost totals attached to {@link EveUIMessageMetadata.usage}. */
export interface EveUIMessageUsage {
  /** Summed input tokens billed across model calls in this turn. */
  readonly inputTokens: number;
  /** Summed output tokens generated across model calls in this turn. */
  readonly outputTokens: number;
  /** Total tokens (`inputTokens + outputTokens`) across model calls in this turn. */
  readonly totalTokens: number;
  /** Summed cached input read tokens when reported by the provider. */
  readonly cacheReadTokens?: number;
  /** Summed cache write tokens when reported by the provider. */
  readonly cacheWriteTokens?: number;
  /** Summed USD cost when reported by the provider. */
  readonly costUsd?: number;
}

/** Optional model and usage metadata attached to assistant messages projected by {@link toUIMessages} and `finish` chunks. */
export interface EveUIMessageMetadata {
  /** Last model identifier executed during this turn. */
  readonly modelId?: string;
  /** Aggregated token usage across model calls in this turn. */
  readonly usage?: EveUIMessageUsage;
}

/** Structural AI SDK `UIMessage`-compatible message projected by {@link toUIMessages}. */
export interface EveUIMessage {
  /** Stable message identifier matching the streamed UI Message Stream turn ID. */
  id: string;
  /** Message author role (`"user"` or `"assistant"`). */
  role: "user" | "assistant";
  /** Ordered text, reasoning, file, tool, data, and interaction parts for this message. */
  parts: EveUIMessagePart[];
  /** Optional model and aggregated token usage metadata for assistant turns. */
  metadata?: EveUIMessageMetadata;
}

/** Input accepted by {@link toUIMessages}: a {@link RuntimeSessionSnapshot} or raw v27 event array. */
export type UIMessagesSource =
  | { readonly events: readonly SessionStreamEvent[] }
  | readonly SessionStreamEvent[];

/**
 * Projects persisted eve v27 session events (for example `await runtime.session(id).snapshot()`)
 * into AI SDK `UIMessage[]`-compatible messages for hydrating `@ai-sdk/react` `useChat({ messages })`
 * on page load.
 *
 * Includes settled user/assistant messages, tool inputs/outputs/errors, pending tool approvals
 * (`state: "approval-requested"`), and pending `data-eve-interaction` parts (`ask_question` / OAuth sign-in).
 */
export function toUIMessages(source: UIMessagesSource): EveUIMessage[] {
  const events = "events" in source ? source.events : source;
  interface TurnAssistantEntry {
    id: string;
    readonly turnId: string;
    attached: boolean;
    modelId?: string;
    usage?: EveUIMessageUsage;
    readonly parts: EveUIMessagePart[];
    readonly openText: Map<
      string,
      { readonly kind: "text" | "reasoning"; readonly runId?: string; text: string }
    >;
    readonly completedParts: Set<string>;
    readonly pendingInteractionIndices: Map<string, number>;
    readonly dataPartIndices: Map<string, number>;
  }
  const trackedMessages: {
    readonly msg: EveUIMessage;
    readonly turnId?: string;
    readonly assistant?: TurnAssistantEntry;
  }[] = [];
  const abandonedRuns = new Set<string>();
  const partRunIds = new WeakMap<EveUIMessagePart, string>();
  const ignoredCalls = new Set<string>();
  const toolParts = new Map<string, Record<string, unknown>>();
  const approvalCallIds = new Map<string, string>();
  const openDelegatedApprovals = new Set<string>();
  const runTurnIds = new Map<string, string>();
  const turnAssistants = new Map<string, TurnAssistantEntry>();

  let currentTurnId: string | undefined;

  const attachAssistant = (entry: TurnAssistantEntry) => {
    if (entry.attached) return;
    entry.attached = true;
    trackedMessages.push({
      assistant: entry,
      msg: {
        get id() {
          return entry.id;
        },
        parts: entry.parts,
        role: "assistant",
      },
      turnId: entry.turnId,
    });
  };

  const ensureAssistant = (turnId: string, preferredId?: string) => {
    let entry = turnAssistants.get(turnId);
    if (entry === undefined) {
      entry = {
        attached: false,
        completedParts: new Set(),
        dataPartIndices: new Map(),
        id: preferredId ?? turnId,
        openText: new Map(),
        parts: [],
        pendingInteractionIndices: new Map(),
        turnId,
      };
      turnAssistants.set(turnId, entry);
    } else if (preferredId !== undefined && entry.id === turnId) {
      entry.id = preferredId;
    }
    return entry;
  };

  const pushAssistantPart = (turnId: string, part: EveUIMessagePart, runId?: string) => {
    const entry = ensureAssistant(turnId);
    attachAssistant(entry);
    if (runId !== undefined) partRunIds.set(part, runId);
    entry.parts.push(part);
    return entry;
  };

  const flushOpenText = (turnId: string) => {
    const entry = turnAssistants.get(turnId);
    if (entry === undefined) return;
    for (const [partId, open] of entry.openText) {
      if (
        !entry.completedParts.has(partId) &&
        open.text.length > 0 &&
        (open.runId === undefined || !abandonedRuns.has(open.runId))
      ) {
        attachAssistant(entry);
        const part: EveUIMessagePart = { state: "streaming", text: open.text, type: open.kind };
        if (open.runId !== undefined) partRunIds.set(part, open.runId);
        entry.parts.push(part);
      }
    }
    entry.openText.clear();
  };

  for (const event of events) {
    switch (event.type) {
      case "delivery.consumed": {
        const { deliveryId, history, parts, turnId } = event.data;
        if (history !== undefined) {
          for (let index = 0; index < history.length; index += 1) {
            const imported = history[index]!;
            const importedParts: EveUIMessagePart[] = [];
            if (imported.parts !== undefined && imported.parts.length > 0) {
              for (let pIndex = 0; pIndex < imported.parts.length; pIndex += 1) {
                const part = imported.parts[pIndex]!;
                if (part.type === "text" && part.text.length > 0) {
                  importedParts.push({ state: "done", text: part.text, type: "text" });
                } else if (part.type === "file" && part.url !== undefined) {
                  importedParts.push({
                    ...(part.filename !== undefined && { filename: part.filename }),
                    mediaType: part.mediaType,
                    type: "file",
                    url: part.url,
                  });
                } else if (part.type === "tool") {
                  if ("error" in part && part.error !== undefined) {
                    importedParts.push({
                      errorText: part.error,
                      input: part.input ?? {},
                      state: "output-error",
                      toolCallId: `imported:${deliveryId}:${index}:${pIndex}`,
                      type: `tool-${part.name}`,
                    });
                  } else {
                    importedParts.push({
                      input: part.input ?? {},
                      output: part.output,
                      state: "output-available",
                      toolCallId: `imported:${deliveryId}:${index}:${pIndex}`,
                      type: `tool-${part.name}`,
                    });
                  }
                }
              }
            } else if (imported.text.length > 0) {
              importedParts.push({ state: "done", text: imported.text, type: "text" });
            }
            if (importedParts.length > 0) {
              trackedMessages.push({
                msg: {
                  id: imported.id ?? `imported:${deliveryId}:${index}`,
                  parts: importedParts,
                  role: imported.role,
                },
                turnId,
              });
            }
          }
        }
        if (parts.length > 0) {
          const userParts: EveUIMessagePart[] = [];
          for (const part of parts) {
            if (part.kind === "text" && part.text.length > 0) {
              userParts.push({ text: part.text, type: "text" });
            } else if (part.kind === "file" && part.url !== undefined) {
              userParts.push({
                ...(part.filename !== undefined && { filename: part.filename }),
                mediaType: part.mediaType,
                type: "file",
                url: part.url,
              });
            }
          }
          if (userParts.length > 0) {
            trackedMessages.push({
              msg: {
                id: `user:${deliveryId}`,
                parts: userParts,
                role: "user",
              },
              turnId,
            });
          }
        }
        const existing = turnAssistants.get(turnId);
        if (existing !== undefined && existing.id === turnId) {
          existing.id = deliveryId;
        }
        break;
      }
      case "turn.started": {
        currentTurnId = event.data.turnId;
        const cause = event.data.cause as { readonly deliveryId?: string } | undefined;
        ensureAssistant(
          event.data.turnId,
          typeof cause?.deliveryId === "string" ? cause.deliveryId : undefined,
        );
        break;
      }
      case "content.delta": {
        const turnId = event.scope?.turnId ?? currentTurnId;
        if (turnId === undefined) break;
        const entry = ensureAssistant(turnId);
        const existing = entry.openText.get(event.data.partId);
        if (existing !== undefined) {
          existing.text += event.data.delta;
          break;
        }
        const kind = event.data.kind;
        if (kind !== "text" && kind !== "reasoning") break;
        const textKind: "text" | "reasoning" = kind === "reasoning" ? "reasoning" : "text";
        entry.openText.set(event.data.partId, {
          kind: textKind,
          ...(event.scope?.runId !== undefined && { runId: event.scope.runId }),
          text: event.data.delta,
        });
        break;
      }
      case "content.completed": {
        const turnId = event.scope?.turnId ?? currentTurnId;
        if (turnId === undefined) break;
        const entry = ensureAssistant(turnId);
        const { kind, partId } = event.data;
        const runId = event.data.runId ?? event.scope?.runId;
        entry.openText.delete(partId);
        entry.completedParts.add(partId);
        if (kind === "text" || kind === "reasoning") {
          const textKind: "text" | "reasoning" = kind === "reasoning" ? "reasoning" : "text";
          const text =
            typeof event.data.value === "string"
              ? event.data.value
              : (event.data.fallbackText ?? "");
          if (text.length > 0) {
            pushAssistantPart(turnId, { state: "done", text, type: textKind }, runId);
          }
        } else if (
          kind === "file" &&
          event.data.value !== null &&
          typeof event.data.value === "object"
        ) {
          const fileRec = event.data.value as Record<string, unknown>;
          const url = typeof fileRec.url === "string" ? fileRec.url : undefined;
          const mediaType =
            typeof fileRec.mediaType === "string"
              ? fileRec.mediaType
              : (event.data.mediaType ?? "application/octet-stream");
          const filename = typeof fileRec.filename === "string" ? fileRec.filename : undefined;
          if (url !== undefined) {
            pushAssistantPart(
              turnId,
              {
                ...(filename !== undefined && { filename }),
                mediaType,
                type: "file",
                url,
              },
              runId,
            );
          }
        } else if (kind === "result" && event.data.value !== undefined) {
          pushAssistantPart(
            turnId,
            { data: event.data.value, id: partId, type: "data-result" },
            runId,
          );
        }
        break;
      }
      case "call.requested": {
        const { callId, capability, input, inputError } = event.data;
        if (capability.hidden === true || capability.kind === "control") {
          ignoredCalls.add(callId);
          break;
        }
        const turnId = event.scope?.turnId ?? currentTurnId;
        if (turnId === undefined) break;
        const part: Record<string, unknown> = {
          input: input ?? {},
          state: inputError !== undefined ? "output-error" : "input-available",
          toolCallId: callId,
          type: `tool-${capability.name}`,
        };
        if (capability.label !== undefined) part.title = capability.label;
        if (inputError !== undefined) part.errorText = inputError.message;
        toolParts.set(callId, part);
        pushAssistantPart(turnId, part as EveUIMessagePart);
        break;
      }
      case "interaction.opened": {
        const { interactionId, origin, request, subject } = event.data;
        const turnId = event.scope?.turnId ?? currentTurnId;
        if (request.kind === "approval" && "callId" in subject) {
          if (ignoredCalls.has(subject.callId)) break;
          const originCall = origin?.call;
          if (originCall !== undefined && turnId !== undefined) {
            if (openDelegatedApprovals.size === 0) {
              pushAssistantPart(turnId, { type: "step-start" });
            }
            openDelegatedApprovals.add(interactionId);
            const delegatedCallId = delegatedApprovalToolCallId(subject.callId, interactionId);
            const part: Record<string, unknown> = {
              approval: {
                id: interactionId,
                ...(request.prompt.length > 0 && { reason: request.prompt }),
              },
              input: originCall.input ?? {},
              state: "approval-requested",
              toolCallId: delegatedCallId,
              type: `tool-${originCall.name}`,
            };
            toolParts.set(delegatedCallId, part);
            approvalCallIds.set(interactionId, delegatedCallId);
            pushAssistantPart(turnId, part as EveUIMessagePart);
          } else {
            const part = toolParts.get(subject.callId);
            if (part !== undefined) {
              part.state = "approval-requested";
              part.approval = {
                id: interactionId,
                ...(request.prompt.length > 0 && { reason: request.prompt }),
              };
              approvalCallIds.set(interactionId, subject.callId);
            }
          }
        } else if (turnId !== undefined) {
          const entry = ensureAssistant(turnId);
          attachAssistant(entry);
          entry.pendingInteractionIndices.set(interactionId, entry.parts.length);
          entry.parts.push({
            data: { interactionId, request, subject },
            id: interactionId,
            type: "data-eve-interaction",
          });
        }
        break;
      }
      case "interaction.settled": {
        const { interactionId, outcome, reason } = event.data;
        openDelegatedApprovals.delete(interactionId);
        const callId = approvalCallIds.get(interactionId);
        if (callId !== undefined) {
          const part = toolParts.get(callId);
          if (part !== undefined && (outcome === "accepted" || outcome === "declined")) {
            part.approval = {
              approved: outcome === "accepted",
              id: interactionId,
              ...(reason !== undefined && { reason }),
            };
            if (part.state === "approval-requested") {
              part.state = "approval-responded";
            }
          }
        } else {
          for (const entry of turnAssistants.values()) {
            const idx = entry.pendingInteractionIndices.get(interactionId);
            if (idx !== undefined) {
              entry.pendingInteractionIndices.delete(interactionId);
              entry.parts[idx] = { data: null, id: "__settled__", type: "data-eve-interaction" };
            }
          }
        }
        break;
      }
      case "call.settled": {
        const { callId, error, outcome, output, reason } = event.data;
        if (ignoredCalls.has(callId)) break;
        const part = toolParts.get(callId);
        if (part === undefined) break;
        if (outcome === "completed") {
          part.state = "output-available";
          part.output = output === undefined ? null : output;
        } else if (outcome === "rejected") {
          part.state = "output-denied";
        } else {
          part.state = "output-error";
          part.errorText = error?.message ?? reason ?? `Tool call ${outcome}.`;
        }
        break;
      }
      case "model.requested": {
        if ("turnId" in event.data.owner) {
          runTurnIds.set(event.data.runId, event.data.owner.turnId);
        }
        break;
      }
      case "model.started": {
        const turnId = runTurnIds.get(event.data.runId) ?? event.scope?.turnId ?? currentTurnId;
        if (turnId !== undefined) {
          ensureAssistant(turnId).modelId = event.data.modelId;
        }
        break;
      }
      case "model.settled": {
        if (event.data.outcome === "abandoned") {
          abandonedRuns.add(event.data.runId);
        }
        break;
      }
      case "usage.recorded": {
        if (event.data.kind !== "model") break;
        const ownerRunId =
          event.data.owner !== undefined && "runId" in event.data.owner
            ? event.data.owner.runId
            : undefined;
        const turnId =
          (ownerRunId !== undefined ? runTurnIds.get(ownerRunId) : undefined) ??
          event.scope?.turnId ??
          currentTurnId;
        if (turnId !== undefined) {
          const entry = ensureAssistant(turnId);
          entry.usage = accumulateUIMessageUsage(entry.usage, event.data.usage);
        }
        break;
      }
      case "data.emitted": {
        const { id, kind, value } = event.data;
        if (kind === "eve-interaction") break;
        const turnId = event.scope?.turnId ?? currentTurnId;
        if (turnId === undefined) break;
        const partType: `data-${string}` = `data-${kind}`;
        const part: EveUIMessagePart = {
          data: value,
          ...(id !== undefined && { id }),
          type: partType,
        };
        const entry = ensureAssistant(turnId);
        attachAssistant(entry);
        if (id !== undefined) {
          const key = `${partType}\0${id}`;
          const existingIdx = entry.dataPartIndices.get(key);
          if (existingIdx !== undefined) {
            entry.parts[existingIdx] = part;
            break;
          }
          entry.dataPartIndices.set(key, entry.parts.length);
        }
        entry.parts.push(part);
        break;
      }
      case "context.settled": {
        if (event.data.outcome !== "completed") break;
        const selects = event.data.selects;
        if (selects === null) {
          trackedMessages.length = 0;
          turnAssistants.clear();
          toolParts.clear();
          approvalCallIds.clear();
          openDelegatedApprovals.clear();
          currentTurnId = undefined;
        } else if (selects !== undefined && "turnId" in selects) {
          let lastMatchingIndex = -1;
          for (let i = trackedMessages.length - 1; i >= 0; i -= 1) {
            if (trackedMessages[i]!.turnId === selects.turnId) {
              lastMatchingIndex = i;
              break;
            }
          }
          trackedMessages.length = lastMatchingIndex + 1;
          const survivingTurns = new Set(
            trackedMessages
              .map((entry) => entry.turnId)
              .filter((id): id is string => id !== undefined),
          );
          for (const turnId of turnAssistants.keys()) {
            if (!survivingTurns.has(turnId)) turnAssistants.delete(turnId);
          }
          currentTurnId = selects.turnId;
        }
        break;
      }
      case "turn.settled": {
        flushOpenText(event.data.turnId);
        break;
      }
      case "session.ended": {
        if (currentTurnId !== undefined) flushOpenText(currentTurnId);
        break;
      }
      default:
        break;
    }
  }

  for (const turnId of turnAssistants.keys()) flushOpenText(turnId);

  return trackedMessages
    .map(({ assistant, msg }) => {
      const metadata =
        assistant !== undefined
          ? buildMessageMetadata(assistant.modelId, assistant.usage)
          : undefined;
      return {
        id: msg.id,
        ...(metadata !== undefined && { metadata }),
        parts: msg.parts.filter((part) => {
          if (part.type === "data-eve-interaction" && part.id === "__settled__") return false;
          const runId = partRunIds.get(part);
          return runId === undefined || !abandonedRuns.has(runId);
        }),
        role: msg.role,
      };
    })
    .filter((msg) => msg.parts.length > 0);
}

/**
 * Creates a Web-standard Fetch handler `(request, ctx?) => Promise<Response>` dispatching
 * `GET` and `POST` requests speaking the AI SDK UI Message Stream v1 protocol
 * (`@ai-sdk/react` `useChat`) backed by an embedded {@link EveRuntime}.
 *
 * Fail-closed by default: requires either `authorize(request)` with `canAccessSession`, or
 * explicit `public: true`.
 *
 * - Hydrate initial history on page refresh with `toUIMessages(await runtime.session(id).snapshot())`
 *   and pass the result to `useChat({ messages, resume: true })` (idle `GET` requests return `204`).
 * - Render `data-eve-interaction` parts to display pending `ask_question` prompts or OAuth sign-in
 *   links and submit answers via `POST` (`{ answers: [...] }`).
 * - `trigger: "regenerate-message"` is not supported on durable append-only sessions and returns `400`.
 */
export function createUIMessageHandler(
  runtime: EveRuntime,
  options: UIMessageHandlerOptions,
): FetchHandler {
  if (
    options === undefined ||
    (options.public !== true && typeof options.authorize !== "function")
  ) {
    throw new Error(
      "createUIMessageHandler() is fail-closed by default: pass either authorize(request) or explicit public: true.",
    );
  }
  if (
    options.public !== true &&
    options.canAccessSession !== "any" &&
    typeof options.canAccessSession !== "function"
  ) {
    throw new Error(
      'createUIMessageHandler() requires canAccessSession when authorize is set: pass a (sessionId, caller, request) => boolean check or explicit canAccessSession: "any".',
    );
  }

  const authenticate = async (
    request: Request,
  ): Promise<
    | { readonly ok: true; readonly caller: AuthorizedCaller | undefined }
    | { readonly ok: false; readonly response: Response }
  > => {
    if (options.public === true) return { caller: undefined, ok: true };
    const caller = await options.authorize!(request);
    if (caller === null || caller === undefined) {
      return { ok: false, response: jsonError(401, "Unauthorized.") };
    }
    return { caller, ok: true };
  };

  const authorizeSession = async (
    request: Request,
    caller: AuthorizedCaller | undefined,
    sessionId: string,
  ): Promise<Response | undefined> => {
    if (options.public === true || caller === undefined || options.canAccessSession === "any") {
      return undefined;
    }
    const allowed = await options.canAccessSession(rootSessionIdOf(sessionId), caller, request);
    return allowed ? undefined : jsonError(403, "Forbidden.");
  };

  const GET: FetchHandler = async (request, ctx) => {
    const auth = await authenticate(request);
    if (!auth.ok) return auth.response;

    const url = new URL(request.url, "http://localhost");
    const sessionId =
      options.resolveSessionId !== undefined
        ? await options.resolveSessionId(request, { method: "GET" })
        : extractGetSessionId(url);
    if (sessionId === undefined || sessionId.length === 0) {
      return jsonError(400, "Missing session id.");
    }

    const forbidden = await authorizeSession(request, auth.caller, sessionId);
    if (forbidden !== undefined) return forbidden;

    const handle = runtime.session(sessionId);
    const snap = await handle.snapshot({ signal: request.signal });
    const knownCalls = knownCallsFromView(snap.view);
    const openDelivery = Object.values(snap.view.deliveries).find(
      (entry) => entry.status !== "settled",
    );
    const currentTurn = activeTurn(snap.view);
    if (currentTurn !== undefined && snap.view.session.status !== "ended") {
      const waitState = waiting(snap.view, currentTurn.turnId);
      if (waitState?.on === "interaction" && openDelivery === undefined) {
        return new Response(null, { headers: { "cache-control": "no-store" }, status: 204 });
      }
      if (ctx?.waitUntil !== undefined) {
        void handle.wake({ waitUntil: ctx.waitUntil }).catch(() => undefined);
      }
      const rootDelivery = rootDeliveryOfTurn(snap.view, currentTurn.turnId);
      return createUIMessageStreamResponseInternal(
        (signal) =>
          sliceActiveTurnStream(
            handle.stream({
              follow: true,
              signal,
              startIndex: currentTurn.introducedAt,
            }),
            currentTurn.turnId,
            snap.session.streamIndex,
          ),
        {
          headers: options.headers,
          knownCalls,
          messageId: rootDelivery?.deliveryId ?? currentTurn.turnId,
          sendReasoning: options.sendReasoning,
          sessionId,
          signal: request.signal,
        },
      );
    }

    if (openDelivery !== undefined && snap.view.session.status !== "ended") {
      if (ctx?.waitUntil !== undefined) {
        void handle.wake({ waitUntil: ctx.waitUntil }).catch(() => undefined);
      }
      return createUIMessageStreamResponseInternal(
        (signal) =>
          sliceDeliveryStream(
            handle.stream({
              follow: true,
              signal,
              startIndex: openDelivery.introducedAt,
            }),
            openDelivery.deliveryId,
          ),
        {
          headers: options.headers,
          knownCalls,
          messageId: openDelivery.deliveryId,
          sendReasoning: options.sendReasoning,
          sessionId,
          signal: request.signal,
        },
      );
    }

    return new Response(null, { headers: { "cache-control": "no-store" }, status: 204 });
  };

  const backend = getRuntimeBackend(runtime);
  const attachmentLimits = resolveAttachmentLimits();
  const maxJsonBytes = Math.max(
    MAX_BODY_BYTES,
    Math.ceil((attachmentLimits.maxTotalBytes * 4) / 3) + 64 * 1024,
  );

  const POST: FetchHandler = async (request, ctx) => {
    const auth = await authenticate(request);
    if (!auth.ok) return auth.response;
    const sessionAuth = auth.caller !== undefined ? callerToSessionAuth(auth.caller) : undefined;

    const parsed = await readJsonBody(request, maxJsonBytes);
    if (!parsed.ok) return parsed.response;

    const url = new URL(request.url, "http://localhost");
    const resolvedId =
      options.resolveSessionId !== undefined
        ? await options.resolveSessionId(request, { body: parsed.body, method: "POST" })
        : undefined;
    const sessionId =
      resolvedId !== undefined && resolvedId.length > 0
        ? resolvedId
        : extractPostSessionId(url, parsed.body);

    const forbidden = await authorizeSession(request, auth.caller, sessionId);
    if (forbidden !== undefined) return forbidden;

    const deliveryId =
      typeof parsed.body.deliveryId === "string" && parsed.body.deliveryId.length > 0
        ? parsed.body.deliveryId
        : undefined;

    const handle = runtime.session(sessionId);

    const sendNormalized = async (rawContent: MessageContent): Promise<Response> => {
      const normalized = await normalizeAndSpillMessageContent({
        blobs: backend.blobs,
        limits: attachmentLimits,
        raw: rawContent,
        sessionId,
      });
      if (!normalized.ok) return jsonError(normalized.status, normalized.error);
      const delivery = await handle.send(normalized.message, {
        ...(sessionAuth !== undefined && { auth: sessionAuth }),
        deliveryId,
        waitUntil: ctx?.waitUntil,
      });
      return createUIMessageStreamResponseInternal(delivery, {
        headers: options.headers,
        messageId: delivery.deliveryId,
        sendReasoning: options.sendReasoning,
        sessionId,
        signal: request.signal,
      });
    };

    const explicitAnswers = parseExplicitAnswers(parsed.body.answers);
    if (explicitAnswers !== undefined) {
      const snap = await handle.snapshot({ signal: request.signal });
      const knownCalls = knownCallsFromView(snap.view);
      const currentTurn = activeTurn(snap.view);
      const rootDelivery =
        currentTurn !== undefined ? rootDeliveryOfTurn(snap.view, currentTurn.turnId) : undefined;
      const delivery = await handle.respond(explicitAnswers, {
        ...(sessionAuth !== undefined && { auth: sessionAuth }),
        deliveryId,
        waitUntil: ctx?.waitUntil,
      });
      return createUIMessageStreamResponseInternal(delivery, {
        headers: options.headers,
        knownCalls,
        ...(rootDelivery !== undefined && { messageId: rootDelivery.deliveryId }),
        sendReasoning: options.sendReasoning,
        sessionId,
        signal: request.signal,
      });
    }

    if (parsed.body.trigger === "regenerate-message") {
      return jsonError(400, "Message regeneration is not supported on durable eve sessions.");
    }

    if (Array.isArray(parsed.body.messages) && parsed.body.messages.length > 0) {
      const messages = parsed.body.messages.filter(
        (m): m is Record<string, unknown> => m !== null && typeof m === "object",
      );
      const last = messages[messages.length - 1];
      if (last !== undefined && last.role === "assistant") {
        const extracted = extractToolApprovals(last);
        if (extracted.length > 0) {
          const snap = await handle.snapshot({ signal: request.signal });
          const pendingIds = new Set(snap.pending.map((item) => item.interactionId));
          const matching =
            pendingIds.size > 0
              ? extracted.filter((entry) => pendingIds.has(entry.answer.interactionId))
              : extracted;
          const selected = matching.length > 0 ? matching : extracted;
          const knownCalls = knownCallsFromView(snap.view);
          for (const entry of selected) {
            if (
              entry.callId !== undefined &&
              entry.toolName !== undefined &&
              !knownCalls.has(entry.callId)
            ) {
              knownCalls.set(entry.callId, {
                input: entry.input ?? {},
                toolName: entry.toolName,
              });
            }
          }
          const delivery = await handle.respond(
            selected.map((entry) => entry.answer),
            {
              ...(sessionAuth !== undefined && { auth: sessionAuth }),
              deliveryId,
              waitUntil: ctx?.waitUntil,
            },
          );
          const currentTurn = activeTurn(snap.view);
          const rootDelivery =
            currentTurn !== undefined
              ? rootDeliveryOfTurn(snap.view, currentTurn.turnId)
              : undefined;
          const responseMessageId =
            typeof last.id === "string" && last.id.length > 0
              ? last.id
              : (rootDelivery?.deliveryId ?? currentTurn?.turnId);
          return createUIMessageStreamResponseInternal(delivery, {
            headers: options.headers,
            knownCalls,
            ...(responseMessageId !== undefined && { messageId: responseMessageId }),
            sendReasoning: options.sendReasoning,
            sessionId,
            signal: request.signal,
          });
        }
      }

      if (last !== undefined && last.role === "user") {
        const content = extractUserMessageContent(last);
        if (content !== undefined) {
          return await sendNormalized(content);
        }
      }
    }

    if (typeof parsed.body.message === "string" && parsed.body.message.length > 0) {
      return await sendNormalized(parsed.body.message);
    }

    return jsonError(400, "Request body must contain a user message or tool approval response.");
  };

  const fetchHandler: FetchHandler = async (request, ctx) => {
    const method = request.method.toUpperCase();
    if (method === "GET") return await GET(request, ctx);
    if (method === "POST") return await POST(request, ctx);
    return Response.json(
      { error: "Method not allowed." },
      { headers: { allow: "GET, POST" }, status: 405 },
    );
  };

  return fetchHandler;
}
