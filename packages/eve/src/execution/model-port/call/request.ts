import {
  asSchema,
  type JSONSchema7,
  type Schema,
  jsonSchema,
  type FilePart,
  type ModelMessage,
  type PrepareStepFunction,
  type SystemModelMessage,
  type ToolResultPart,
  type ToolSet,
} from "ai";

import type { SessionAuthContext } from "#shared/session-types.js";
import type { ContextAccessor } from "#context/key.js";
import type { HistoryState } from "#context/keys.js";
import type { ModelProfile } from "#execution/model-port/model-profile.js";
import {
  applyConversationCacheControl,
  applySystemCacheBreakpoint,
  mergeGatewayAutoCaching,
  omitGatewayAutoCaching,
} from "#execution/model-port/prompt-cache.js";
import { resolveCallProviderOptions } from "#execution/model-port/provider-safety.js";
import {
  CONTINUATION_MESSAGE,
  createFrameworkUserMessage,
  type HarnessModelMessage,
  TOOL_RESULT_BOUNDARY,
} from "#harness/messages.js";
import type { HarnessSession } from "#harness/types.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { TASK_WAIT_DEFAULT_TIMEOUT_MS } from "#protocol/task-calls.js";
import { TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import type { HarnessTool, InstructionBlock } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";

export interface RequestMessages {
  readonly history: readonly HarnessModelMessage[];
  readonly historyState: HistoryState;
  readonly nonSystemMessages: readonly ModelMessage[];
}

export function publicToolsFromToolSet(
  tools: ToolSet | undefined,
): Readonly<Record<string, HarnessTool>> {
  if (tools === undefined) return {};
  return Object.fromEntries(
    Object.entries(tools)
      .filter(([name]) => name !== REPLY_TOOL_NAME)
      .map(([name, tool]) => [
        name,
        {
          deferred: false,
          description: typeof tool.description === "string" ? tool.description : "",
          name,
        },
      ]),
  );
}

export function stripDisabledProviderToolOptions(
  providerOptions: Readonly<Record<string, JsonObject>> | undefined,
  removedTools: ReadonlySet<string>,
): Record<string, JsonObject> | undefined {
  if (providerOptions === undefined) return undefined;
  const copy: Record<string, JsonObject> = { ...providerOptions };
  if (removedTools.has("web_search")) {
    const openai = copy.openai;
    if (openai !== undefined && Array.isArray(openai.include)) {
      const filtered = openai.include.filter((item) => item !== "web_search_call.action.sources");
      copy.openai =
        filtered.length === 0
          ? Object.fromEntries(Object.entries(openai).filter(([key]) => key !== "include"))
          : { ...openai, include: filtered };
    }
  }
  return copy;
}

export function stepProviderOptions(
  profile: Pick<ModelProfile, "anthropicCache" | "gateway" | "provider">,
  providerOptions: Readonly<Record<string, unknown>> | undefined,
): Record<string, JsonObject> | undefined {
  if (profile.gateway && profile.anthropicCache === undefined) {
    return mergeGatewayAutoCaching(providerOptions, profile.provider) as Record<string, JsonObject>;
  }
  return (
    providerOptions && profile.gateway ? omitGatewayAutoCaching(providerOptions) : providerOptions
  ) as Record<string, JsonObject> | undefined;
}

export function prepareStepRequest(input: {
  readonly agentTag?: string;
  readonly auth?: SessionAuthContext | null;
  readonly ctx?: Pick<ContextAccessor, "get">;
  readonly messages: readonly ModelMessage[];
  readonly profile: ModelProfile;
  readonly providerOptions?: Record<string, JsonObject>;
  readonly session: HarnessSession;
}): NonNullable<Awaited<ReturnType<PrepareStepFunction<ToolSet>>>> {
  const { profile } = input;
  const result: NonNullable<Awaited<ReturnType<PrepareStepFunction<ToolSet>>>> = {
    messages: profile.anthropicCache
      ? applyConversationCacheControl(input.messages, profile.anthropicCache)
      : [...input.messages],
  };

  const providerOptions = resolveCallProviderOptions({
    agentTag: input.agentTag,
    auth: input.auth ?? null,
    ctx: input.ctx,
    profile,
    providerOptions: input.providerOptions,
    session: input.session,
  });
  const stepOptions = stepProviderOptions(profile, providerOptions);
  if (stepOptions !== undefined) {
    result.providerOptions = stepOptions as NonNullable<typeof result.providerOptions>;
  }

  return result;
}

interface CacheWaitTarget {
  readonly profile: Pick<ModelProfile, "anthropicCache" | "gateway" | "provider">;
  readonly reference: { readonly promptCache?: { readonly experimentalCacheAwareWaits?: boolean } };
}

export function withCacheAwareWait(
  { profile, reference }: CacheWaitTarget,
  providerOptions: Readonly<Record<string, unknown>> | undefined,
  tools: ToolSet,
): ToolSet {
  const wait = tools[TASK_WAIT_TOOL_NAME];
  const ttl =
    reference.promptCache?.experimentalCacheAwareWaits &&
    (profile.anthropicCache?.ttl ??
      (profile.provider === "anthropic" &&
        (providerOptions?.gateway as { caching?: unknown } | undefined)?.caching === "auto" &&
        "5m"));
  if (!ttl || wait === undefined) return tools;
  const { jsonSchema: schema, validate } = asSchema(wait.inputSchema) as Schema & {
    readonly jsonSchema: JSONSchema7;
  };
  return {
    ...tools,
    [TASK_WAIT_TOOL_NAME]: {
      ...wait,
      inputSchema: jsonSchema(schema, {
        validate: async (value) => {
          const result = validate ? await validate(value) : { success: true as const, value };
          if (!result.success) return result;
          const input = result.value as { timeoutSeconds?: number };
          return {
            success: true,
            value: {
              ...input,
              timeoutSeconds: Math.min(
                input.timeoutSeconds ?? TASK_WAIT_DEFAULT_TIMEOUT_MS / 1e3,
                ttl === "5m" ? 240 : 3000,
              ),
            },
          };
        },
      }),
    },
  };
}

export type InstructionEntry = string | InstructionBlock;

export function modelInstructions(input: {
  readonly instructions: string | readonly InstructionEntry[];
  readonly profile: Pick<ModelProfile, "anthropicCache" | "gateway" | "provider">;
  readonly extraSystemNote?: string;
}): SystemModelMessage | SystemModelMessage[] | string | undefined {
  const { anthropicCache } = input.profile;
  const note = input.extraSystemNote ?? "";

  if (anthropicCache === undefined && typeof input.instructions === "string" && note === "") {
    return input.instructions === "" ? undefined : input.instructions;
  }

  const raw = typeof input.instructions === "string" ? [input.instructions] : input.instructions;
  const leadingEmptyBase =
    raw.length > 0 && (typeof raw[0] === "string" ? raw[0] === "" : raw[0]!.text === "");

  const blocks: InstructionBlock[] = [];
  let hasExplicitCacheControl = false;
  for (const entry of raw) {
    const text = typeof entry === "string" ? entry : entry.text;
    if (text === "") continue;
    const cacheControl = typeof entry !== "string" && entry.cacheControl === true;
    if (cacheControl) hasExplicitCacheControl = true;
    blocks.push(cacheControl ? { cacheControl: true, text } : { text });
  }
  if (note !== "") blocks.push({ text: note });
  if (blocks.length === 0) return undefined;

  const autoMarkBase =
    anthropicCache !== undefined && !hasExplicitCacheControl && !leadingEmptyBase;
  const messages = blocks.map((block, index): SystemModelMessage => {
    const base: SystemModelMessage = { content: block.text, role: "system" };
    const shouldMark =
      anthropicCache !== undefined &&
      (block.cacheControl === true || (autoMarkBase && index === 0));
    return shouldMark ? applySystemCacheBreakpoint([base], anthropicCache)[0]! : base;
  });
  return messages.length > 1 ? messages : messages[0];
}

type ToolOutputContentPart = Extract<
  ToolResultPart["output"],
  { readonly type: "content" }
>["value"][number];

export function moveToolResultFilesToUserMessages(
  messages: readonly ModelMessage[],
): ModelMessage[] {
  const moved: ModelMessage[] = [];
  let files: FilePart[] = [];
  for (const message of messages) {
    if (message.role !== "tool" && files.length > 0) {
      moved.push(createReturnedFilesMessage(files));
      files = [];
    }
    if (message.role !== "tool") {
      moved.push(message);
      continue;
    }
    const content = message.content.map((part) => {
      if (part.type !== "tool-result" || part.output.type !== "content") return part;
      const value = part.output.value.map((entry): ToolOutputContentPart => {
        if (entry.type !== "file") return entry;
        const file = { data: entry.data, mediaType: entry.mediaType, type: "file" } as FilePart;
        if (entry.filename !== undefined) file.filename = entry.filename;
        files.push(file);
        return {
          text: `Attached file ${entry.filename ?? "file"} (${entry.mediaType}) follows this tool result.`,
          type: "text",
        };
      });
      return { ...part, output: { ...part.output, value } };
    });
    moved.push({ ...message, content });
  }
  if (files.length > 0) moved.push(createReturnedFilesMessage(files));
  return moved;
}

function createReturnedFilesMessage(files: readonly FilePart[]): ModelMessage {
  return createFrameworkUserMessage("context.state", [
    { text: "Files returned by the preceding tool results:", type: "text" },
    ...files,
  ]);
}

function isRealUserMessage(message: ModelMessage): boolean {
  if (message.role !== "user") return false;
  const kind = (message as { readonly kind?: string }).kind;
  return kind === undefined || kind === "user";
}

export function withToolResultBoundary(
  messages: readonly ModelMessage[],
  profile?: Partial<Pick<ModelProfile, "rejectsAssistantFinalPrompt">>,
): ModelMessage[] {
  if (profile?.rejectsAssistantFinalPrompt !== true) return [...messages];
  const out: ModelMessage[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (message.role === "user" && out.at(-1)?.role === "tool") {
      for (let j = i; j < messages.length && messages[j]!.role === "user"; j += 1) {
        if (isRealUserMessage(messages[j]!)) {
          out.push({ content: TOOL_RESULT_BOUNDARY, role: "assistant" });
          break;
        }
      }
    }
    out.push(message);
  }
  return out;
}

export function withTrailingUserNote(
  messages: readonly ModelMessage[],
  note?: string,
  profile?: Partial<Pick<ModelProfile, "filesOutsideToolResults" | "rejectsAssistantFinalPrompt">>,
): ModelMessage[] {
  const base: readonly ModelMessage[] = profile?.filesOutsideToolResults
    ? moveToolResultFilesToUserMessages(messages)
    : messages;
  const encoded: ModelMessage[] =
    profile?.rejectsAssistantFinalPrompt === true
      ? withToolResultBoundary(base, profile)
      : [...base];
  if (note) {
    return [...encoded, createFrameworkUserMessage("execution.retry", note)];
  }
  if (profile?.rejectsAssistantFinalPrompt && encoded.at(-1)?.role === "assistant") {
    return [...encoded, createFrameworkUserMessage("execution.continuation", CONTINUATION_MESSAGE)];
  }
  return encoded;
}
