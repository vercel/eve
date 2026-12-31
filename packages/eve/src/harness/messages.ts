import type { ModelMessage, UserContent } from "ai";

import type { MessageContent, MessagePart } from "#shared/message-content.js";

import type { Answer } from "#shared/input.js";
import type { JsonObject } from "#shared/json.js";
import type { HistoryMessageKind } from "#shared/history-message.js";
import { TURN_ANCHOR_KEY, turnAnchorOf } from "#shared/turn-anchor.js";
import type { HarnessStepInput } from "#harness/types.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
import { attachInputText, readInputText } from "#shared/input-text.js";
import { mediaTypeEssence } from "#shared/attachments/media-metadata.js";
import { ANONYMOUS_PRINCIPAL, principalOf } from "#kernel/principal.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import type { UploadPolicy } from "#shared/upload-policy.js";
import type {
  SessionHistoryAssistantPart,
  SessionHistoryMessage,
  SessionHistoryToolPart,
} from "#shared/session-history.js";

export type FrameworkMessageKind = Exclude<HistoryMessageKind, "user">;

export type UserMessageKind = HistoryMessageKind;

export type UserModelMessage = Extract<ModelMessage, { readonly role: "user" }> & {
  readonly kind: UserMessageKind;
  readonly metadata?: Record<string, unknown>;
};

export type HarnessModelMessage =
  | Exclude<ModelMessage, { readonly role: "user" }>
  | UserModelMessage;

type FrameworkUserMessage = UserModelMessage & {
  readonly kind: FrameworkMessageKind;
};

export function createUserMessage(
  kind: FrameworkMessageKind,
  content: UserContent,
  metadata?: Record<string, unknown>,
): FrameworkUserMessage;
export function createUserMessage(
  kind: "user",
  content: UserContent,
  metadata?: Record<string, unknown>,
): UserModelMessage;
export function createUserMessage(
  kind: UserMessageKind,
  content: UserContent,
  metadata?: Record<string, unknown>,
): UserModelMessage {
  const message: UserModelMessage = { content, kind, role: "user" };
  return metadata === undefined ? message : { ...message, metadata };
}

export const IMPORTED_MESSAGE_METADATA_KEY = "eve.imported";

export const DELEGATED_URL_PROVENANCE_KEY = "eve.delegatedUrlProvenance";

export interface DelegatedUrlProvenance {
  readonly user?: readonly string[];
  readonly threadContext?: readonly string[];
  readonly imported?: readonly string[];
  readonly byTool?: Readonly<Record<string, readonly string[]>>;
}

export function serializeDelegatedUrlProvenance(provenance: DelegatedUrlProvenance): JsonObject {
  const result: Record<string, JsonObject | readonly string[]> = {};
  if (provenance.user !== undefined && provenance.user.length > 0) {
    result.user = [...provenance.user];
  }
  if (provenance.threadContext !== undefined && provenance.threadContext.length > 0) {
    result.threadContext = [...provenance.threadContext];
  }
  if (provenance.imported !== undefined && provenance.imported.length > 0) {
    result.imported = [...provenance.imported];
  }
  if (provenance.byTool !== undefined) {
    const byTool: Record<string, readonly string[]> = {};
    for (const [toolName, urls] of Object.entries(provenance.byTool)) {
      if (urls.length > 0) byTool[toolName] = [...urls];
    }
    if (Object.keys(byTool).length > 0) result.byTool = byTool;
  }
  return result;
}

export const IMPORTED_CALL_ID_PREFIX = "imported_";

export function createImportedHistoryMessages(
  history: readonly SessionHistoryMessage[],
  sessionHistory: readonly HarnessModelMessage[] = [],
): HarnessModelMessage[] {
  let nextCallIndex = nextImportedCallIndex(sessionHistory);
  const lowered: HarnessModelMessage[] = [];
  for (const message of history) {
    if (message.role === "user") {
      const content =
        message.text !== undefined
          ? message.text
          : message.parts.some((part) => part.type === "file")
            ? userContentOf(message.parts)
            : message.parts.map((part) => (part.type === "text" ? part.text : "")).join("\n");
      lowered.push(createUserMessage("user", content, { [IMPORTED_MESSAGE_METADATA_KEY]: true }));
      continue;
    }
    if ("text" in message && message.text !== undefined) {
      lowered.push({ content: message.text, role: "assistant" });
      continue;
    }
    const { messages, nextIndex } = lowerAssistantHistoryParts(message.parts!, nextCallIndex);
    nextCallIndex = nextIndex;
    lowered.push(...messages);
  }
  return lowered;
}

function lowerAssistantHistoryParts(
  parts: readonly SessionHistoryAssistantPart[],
  startIndex: number,
): { readonly messages: HarnessModelMessage[]; readonly nextIndex: number } {
  let nextIndex = startIndex;
  const messages: HarnessModelMessage[] = [];
  let pendingText: Array<{ readonly text: string; readonly type: "text" }> = [];
  let pendingCalls: Array<{
    readonly call: SessionHistoryToolPart;
    readonly toolCallId: string;
  }> = [];

  const flushCalls = (): void => {
    if (pendingCalls.length === 0) return;
    messages.push({
      content: [
        ...pendingText,
        ...pendingCalls.map(({ call, toolCallId }) => ({
          input: call.input ?? {},
          toolCallId,
          toolName: call.name,
          type: "tool-call" as const,
        })),
      ],
      role: "assistant",
    });
    messages.push({
      content: pendingCalls.map(({ call, toolCallId }) => ({
        output:
          call.error !== undefined
            ? { type: "error-text" as const, value: call.error }
            : typeof call.output === "string"
              ? { type: "text" as const, value: call.output }
              : { type: "json" as const, value: call.output },
        toolCallId,
        toolName: call.name,
        type: "tool-result" as const,
      })),
      role: "tool",
    });
    pendingText = [];
    pendingCalls = [];
  };

  for (const part of parts) {
    if (part.type === "text") {
      flushCalls();
      pendingText.push({ text: part.text, type: "text" });
    } else {
      pendingCalls.push({
        call: part,
        toolCallId: `${IMPORTED_CALL_ID_PREFIX}${String(nextIndex++)}`,
      });
    }
  }
  flushCalls();
  if (pendingText.length > 0) {
    messages.push({
      content: pendingText.length === 1 ? pendingText[0]!.text : pendingText,
      role: "assistant",
    });
  }
  return { messages, nextIndex };
}

function nextImportedCallIndex(sessionHistory: readonly HarnessModelMessage[]): number {
  let next = 0;
  for (const message of sessionHistory) {
    if (message.role !== "assistant" || typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type !== "tool-call" || !part.toolCallId.startsWith(IMPORTED_CALL_ID_PREFIX)) {
        continue;
      }
      const index = Number(part.toolCallId.slice(IMPORTED_CALL_ID_PREFIX.length));
      if (Number.isInteger(index) && index >= next) next = index + 1;
    }
  }
  return next;
}

export const CONTINUATION_MESSAGE = "Continue.";

export function createFrameworkUserMessage(
  kind: FrameworkMessageKind,
  content: UserContent,
  metadata?: Record<string, unknown>,
): FrameworkUserMessage {
  return createUserMessage(kind, content, metadata);
}

export { turnAnchorOf };
export const MESSAGE_ORIGIN_KEY = "eve.origin";
export const AUTHOR_KIND_KEY = "eve.kind";

export function anchorToTurn<T extends HarnessModelMessage>(message: T, turnId: string): T {
  const metadata = (message as { readonly metadata?: Record<string, unknown> }).metadata;
  return { ...message, metadata: { ...metadata, [TURN_ANCHOR_KEY]: turnId } };
}

export function messageOriginOf(message: HarnessModelMessage): "injected" | undefined {
  const origin = (message as { readonly metadata?: Record<string, unknown> }).metadata?.[
    MESSAGE_ORIGIN_KEY
  ];
  return origin === "injected" ? "injected" : undefined;
}

export function isUserMessageKind(value: unknown): value is UserMessageKind {
  return value === "user" || isFrameworkMessageKind(value);
}

export function isUserModelMessage(message: ModelMessage): message is UserModelMessage {
  if (message.role !== "user") return false;
  const { kind } = message as ModelMessage & { readonly kind?: unknown };
  return isUserMessageKind(kind);
}

export function validateHarnessModelMessages(
  messages: readonly ModelMessage[],
): HarnessModelMessage[] {
  const validated: HarnessModelMessage[] = [];
  for (const message of messages) {
    if (message.role !== "user") {
      validated.push(message);
      continue;
    }
    if (!isUserModelMessage(message)) {
      throw new TypeError("Expected every user-role model message to have a kind.");
    }
    validated.push(message);
  }
  return validated;
}

export function isFrameworkMessageKind(value: unknown): value is FrameworkMessageKind {
  return (
    value === "context.instruction" ||
    value === "context.state" ||
    value === "context.compaction" ||
    value === "memory.load" ||
    value === "execution.continuation" ||
    value === "execution.retry" ||
    value === "task.result"
  );
}

type FrameworkStepInput = HarnessStepInput & {
  readonly frameworkMessageKind?: FrameworkMessageKind;
};

export function markFrameworkStepInput<T extends object>(input: T, kind: FrameworkMessageKind): T {
  return { ...input, frameworkMessageKind: kind };
}

export function frameworkMessageKindForStepInput(
  input: object | undefined,
): FrameworkMessageKind | undefined {
  if (input === undefined) return undefined;
  const { frameworkMessageKind } = input as FrameworkStepInput;
  return isFrameworkMessageKind(frameworkMessageKind) ? frameworkMessageKind : undefined;
}

type TurnInput = Omit<HarnessStepInput, "answers"> & { readonly answers?: readonly Answer[] };

function intersectAllowedMediaTypes(
  a: readonly string[] | "*",
  b: readonly string[] | "*",
): readonly string[] | "*" {
  if (a === "*") return b;
  if (b === "*") return a;
  const left = a.map(mediaTypeEssence);
  const right = b.map(mediaTypeEssence);
  const matches = (pattern: string, candidate: string): boolean => {
    if (pattern === "*/*" || pattern === candidate) return true;
    return pattern.endsWith("/*") && candidate.startsWith(pattern.slice(0, -1));
  };
  const out = new Set<string>();
  for (const item of left) {
    if (right.some((other) => matches(other, item))) out.add(item);
  }
  for (const item of right) {
    if (left.some((other) => matches(other, item))) out.add(item);
  }
  return [...out];
}

export function mergeUploadPolicies(
  a: UploadPolicy | undefined,
  b: UploadPolicy | undefined,
): UploadPolicy | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  if (a === "disabled" || b === "disabled") return "disabled";
  return {
    allowedMediaTypes: intersectAllowedMediaTypes(a.allowedMediaTypes, b.allowedMediaTypes),
    maxBytes: Math.min(a.maxBytes, b.maxBytes),
  };
}

function coalesceList<T>(
  a: readonly T[] | undefined,
  b: readonly T[] | undefined,
): readonly T[] | undefined {
  const merged = [...(a ?? []), ...(b ?? [])];
  return merged.length > 0 ? merged : undefined;
}

function hasTurnPayload(input: TurnInput): boolean {
  return (
    input.message !== undefined ||
    (input.context !== undefined && input.context.length > 0) ||
    (input.history !== undefined && input.history.length > 0)
  );
}

export function coalesceTurnInputs<T extends TurnInput>(a: T, b: T): T {
  const answers = coalesceList(a.answers, b.answers);
  const aHasPayload = hasTurnPayload(a);
  const bHasPayload = hasTurnPayload(b);
  const auth =
    a.auth === undefined ? b.auth : b.auth === undefined || !bHasPayload ? a.auth : b.auth;
  const mergedSteeredBy: SessionAuthContext[] = [];
  const seenPrincipals = new Set<string>();
  const pushSteered = (candidate: SessionAuthContext | null | undefined) => {
    if (candidate === undefined || candidate === null) return;
    const key = principalOf(candidate);
    if (key === ANONYMOUS_PRINCIPAL || seenPrincipals.has(key)) return;
    seenPrincipals.add(key);
    mergedSteeredBy.push(candidate);
  };
  for (const entry of a.steeredBy ?? []) pushSteered(entry);
  if (
    aHasPayload &&
    bHasPayload &&
    a.auth !== undefined &&
    b.auth !== undefined &&
    principalOf(a.auth) !== principalOf(b.auth)
  ) {
    pushSteered(a.auth);
  }
  for (const entry of b.steeredBy ?? []) pushSteered(entry);
  const steeredBy = mergedSteeredBy.length > 0 ? mergedSteeredBy : undefined;
  const message = coalesceMessage(a.message, b.message);
  const context = coalesceList(a.context, b.context);
  const history = coalesceList(a.history, b.history);
  const deliveries = coalesceList(a.deliveries, b.deliveries);
  const frameworkMessageKind = coalesceFrameworkMessageKind(a, b);
  const ephemeralContext = coalesceList(readClientContext(a), readClientContext(b));
  const metadata = mergeStepMetadata(a.metadata, b.metadata);
  const outputSchema = b.outputSchema ?? a.outputSchema;
  const uploadPolicy = mergeUploadPolicies(a.uploadPolicy, b.uploadPolicy);
  const result = {
    ...(deliveries && { deliveries }),
    ...(answers && { answers }),
    ...(auth !== undefined && { auth }),
    ...(steeredBy !== undefined && { steeredBy }),
    ...(message !== undefined && { message }),
    ...(context && { context }),
    ...(history && { history }),
    ...(metadata !== undefined && { metadata }),
    ...(outputSchema !== undefined && { outputSchema }),
    ...(uploadPolicy !== undefined && { uploadPolicy }),
  };
  const inputText =
    normalizeMessage(a.message) === undefined
      ? readInputText(b)
      : normalizeMessage(b.message) === undefined
        ? readInputText(a)
        : undefined;
  return attachClientContext(
    attachInputText(
      frameworkMessageKind === undefined
        ? result
        : markFrameworkStepInput(result, frameworkMessageKind),
      inputText,
    ) as T,
    ephemeralContext,
  );
}

export function normalizeMessage(content: MessageContent | undefined): MessageContent | undefined {
  if (content === undefined) {
    return undefined;
  }

  if (typeof content === "string") {
    return content.trim().length > 0 ? content : undefined;
  }

  const parts = content.filter((part) => part.type !== "text" || part.text.trim().length > 0);
  if (parts.length === 0) {
    return undefined;
  }
  return parts.length === content.length ? content : parts;
}

export const TOOL_RESULT_BOUNDARY = "…";

export function normalizeModelMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  return messages.flatMap((message) => {
    if (typeof message.content === "string") {
      return message.content.trim().length > 0 ? [message] : [];
    }

    const content = message.content.filter(
      (part) => part.type !== "text" || part.text.trim().length > 0,
    );
    if (content.length === 0) return [];
    return content.length === message.content.length
      ? [message]
      : [{ ...message, content } as ModelMessage];
  });
}

export function resolveAssistantStepText(
  messages: readonly ModelMessage[],
  fallback: string | undefined,
): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant") {
      continue;
    }

    const text = extractMessageText(message);
    if (text.trim().length > 0) {
      return text;
    }
  }

  if (fallback !== undefined && fallback.trim().length > 0) {
    return fallback;
  }

  return null;
}

function extractMessageText(message: ModelMessage): string {
  if (typeof message.content === "string") {
    return message.content;
  }

  if (!Array.isArray(message.content)) {
    return "";
  }

  return message.content
    .flatMap((part) => {
      if (typeof part === "string") {
        return [part];
      }

      return "type" in part && part.type === "text" && typeof part.text === "string"
        ? [part.text]
        : [];
    })
    .join("");
}

function coalesceFrameworkMessageKind(
  a: TurnInput,
  b: TurnInput,
): FrameworkMessageKind | undefined {
  const ka = frameworkMessageKindForStepInput(a);
  const kb = frameworkMessageKindForStepInput(b);
  if (a.message === undefined) return kb;
  if (b.message === undefined) return ka;
  return ka === kb ? ka : undefined;
}

function coalesceMessage(rawA?: MessageContent, rawB?: MessageContent): MessageContent | undefined {
  const a = normalizeMessage(rawA);
  const b = normalizeMessage(rawB);
  if (a === undefined) return b;
  if (b === undefined) return a;
  return appendMessage({ appended: b, existing: a });
}

export function appendMessage(input: {
  readonly appended: MessageContent;
  readonly existing: MessageContent;
}): MessageContent {
  if (typeof input.existing === "string" && typeof input.appended === "string") {
    return `${input.existing}\n\n${input.appended}`;
  }
  return [...partsOf(input.existing), ...partsOf(input.appended)];
}

function partsOf(value: MessageContent): readonly MessagePart[] {
  if (typeof value !== "string") return value;
  return value.length > 0 ? [{ text: value, type: "text" }] : [];
}

function dedupeStrings(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): readonly string[] | undefined {
  const merged = [...new Set([...(a ?? []), ...(b ?? [])])];
  return merged.length > 0 ? merged : undefined;
}

function readDelegatedProvenance(value: unknown): DelegatedUrlProvenance | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as DelegatedUrlProvenance;
}

function mergeDelegatedUrlProvenance(
  a: DelegatedUrlProvenance | undefined,
  b: DelegatedUrlProvenance | undefined,
): DelegatedUrlProvenance | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const user = dedupeStrings(a.user, b.user);
  const threadContext = dedupeStrings(a.threadContext, b.threadContext);
  const imported = dedupeStrings(a.imported, b.imported);
  const toolNames = new Set([...Object.keys(a.byTool ?? {}), ...Object.keys(b.byTool ?? {})]);
  const byToolEntries: [string, readonly string[]][] = [];
  for (const name of toolNames) {
    const urls = dedupeStrings(a.byTool?.[name], b.byTool?.[name]);
    if (urls !== undefined) byToolEntries.push([name, urls]);
  }
  return {
    ...(user !== undefined && { user }),
    ...(threadContext !== undefined && { threadContext }),
    ...(imported !== undefined && { imported }),
    ...(byToolEntries.length > 0 && { byTool: Object.fromEntries(byToolEntries) }),
  };
}

function mergeStepMetadata(
  a: TurnInput["metadata"],
  b: TurnInput["metadata"],
): TurnInput["metadata"] {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const provA = readDelegatedProvenance(a[DELEGATED_URL_PROVENANCE_KEY]);
  const provB = readDelegatedProvenance(b[DELEGATED_URL_PROVENANCE_KEY]);
  if (provA === undefined || provB === undefined) return b;
  const merged = mergeDelegatedUrlProvenance(provA, provB);
  if (merged === undefined) return b;
  return {
    ...b,
    [DELEGATED_URL_PROVENANCE_KEY]: serializeDelegatedUrlProvenance(merged),
  };
}

export function userContentOf(message: MessageContent): string | UserContent {
  return typeof message === "string" ? message : [...message];
}
