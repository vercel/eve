import { createHash } from "node:crypto";
import { basename, dirname, extname } from "node:path";
import type { FilePart, ModelMessage, TextPart, ToolResultPart, UserContent } from "ai";

import { buildAdapterContext } from "#channel/adapter-context.js";
import type { ChannelAdapterContext, FetchFileResult } from "#channel/adapter.js";
import { getAdapterKind } from "#channel/adapter.js";
import { buildChannelContext } from "#channel/session.js";
import type { ContextAccessor } from "#context/key.js";
import { SandboxKey, SessionIdKey, UploadPolicyKey } from "#context/keys.js";
import { createFrameworkUserMessage, type HarnessModelMessage } from "#harness/messages.js";
import { ChannelKey } from "#runtime/sessions/runtime-context-keys.js";
import { isUnresolvedFileData, readFileData } from "#attachments/data.js";
import { EveAttachmentError } from "#attachments/errors.js";
import { createLogger } from "#context/logging.js";
import { maxBytesOf } from "#attachments/limited-read.js";
import { verifyMediaType } from "#shared/attachments/media-metadata.js";
import { readMediaMetadata } from "#attachments/read-media-metadata.js";
import {
  DEFAULT_UPLOAD_POLICY,
  isMediaTypeAllowed,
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
  type SandboxRef,
} from "#shared/attachments/sandbox-refs.js";
import type { SandboxSession } from "#definitions/authoring/sandbox.js";
import { readSandboxFileBounded } from "#sandbox/runtime/bounded-read.js";
import type { SandboxAccess } from "#sandbox/state.js";

const ATTACHMENTS_ROOT = ".eve/attachments";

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
        if (policy === "disabled") {
          return attachmentNote(
            part,
            "was not accepted: file uploads are disabled on this channel.",
          );
        }
        const data = readFileData(part.data);
        if (policy !== undefined && data.kind === "bytes") {
          const limit = maxBytesOf(policy);
          if (data.bytes.byteLength > limit) {
            return attachmentNote(
              part,
              `was not accepted: it is ${data.bytes.byteLength} bytes, over this channel's ${limit}-byte upload limit.`,
            );
          }
          const mediaType = verifyMediaType(data.bytes, part.mediaType ?? DEFAULT_MEDIA_TYPE);
          if (!isMediaTypeAllowed(mediaType, policy)) {
            return attachmentNote(
              part,
              `was not accepted: this channel doesn't accept ${mediaType} files.`,
            );
          }
        } else if (policy !== undefined && data.kind === "reference") {
          const declared = part.mediaType ?? DEFAULT_MEDIA_TYPE;
          if (!isMediaTypeAllowed(declared, policy)) {
            return attachmentNote(
              part,
              `was not accepted: this channel doesn't accept ${declared} files.`,
            );
          }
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
): Promise<T[]> {
  if (!messages.some(hasInlineToolResultFile)) {
    return [...messages];
  }
  const refCache = refCacheScope(ctx);
  const sandbox = await activeSandbox(refCache.access);
  return Promise.all(
    messages.map(async (message) => {
      if (message.role !== "tool" || !hasInlineToolResultFile(message)) {
        return message;
      }
      const content = await Promise.all(
        message.content.map(async (part) =>
          part.type === "tool-result"
            ? { ...part, output: await stageToolOutputFiles(part.output, sandbox, refCache) }
            : part,
        ),
      );
      return { ...message, content };
    }),
  );
}

export async function hydrateSandboxAttachments(
  input: readonly ModelMessage[],
  ctx: ContextAccessor,
): Promise<ModelMessage[]> {
  const messages = replaceUnresolvedFileParts(input);
  if (!messagesContainSandboxRef(messages)) {
    return messages;
  }

  const read = sandboxRefReader(ctx.get(SandboxKey), ctx.get(SessionIdKey));
  return Promise.all(
    messages.map(async (message) => {
      if (!messageContainsSandboxRef(message)) {
        return message;
      }
      const content = await hydrateMessageContent(message.content, read);
      return { ...message, content } as ModelMessage;
    }),
  );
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

function messagesContainSandboxRef(messages: readonly ModelMessage[]): boolean {
  for (const message of messages) {
    if (messageContainsSandboxRef(message)) {
      return true;
    }
  }
  return false;
}

function messageContainsSandboxRef(message: ModelMessage): boolean {
  const content = message.content;
  if (!Array.isArray(content)) {
    return false;
  }
  for (const part of content) {
    if (isSandboxRefFilePart(part)) {
      return true;
    }
    if (part.type === "tool-result" && contentOutputParts(part.output).some(isToolOutputRefFile)) {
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
  return part.type === "file" && part.data.type === "data";
}

function isToolOutputRefFile(part: ToolOutputContentPart): part is ToolOutputFilePart {
  return part.type === "file" && part.data.type === "url" && isSandboxRefUrl(part.data.url);
}

async function stageToolOutputFiles(
  output: ToolResultOutput,
  sandbox: SandboxSession | null,
  refCache: RefCacheScope,
): Promise<ToolResultOutput> {
  if (output.type !== "content" || !output.value.some(isInlineToolOutputFile)) {
    return output;
  }
  const value = await Promise.all(
    output.value.map(async (part): Promise<ToolOutputContentPart> => {
      if (!isInlineToolOutputFile(part) || part.data.type !== "data") return part;
      const data = readFileData(part.data.data);
      if (data.kind === "link") return part;
      if (sandbox === null || data.kind !== "bytes") return unstoredFileNote(part);
      try {
        const ref = await writeSandboxRef(
          data.bytes,
          part.mediaType,
          part.filename,
          sandbox,
          refCache,
        );
        return {
          ...part,
          data: { type: "url" as const, url: encodeSandboxRef(ref) },
          mediaType: ref.mediaType,
        };
      } catch (error) {
        log.warn("sandbox write failed for a tool-result file, degrading it to text", { error });
        return unstoredFileNote(part);
      }
    }),
  );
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

async function hydrateMessageContent(content: unknown, read: SandboxRefReader): Promise<unknown> {
  if (!Array.isArray(content)) {
    return content;
  }
  const hydrated = await Promise.all(
    content.map(async (part): Promise<unknown[]> => {
      if (isSandboxRefFilePart(part)) {
        const ref = decodeSandboxRef(part.data as URL);
        const label = renderSandboxRefAsTextPart(ref);
        if (!inlinesSandboxRefAsBytes(ref)) {
          return [label];
        }
        const bytes = await read(ref);
        return bytes === null
          ? [renderMissingSandboxRef(ref)]
          : [label, { ...part, data: bytes, mediaType: ref.mediaType }];
      }
      if ((part as { type?: unknown }).type === "tool-result") {
        const toolResult = part as ToolResultPart;
        return [{ ...toolResult, output: await hydrateToolOutput(toolResult.output, read) }];
      }
      return [part];
    }),
  );
  return hydrated.flat();
}

async function hydrateToolOutput(
  output: ToolResultOutput,
  read: SandboxRefReader,
): Promise<ToolResultOutput> {
  if (output.type !== "content" || !output.value.some(isToolOutputRefFile)) {
    return output;
  }
  const value = await Promise.all(
    output.value.map(async (part): Promise<ToolOutputContentPart[]> => {
      if (!isToolOutputRefFile(part) || part.data.type !== "url") return [part];
      const ref = decodeSandboxRef(part.data.url);
      const label = renderSandboxRefAsTextPart(ref);
      if (!inlinesSandboxRefAsBytes(ref)) return [label];
      const bytes = await read(ref);
      if (bytes === null) return [renderMissingSandboxRef(ref)];
      return [
        label,
        { ...part, data: { data: Buffer.from(bytes).toString("base64"), type: "data" } },
      ];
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

function renderMissingSandboxRef(ref: SandboxRef): TextPart {
  return {
    text: `FileNotFound: Current snapshot may be newer and does not contain ${ref.path}.`,
    type: "text",
  };
}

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

function renderSandboxRefAsTextPart(ref: SandboxRef): TextPart {
  return { text: `Attached file ${ref.path} (${ref.mediaType})`, type: "text" };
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
  if (policy !== undefined) {
    const limit = maxBytesOf(policy);
    if (resolved.bytes.byteLength > limit) {
      return attachmentNote(
        part,
        `was not accepted: it is ${resolved.bytes.byteLength} bytes, over this channel's ${limit}-byte upload limit.`,
      );
    }
    if (!isMediaTypeAllowed(mediaType, policy)) {
      return attachmentNote(
        part,
        `was not accepted: this channel doesn't accept ${mediaType} files.`,
      );
    }
  }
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
