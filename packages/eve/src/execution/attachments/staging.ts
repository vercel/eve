import { createHash } from "node:crypto";
import { basename, dirname, extname } from "node:path";
import type { FilePart, ModelMessage, TextPart, ToolResultPart, UserContent } from "ai";

import { buildAdapterContext } from "#channel/adapter-context.js";
import type { ChannelAdapterContext, FetchFileResult } from "#channel/adapter.js";
import { getAdapterKind } from "#channel/adapter.js";
import { buildChannelContext } from "#channel/session.js";
import type { ContextAccessor } from "#context/key.js";
import { SandboxKey, SessionIdKey, UploadPolicyKey } from "#context/keys.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { ChannelKey } from "#execution/session/runtime-context-keys.js";
import { isUnresolvedFileData, readFileData } from "#attachments/data.js";
import { EveAttachmentError } from "#attachments/errors.js";
import { createLogger } from "#context/logging.js";
import { maxBytesOf } from "#attachments/limited-read.js";
import { verifyMediaType } from "#shared/attachments/media-metadata.js";
import { readMediaMetadata } from "#attachments/read-media-metadata.js";
import {
  DEFAULT_UPLOAD_POLICY,
  uploadPolicyRejectionNote,
  type UploadPolicy,
} from "#channel/upload-policy.js";
import { createPublicDownloads, type PublicDownloads } from "#attachments/public-link.js";
import { deserializeUrlFilePart, isSerializedUrlFilePart } from "#attachments/url-refs.js";
import {
  cacheRefBytes,
  readCachedRefBytes,
  readThroughRefCache,
} from "#attachments/sandbox-ref-cache.js";
import {
  decodeSandboxRef,
  encodeSandboxRef,
  inlinesSandboxRefAsBytes,
  isSandboxRefUrl,
  MAX_FORCED_INLINE_BYTES,
  SANDBOX_URL_SCHEME,
  type SandboxRef,
} from "#shared/attachments/sandbox-refs.js";
import type { SandboxSession } from "#definitions/authoring/sandbox.js";
import { readSandboxFileBounded } from "#sandbox/runtime/bounded-read.js";
import type { SandboxAccess } from "#sandbox/state.js";
import {
  MAX_INLINE_HISTORY_FILE_BYTES,
  MAX_INLINE_HISTORY_RESULT_BYTES,
} from "#execution/tool-port/project-tool-output.js";
import type {
  AttachmentByteReader,
  AttachmentRenderDecision,
  AttachmentView,
  RenderAttachment,
} from "#shared/harness-definition.js";

const ATTACHMENTS_ROOT = ".eve/attachments";
const HYDRATED_BLOB_PART = Symbol.for("eve:hydrated-blob-part");

const log = createLogger("harness.attachment-staging");

const UNSAFE_FILENAME_CHARS = /[^\w.-]+/g;
const SHA_PREFIX_LENGTH = 16;

const DEFAULT_MEDIA_TYPE = "application/octet-stream";

const MEDIA_TYPE_EXTENSIONS: Readonly<Record<string, string>> = {
  "application/pdf": ".pdf",
  "image/gif": ".gif",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
};

type ToolResultOutput = ToolResultPart["output"];
type ToolOutputContentPart = Extract<ToolResultOutput, { type: "content" }>["value"][number];
type ToolOutputFilePart = Extract<ToolOutputContentPart, { type: "file" }>;

type UserFileMessage = Extract<HarnessModelMessage, { readonly role: "user" }> & {
  readonly content: Exclude<UserContent, string>;
};

export function hasUserFileParts(message: HarnessModelMessage): message is UserFileMessage {
  return message.role === "user" && Array.isArray(message.content) && hasFileParts(message.content);
}

export async function stageAttachmentsToSandbox(
  message: string | UserContent,
  ctx: ContextAccessor,
): Promise<string | UserContent> {
  if (!Array.isArray(message) || !hasFileParts(message)) {
    return message;
  }
  return (await createContentStager(ctx))(message);
}

export async function stageHistoryAttachments(
  messages: readonly HarnessModelMessage[],
  ctx: ContextAccessor,
): Promise<HarnessModelMessage[]> {
  if (!messages.some(hasUserFileParts)) {
    return [...messages];
  }
  const stage = await createContentStager(ctx);
  return Promise.all(
    messages.map(async (message) =>
      hasUserFileParts(message) ? { ...message, content: await stage(message.content) } : message,
    ),
  );
}

async function createContentStager(
  ctx: ContextAccessor,
): Promise<(content: Exclude<UserContent, string>) => Promise<UserContent>> {
  const adapter = ctx.get(ChannelKey);
  const policy = adapter?.uploadPolicy ?? ctx.get(UploadPolicyKey);
  const refCache = refCacheScope(ctx);
  const sandbox = await activeSandbox(refCache.access);
  if (sandbox === null) {
    return async (content) =>
      reconstitueFilePartUrls(content).map((part) => {
        if (part.type !== "file" || isSandboxRefUrl(part.data)) return part;
        if (policy === "disabled") return uploadPolicyRejectionNote(part, policy)!;
        const data = readFileData(part.data);
        if (policy !== undefined && (data.kind === "bytes" || data.kind === "reference")) {
          const declared = part.mediaType ?? DEFAULT_MEDIA_TYPE;
          const bytes = data.kind === "bytes" ? data.bytes : undefined;
          const rejected = uploadPolicyRejectionNote(
            part,
            policy,
            bytes ? verifyMediaType(bytes, declared) : declared,
            bytes?.byteLength,
          );
          if (rejected) return rejected;
        }
        return data.kind !== "reference"
          ? attachmentNote(part, "could not be stored: no sandbox is available.")
          : part;
      });
  }

  const adapterCtx: ChannelAdapterContext = adapter
    ? buildAdapterContext(adapter, ctx)
    : {
        ctx,
        state: {},
        session: buildChannelContext(ctx).session,
      };
  const downloads = createPublicDownloads(maxBytesOf(policy ?? DEFAULT_UPLOAD_POLICY));

  return (content) =>
    Promise.all(
      reconstitueFilePartUrls(content).map(async (part) =>
        part.type === "file"
          ? stageFilePart(part, sandbox, adapterCtx, downloads, policy, refCache)
          : part,
      ),
    );
}

export async function stageToolResultMedia<T extends ModelMessage>(
  messages: readonly T[],
  ctx: ContextAccessor,
  options?: { readonly mode?: "sandbox" | "inline" },
): Promise<T[]> {
  if (!messages.some(hasInlineToolResultFile)) {
    return [...messages];
  }
  const mode = options?.mode ?? "sandbox";
  const refCache = refCacheScope(ctx);
  let sandboxPromise: Promise<SandboxSession | null> | undefined;
  const openSandbox = () => (sandboxPromise ??= activeSandbox(refCache.access));
  return Promise.all(
    messages.map(async (message) => {
      if (message.role !== "tool" || !hasInlineToolResultFile(message)) {
        return message;
      }
      const content = await Promise.all(
        message.content.map(async (part) =>
          part.type === "tool-result"
            ? {
                ...part,
                output: await stageToolOutputFiles(part.output, openSandbox, refCache, mode),
              }
            : part,
        ),
      );
      return { ...message, content };
    }),
  );
}

function parseSandboxRefUrl(value: unknown): URL | undefined {
  if (isSandboxRefUrl(value)) return value;
  if (typeof value === "string" && value.startsWith(SANDBOX_URL_SCHEME)) {
    try {
      const parsed = new URL(value);
      return isSandboxRefUrl(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function reconstituteToolOutputSandboxRefs(output: ToolResultOutput): ToolResultOutput {
  if (output.type !== "content") return output;
  let changed = false;
  const value = output.value.map((item) => {
    if (item.type === "file") {
      if (
        item.data !== null &&
        typeof item.data === "object" &&
        item.data.type === "url" &&
        typeof item.data.url === "string"
      ) {
        const parsed = parseSandboxRefUrl(item.data.url);
        if (parsed !== undefined) {
          changed = true;
          return { ...item, data: { ...item.data, url: parsed } };
        }
      } else if (typeof item.data === "string") {
        const parsed = parseSandboxRefUrl(item.data);
        if (parsed !== undefined) {
          changed = true;
          return { ...item, data: { type: "url" as const, url: parsed } };
        }
      }
    }
    return item;
  });
  return changed ? { ...output, value } : output;
}

function reconstituteSandboxRefUrls(messages: readonly ModelMessage[]): readonly ModelMessage[] {
  let changed = false;
  const out = messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    if (message.role === "user") {
      let contentChanged = false;
      const content = message.content.map((part) => {
        if (part.type === "file" && typeof part.data === "string") {
          const parsed = parseSandboxRefUrl(part.data);
          if (parsed !== undefined) {
            contentChanged = true;
            return { ...part, data: parsed };
          }
        }
        if (part.type === "image" && typeof part.image === "string") {
          const parsed = parseSandboxRefUrl(part.image);
          if (parsed !== undefined) {
            contentChanged = true;
            return { ...part, image: parsed };
          }
        }
        return part;
      });
      if (!contentChanged) return message;
      changed = true;
      return { ...message, content };
    }
    if (message.role === "tool") {
      let contentChanged = false;
      const content = message.content.map((part) => {
        if (part.type !== "tool-result") return part;
        const nextOutput = reconstituteToolOutputSandboxRefs(part.output);
        if (nextOutput === part.output) return part;
        contentChanged = true;
        return { ...part, output: nextOutput };
      });
      if (!contentChanged) return message;
      changed = true;
      return { ...message, content };
    }
    return message;
  });
  return changed ? out : messages;
}

export async function hydrateSandboxAttachments(
  input: readonly ModelMessage[],
  ctx: ContextAccessor,
  render: RenderAttachment,
): Promise<ModelMessage[]> {
  const messages = replaceUnresolvedFileParts(reconstituteSandboxRefUrls(input));
  if (!messagesContainHydratableAttachment(messages)) {
    return messages;
  }

  const read = sandboxRefReader(ctx.get(SandboxKey), ctx.get(SessionIdKey));
  const out = new Array<ModelMessage>(messages.length);
  const work: Promise<void>[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (!messageContainsHydratableAttachment(message)) {
      out[i] = message;
      continue;
    }
    work.push(
      hydrateMessageContent(message.content, read, render).then((content) => {
        out[i] = { ...message, content } as ModelMessage;
      }),
    );
  }
  await Promise.all(work);
  return out;
}

interface RefCacheScope {
  readonly access: SandboxAccess | undefined;
  readonly scope: string | undefined;
}

function refCacheScope(ctx: ContextAccessor): RefCacheScope {
  const access = ctx.get(SandboxKey);
  return { access, scope: access?.sessionId ?? ctx.get(SessionIdKey) };
}

type SandboxRefReader = (ref: SandboxRef) => Promise<Uint8Array | null>;

function sandboxRefReader(
  access: SandboxAccess | undefined,
  sessionId: string | undefined,
): SandboxRefReader {
  let sandbox: Promise<SandboxSession | null> | undefined;
  const scope = access?.sessionId ?? sessionId;
  return async (ref) => {
    const cached =
      scope === undefined
        ? undefined
        : readCachedRefBytes(scope, access?.currentGeneration?.(), ref);
    if (cached !== undefined) return cached;
    if (access === undefined) {
      throw new Error(
        `Cannot hydrate attachment ${ref.path}: no SandboxKey is bound on the active eve context. ` +
          "Hydration must run inside a step scope with the framework sandbox provider installed.",
      );
    }
    const active = await (sandbox ??= activeSandbox(access));
    if (scope === undefined) return await readSandboxRefBytes(ref, active);
    return await readThroughRefCache(
      scope,
      ref,
      () => readSandboxRefBytes(ref, active),
      () => access.currentGeneration?.(),
    );
  };
}

async function activeSandbox(access: SandboxAccess | undefined): Promise<SandboxSession | null> {
  if (access === undefined) return null;
  try {
    return await access.open();
  } catch (error) {
    log.warn("session sandbox unavailable, degrading attachments to text", { error });
    return null;
  }
}

function replaceUnresolvedFileParts(messages: readonly ModelMessage[]): ModelMessage[] {
  let changed = false;
  const result = messages.map((message) => {
    if (message.role !== "user" || !Array.isArray(message.content)) return message;
    if (!message.content.some(isUnresolvedFilePart)) return message;
    changed = true;
    const content = message.content.map((part) =>
      isUnresolvedFilePart(part) ? attachmentNote(part, "could not be retrieved.") : part,
    );
    return { ...message, content };
  });
  return changed ? result : (messages as ModelMessage[]);
}

function isUnresolvedFilePart(part: Exclude<UserContent, string>[number]): part is FilePart {
  return part.type === "file" && !isSandboxRefUrl(part.data) && isUnresolvedFileData(part.data);
}

function hasFileParts(content: Exclude<UserContent, string>): boolean {
  for (const part of content) {
    if (part.type === "file") {
      return true;
    }
  }
  return false;
}

function messagesContainHydratableAttachment(messages: readonly ModelMessage[]): boolean {
  for (const message of messages) {
    if (messageContainsHydratableAttachment(message)) {
      return true;
    }
  }
  return false;
}

function isInlineUserFilePart(part: unknown): part is FilePart {
  return (
    part !== null &&
    typeof part === "object" &&
    (part as { type?: unknown }).type === "file" &&
    !isSandboxRefUrl((part as FilePart).data) &&
    Reflect.get(part, HYDRATED_BLOB_PART) !== true
  );
}

function messageContainsHydratableAttachment(message: ModelMessage): boolean {
  const content = message.content;
  if (!Array.isArray(content)) {
    return false;
  }
  for (const part of content) {
    if (isSandboxRefFilePart(part) || isSandboxRefImagePart(part) || isInlineUserFilePart(part)) {
      return true;
    }
    if (
      part.type === "tool-result" &&
      contentOutputParts(part.output).some(
        (item) => isToolOutputRefFile(item) || isInlineToolOutputFile(item),
      )
    ) {
      return true;
    }
  }
  return false;
}

function contentOutputParts(output: ToolResultOutput): readonly ToolOutputContentPart[] {
  return output.type === "content" ? output.value : [];
}

function hasInlineToolResultFile(message: ModelMessage): boolean {
  return (
    message.role === "tool" &&
    message.content.some(
      (part) =>
        part.type === "tool-result" && contentOutputParts(part.output).some(isInlineToolOutputFile),
    )
  );
}

function isInlineToolOutputFile(part: ToolOutputContentPart): part is ToolOutputFilePart {
  const rec = part as {
    readonly type?: unknown;
    readonly data?: unknown;
    readonly mediaType?: unknown;
  };
  if (rec.type === "file") {
    return (
      rec.data !== null &&
      typeof rec.data === "object" &&
      (rec.data as { readonly type?: unknown }).type === "data"
    );
  }
  return (
    (rec.type === "file-data" || rec.type === "image-data" || rec.type === "media") &&
    typeof rec.data === "string" &&
    typeof rec.mediaType === "string"
  );
}

function toolOutputRefUrl(part: ToolOutputContentPart): URL | undefined {
  const rec = part as {
    readonly data?: unknown;
    readonly image?: unknown;
    readonly type?: unknown;
    readonly url?: unknown;
  };
  if (rec.type === "file") {
    if (
      rec.data !== null &&
      typeof rec.data === "object" &&
      (rec.data as { readonly type?: unknown }).type === "url"
    ) {
      return parseSandboxRefUrl((rec.data as { readonly url?: unknown }).url);
    }
    return parseSandboxRefUrl(rec.data);
  }
  if (rec.type === "image-url" || rec.type === "file-url") {
    return parseSandboxRefUrl(rec.url);
  }
  if (rec.type === "image") {
    return parseSandboxRefUrl(rec.image);
  }
  return undefined;
}

function isToolOutputRefFile(part: ToolOutputContentPart): boolean {
  return toolOutputRefUrl(part) !== undefined;
}

async function stageToolOutputFiles(
  output: ToolResultOutput,
  openSandbox: () => Promise<SandboxSession | null>,
  refCache: RefCacheScope,
  mode: "sandbox" | "inline" = "sandbox",
): Promise<ToolResultOutput> {
  if (output.type !== "content" || !output.value.some(isInlineToolOutputFile)) {
    return output;
  }
  let cumulativeInlineBytes = 0;
  const value: ToolOutputContentPart[] = [];
  for (const part of output.value) {
    if (!isInlineToolOutputFile(part)) {
      value.push(part);
      continue;
    }
    const rec = part as {
      readonly data: { readonly data: string; readonly type: "data" } | string;
      readonly filename?: string;
      readonly mediaType: string;
      readonly type: string;
    };
    const rawData = typeof rec.data === "string" ? rec.data : rec.data.data;
    const data = readFileData(rawData);
    if (data.kind === "link") {
      value.push(part);
      continue;
    }
    if (
      mode === "inline" &&
      data.kind === "bytes" &&
      data.bytes.byteLength <= MAX_INLINE_HISTORY_FILE_BYTES &&
      cumulativeInlineBytes + data.bytes.byteLength <= MAX_INLINE_HISTORY_RESULT_BYTES
    ) {
      cumulativeInlineBytes += data.bytes.byteLength;
      value.push(part);
      continue;
    }
    const sandbox = await openSandbox();
    const notePart: ToolOutputFilePart = {
      data: { data: rawData, type: "data" },
      ...(rec.filename !== undefined && { filename: rec.filename }),
      mediaType: rec.mediaType,
      type: "file",
    };
    if (sandbox === null || data.kind !== "bytes") {
      value.push(unstoredFileNote(notePart));
      continue;
    }
    try {
      const ref = await writeSandboxRef(data.bytes, rec.mediaType, rec.filename, sandbox, refCache);
      value.push({
        ...(part as Record<string, unknown>),
        ...(rec.filename !== undefined && { filename: rec.filename }),
        data: { type: "url" as const, url: encodeSandboxRef(ref) },
        mediaType: ref.mediaType,
        type: "file",
      });
    } catch (error) {
      log.warn("sandbox write failed for a tool-result file, degrading it to text", { error });
      value.push(unstoredFileNote(notePart));
    }
  }
  return { ...output, value };
}

function unstoredFileNote(part: ToolOutputFilePart): ToolOutputContentPart {
  return {
    text: `Returned file ${part.filename ?? "file"} (${part.mediaType}) could not be stored.`,
    type: "text",
  };
}

function isSandboxRefFilePart(part: unknown): part is FilePart {
  return (
    part !== null &&
    typeof part === "object" &&
    (part as { type?: unknown }).type === "file" &&
    isSandboxRefUrl((part as FilePart).data)
  );
}

function isSandboxRefImagePart(
  part: unknown,
): part is { readonly image: URL; readonly mediaType?: string; readonly type: "image" } {
  return (
    part !== null &&
    typeof part === "object" &&
    (part as { readonly type?: unknown }).type === "image" &&
    isSandboxRefUrl((part as { readonly image?: unknown }).image)
  );
}

function sandboxAttachmentView(
  ref: SandboxRef,
  source: "user" | "tool",
  filename: string | undefined,
): AttachmentView {
  return {
    canInline: inlinesSandboxRefAsBytes(ref),
    ...(filename !== undefined && { filename }),
    mediaType: ref.mediaType,
    path: ref.path,
    size: ref.size,
    source,
    storage: "sandbox",
  };
}

function inlineAttachmentView(
  bytes: Uint8Array,
  mediaType: string,
  source: "user" | "tool",
  filename: string | undefined,
): AttachmentView {
  const meta = readMediaMetadata(bytes, mediaType);
  return {
    canInline: inlinesSandboxRefAsBytes({ ...meta, path: "" }),
    ...(filename !== undefined && { filename }),
    mediaType,
    size: bytes.byteLength,
    source,
    storage: "inline",
  };
}

async function invokeAttachmentRenderer(
  render: RenderAttachment,
  view: AttachmentView,
  read: AttachmentByteReader,
): Promise<AttachmentRenderDecision> {
  try {
    return await render(view, read);
  } catch (error) {
    log.warn("attachment renderer failed, degrading to text reference", {
      error,
      mediaType: view.mediaType,
      storage: view.storage,
    });
    const name = view.storage === "sandbox" ? view.path : (view.filename ?? "file");
    return { kind: "note", text: `Attached file ${name} (${view.mediaType})` };
  }
}

function canInlineSandboxDecision(
  view: AttachmentView,
  decision: Extract<AttachmentRenderDecision, { readonly kind: "inline" }>,
): boolean {
  return view.canInline || (decision.force === true && view.size <= MAX_FORCED_INLINE_BYTES);
}

async function hydrateMessageContent(
  content: unknown,
  read: SandboxRefReader,
  render: RenderAttachment,
): Promise<unknown> {
  if (!Array.isArray(content)) {
    return content;
  }
  const hydrated = await Promise.all(
    content.map(async (part): Promise<unknown[]> => {
      if (isSandboxRefFilePart(part)) {
        const ref = decodeSandboxRef(part.data as URL);
        const view = sandboxAttachmentView(ref, "user", part.filename);
        let loaded: Promise<Uint8Array | null> | undefined;
        const readBytes: AttachmentByteReader = () => (loaded ??= read(ref));
        const decision = await invokeAttachmentRenderer(render, view, readBytes);
        if (decision.kind === "note") {
          return [{ text: decision.text, type: "text" }];
        }
        if (!canInlineSandboxDecision(view, decision)) {
          return [{ text: decision.fallback, type: "text" }];
        }
        const bytes = await readBytes();
        if (bytes === null || (!view.canInline && bytes.byteLength > MAX_FORCED_INLINE_BYTES)) {
          return [{ text: decision.fallback, type: "text" }];
        }
        const filePart = { ...part, data: bytes, mediaType: ref.mediaType };
        return decision.label !== undefined
          ? [{ text: decision.label, type: "text" }, filePart]
          : [filePart];
      }
      if (isSandboxRefImagePart(part)) {
        const ref = decodeSandboxRef(part.image);
        const view = sandboxAttachmentView(ref, "user", undefined);
        let loaded: Promise<Uint8Array | null> | undefined;
        const readBytes: AttachmentByteReader = () => (loaded ??= read(ref));
        const decision = await invokeAttachmentRenderer(render, view, readBytes);
        if (decision.kind === "note") {
          return [{ text: decision.text, type: "text" }];
        }
        if (!canInlineSandboxDecision(view, decision)) {
          return [{ text: decision.fallback, type: "text" }];
        }
        const bytes = await readBytes();
        if (bytes === null || (!view.canInline && bytes.byteLength > MAX_FORCED_INLINE_BYTES)) {
          return [{ text: decision.fallback, type: "text" }];
        }
        const imagePart = { ...part, image: bytes, mediaType: ref.mediaType };
        return decision.label !== undefined
          ? [{ text: decision.label, type: "text" }, imagePart]
          : [imagePart];
      }
      if (isInlineUserFilePart(part)) {
        const data = readFileData(part.data);
        if (data.kind === "bytes") {
          const view = inlineAttachmentView(
            data.bytes,
            part.mediaType ?? DEFAULT_MEDIA_TYPE,
            "user",
            part.filename,
          );
          const decision = await invokeAttachmentRenderer(render, view, async () => data.bytes);
          if (decision.kind === "note") {
            return [{ text: decision.text, type: "text" }];
          }
          return decision.label !== undefined
            ? [{ text: decision.label, type: "text" }, part]
            : [part];
        }
      }
      if ((part as { type?: unknown }).type === "tool-result") {
        const toolResult = part as ToolResultPart;
        return [
          { ...toolResult, output: await hydrateToolOutput(toolResult.output, read, render) },
        ];
      }
      return [part];
    }),
  );
  return hydrated.flat();
}

async function hydrateToolOutput(
  output: ToolResultOutput,
  read: SandboxRefReader,
  render: RenderAttachment,
): Promise<ToolResultOutput> {
  if (output.type !== "content") {
    return output;
  }
  if (!output.value.some((item) => isToolOutputRefFile(item) || isInlineToolOutputFile(item))) {
    return output;
  }
  const value = await Promise.all(
    output.value.map(async (part): Promise<ToolOutputContentPart[]> => {
      const refUrl = toolOutputRefUrl(part);
      if (refUrl !== undefined) {
        const ref = decodeSandboxRef(refUrl);
        const rec = part as {
          readonly filename?: string;
          readonly providerOptions?: unknown;
          readonly type?: unknown;
        };
        const view = sandboxAttachmentView(ref, "tool", rec.filename);
        let loaded: Promise<Uint8Array | null> | undefined;
        const readBytes: AttachmentByteReader = () => (loaded ??= read(ref));
        const decision = await invokeAttachmentRenderer(render, view, readBytes);
        if (decision.kind === "note") {
          return [{ text: decision.text, type: "text" }];
        }
        if (!canInlineSandboxDecision(view, decision)) {
          return [{ text: decision.fallback, type: "text" }];
        }
        const bytes = await readBytes();
        if (bytes === null || (!view.canInline && bytes.byteLength > MAX_FORCED_INLINE_BYTES)) {
          return [{ text: decision.fallback, type: "text" }];
        }
        const encoded = Buffer.from(bytes).toString("base64");
        const hydratedPart: ToolOutputContentPart =
          rec.type === "image-url" || rec.type === "image"
            ? ({
                data: encoded,
                mediaType: ref.mediaType,
                ...(rec.providerOptions !== undefined && { providerOptions: rec.providerOptions }),
                type: "image-data",
              } as ToolOutputContentPart)
            : rec.type === "file-url"
              ? ({
                  data: encoded,
                  ...(rec.filename !== undefined && { filename: rec.filename }),
                  mediaType: ref.mediaType,
                  ...(rec.providerOptions !== undefined && {
                    providerOptions: rec.providerOptions,
                  }),
                  type: "file-data",
                } as ToolOutputContentPart)
              : ({
                  ...part,
                  data: { data: encoded, type: "data" },
                  mediaType: ref.mediaType,
                  type: "file",
                } as ToolOutputContentPart);
        return decision.label !== undefined
          ? [{ text: decision.label, type: "text" }, hydratedPart]
          : [hydratedPart];
      }
      if (isInlineToolOutputFile(part)) {
        const rec = part as {
          readonly data: { readonly data: string; readonly type: "data" } | string;
          readonly filename?: string;
          readonly mediaType: string;
        };
        const rawData = typeof rec.data === "string" ? rec.data : rec.data.data;
        const data = readFileData(rawData);
        if (data.kind === "bytes") {
          const view = inlineAttachmentView(data.bytes, rec.mediaType, "tool", rec.filename);
          const decision = await invokeAttachmentRenderer(render, view, async () => data.bytes);
          if (decision.kind === "note") {
            return [{ text: decision.text, type: "text" }];
          }
          return decision.label !== undefined
            ? [{ text: decision.label, type: "text" }, part]
            : [part];
        }
      }
      return [part];
    }),
  );
  return { ...output, value: value.flat() };
}

async function readSandboxRefBytes(
  ref: SandboxRef,
  sandbox: SandboxSession | null,
): Promise<Uint8Array | null> {
  if (sandbox === null) return null;
  const read = await readSandboxFileBounded(sandbox, ref.path, ref.size);
  if (read === null) {
    log.warn("sandbox-ref attachment bytes missing on hydration — degrading to text reference", {
      mediaType: ref.mediaType,
      path: ref.path,
      size: ref.size,
    });
    return null;
  }
  const { bytes } = read;
  if (
    read.overflowed ||
    bytes.byteLength !== ref.size ||
    sha256Prefix(bytes) !== basename(dirname(ref.path))
  ) {
    log.warn("sandbox-ref attachment bytes changed since staging — degrading to text reference", {
      mediaType: ref.mediaType,
      path: ref.path,
      size: ref.size,
    });
    return null;
  }
  return bytes;
}

async function stageFilePart(
  part: FilePart,
  sandbox: SandboxSession,
  adapterCtx: ChannelAdapterContext,
  downloads: PublicDownloads,
  policy: UploadPolicy | undefined,
  refCache: RefCacheScope,
): Promise<FilePart | TextPart> {
  if (isSandboxRefUrl(part.data)) {
    return part;
  }
  if (policy === "disabled") {
    return attachmentNote(part, "was not accepted: file uploads are disabled on this channel.");
  }

  const data = readFileData(part.data);
  if (data.kind === "bytes") {
    return stageResolvedBytes(part, { bytes: data.bytes }, sandbox, policy, refCache);
  }
  if (data.kind === "reference") {
    return part;
  }
  if (data.kind === "unreadable") {
    log.warn("attachment data is not bytes, base64, or a URL — degrading to text part", {
      filename: part.filename,
      mediaType: part.mediaType,
    });
    return attachmentNote(part, "could not be read.");
  }

  let resolved: FetchFileResult;
  try {
    resolved = await resolveLink(data.url, adapterCtx, downloads);
  } catch (error) {
    if (!(error instanceof EveAttachmentError)) throw error;
    log.warn("attachment resolver failed — degrading to text part", {
      adapterKind: error.adapterKind,
      error: error.cause,
      filename: part.filename,
      kind: error.kind,
    });
    return attachmentNote(part, `could not be retrieved: ${error.message}`);
  }
  return stageResolvedBytes(part, resolved, sandbox, policy, refCache);
}

function attachmentNote(part: FilePart, outcome: string): TextPart {
  return { text: `Attachment ${part.filename?.trim() || "file"} ${outcome}`, type: "text" };
}

async function stageResolvedBytes(
  part: FilePart,
  resolved: FetchFileResult,
  sandbox: SandboxSession,
  policy: UploadPolicy | undefined,
  refCache: RefCacheScope,
): Promise<FilePart | TextPart> {
  const mediaType = verifyMediaType(
    resolved.bytes,
    resolved.mediaType ?? part.mediaType ?? DEFAULT_MEDIA_TYPE,
  );
  const rejected = uploadPolicyRejectionNote(part, policy, mediaType, resolved.bytes.byteLength);
  if (rejected) return rejected;
  const ref = await writeSandboxRef(
    resolved.bytes,
    mediaType,
    resolved.filename ?? part.filename,
    sandbox,
    refCache,
  );
  return { ...part, data: encodeSandboxRef(ref), filename: ref.path, mediaType: ref.mediaType };
}

async function writeSandboxRef(
  bytes: Buffer,
  declaredMediaType: string,
  filename: string | undefined,
  sandbox: SandboxSession,
  refCache: RefCacheScope,
): Promise<SandboxRef> {
  const mediaType = verifyMediaType(bytes, declaredMediaType);
  const sha = sha256Prefix(bytes);
  const authored = `${ATTACHMENTS_ROOT}/${sha}/${safeFilename(filename, sha, mediaType)}`;
  await sandbox.writeBinaryFile({ content: bytes, path: authored });
  const ref = { ...readMediaMetadata(bytes, mediaType), path: sandbox.resolvePath(authored) };
  if (refCache.scope !== undefined && inlinesSandboxRefAsBytes(ref)) {
    cacheRefBytes(refCache.scope, refCache.access?.currentGeneration?.(), ref, bytes);
  }
  return ref;
}

async function resolveLink(
  url: URL,
  adapterCtx: ChannelAdapterContext,
  downloads: PublicDownloads,
): Promise<FetchFileResult> {
  const adapter = adapterCtx.ctx.get(ChannelKey);
  const adapterKind = adapter === undefined ? "none" : getAdapterKind(adapter);

  if (adapter?.fetchFile !== undefined) {
    let result: Awaited<ReturnType<NonNullable<typeof adapter.fetchFile>>>;
    try {
      result = await adapter.fetchFile(url.href, adapterCtx);
    } catch (cause) {
      if (cause instanceof EveAttachmentError) {
        throw new EveAttachmentError({
          adapterKind,
          cause: cause.cause,
          kind: cause.kind,
          message: cause.message,
        });
      }
      throw new EveAttachmentError({
        adapterKind,
        cause,
        kind: "resolver-threw",
        message: `Attachment retrieval failed in the "${adapterKind}" channel.`,
      });
    }
    if (result !== null) {
      return Buffer.isBuffer(result) ? { bytes: result } : result;
    }
  }
  return downloads(url, adapterKind);
}

function reconstitueFilePartUrls(
  content: Exclude<UserContent, string>,
): Exclude<UserContent, string> {
  let changed = false;
  const result = content.map((part) => {
    if (part.type === "file" && isSerializedUrlFilePart(part.data)) {
      changed = true;
      return { ...part, data: deserializeUrlFilePart(part.data) };
    }
    return part;
  });
  return changed ? result : content;
}

function sha256Prefix(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, SHA_PREFIX_LENGTH);
}

function safeFilename(provided: string | undefined, sha: string, mediaType: string): string {
  const base = provided === undefined ? "" : basename(provided).replace(UNSAFE_FILENAME_CHARS, "_");
  const name = base.length > 0 ? base : `file-${sha}`;
  const extension = MEDIA_TYPE_EXTENSIONS[mediaType];
  return extension === undefined || extname(name) !== "" ? name : `${name}${extension}`;
}
