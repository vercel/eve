import {
  defineSlackRenderer,
  type SlackEventContext,
  type SlackRenderer,
} from "eve/channels/slack";
import { call } from "eve/events";

import extension from "../extension.ts";
import { assertSafePublicUrl, extensionForMediaType, sanitizeMediaName } from "./media.ts";
import { asRecord, readStr } from "./shared.ts";
import { resolveConfiguredStorage } from "./storage/default.ts";
import type { VideoStorage } from "./storage/types.ts";

const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_TRACKED_CALLS = 200;
const STATE_KEY = "__eveVideoSlack";
const MEDIA_EXT_RE = /\.(mp4|mov|webm|png|jpe?g|webp|gif)$/i;

interface PendingMedia {
  readonly storageKey: string;
  readonly kind: "video" | "image";
  readonly mediaType?: string;
  readonly bytes?: number;
  readonly name?: string;
  readonly title?: string;
  readonly fileId?: string;
  readonly filename?: string;
}

interface PendingCall {
  readonly callId: string;
  readonly items: readonly PendingMedia[];
  readonly caption?: string;
}

interface SlackVideoState {
  uploaded: string[];
  pending: PendingCall[];
}

/** Options for {@link slackVideoRenderer}. */
export interface SlackVideoRendererOptions {
  /** Storage adapter used to read generated videos and keyframes. Defaults to the extension's configured storage or automatic storage selection. */
  readonly storage?: VideoStorage;
  /** Extension mount name used to derive `<mount>__generate`, `<mount>__publish`, and `<mount>__keyframe`. Defaults to `"video"`. */
  readonly mount?: string;
  /** Exact tool name to observe. Overrides `mount` and `includeKeyframes` when set. */
  readonly toolName?: string;
  /** Whether to also upload `<mount>__keyframe` images inline to the Slack thread. Defaults to `true`. */
  readonly includeKeyframes?: boolean;
  /** When to upload completed media: `"after-reply"` (default) or `"immediate"`. */
  readonly timing?: "after-reply" | "immediate";
  /** Maximum media size in bytes to upload to Slack. Defaults to 100 MiB. */
  readonly maxBytes?: number;
  /** Optional callback invoked when reading or uploading a generated video or keyframe fails. */
  readonly onError?: (
    error: unknown,
    context: { readonly callId: string; readonly storageKey: string },
  ) => void;
}

/** Creates a Slack renderer that uploads completed `@eve/video` clips, published cuts, and keyframes inline to the Slack thread. */
export function slackVideoRenderer(options: SlackVideoRendererOptions = {}): SlackRenderer {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new RangeError("maxBytes must be a positive number.");
  }
  const explicitTool = options.toolName?.trim();
  const mount = options.mount?.trim() || "video";
  const includeKeyframes = options.includeKeyframes !== false;
  const observedTools = explicitTool
    ? new Set([explicitTool])
    : new Set([
        `${mount}__generate`,
        `${mount}__publish`,
        ...(includeKeyframes ? [`${mount}__keyframe`] : []),
      ]);
  const stateKey = `${STATE_KEY}:${explicitTool || (includeKeyframes ? `${mount}__generate` : `${mount}__generate:videos`)}`;
  const timing = options.timing ?? "after-reply";
  const inFlight = new Set<string>();
  const resolveStorage = () =>
    options.storage ?? resolveConfiguredStorage(extension.config.storage);

  const readBounded = async (storage: VideoStorage, item: PendingMedia) => {
    if (typeof item.bytes === "number" && item.bytes > maxBytes) {
      throw new Error(
        `Video "${item.storageKey}" (${item.bytes} bytes) exceeds maxBytes (${maxBytes}).`,
      );
    }
    const stored = await storage.get!({
      key: item.storageKey,
      signal: AbortSignal.timeout(30_000),
    });
    if (!stored?.data.byteLength) {
      throw new Error(`Video "${item.storageKey}" was not found in storage or was empty.`);
    }
    if (stored.data.byteLength > maxBytes) {
      throw new Error(
        `Video "${item.storageKey}" (${stored.data.byteLength} bytes) exceeds maxBytes (${maxBytes}).`,
      );
    }
    return { data: stored.data, filename: mediaFilename(item, stored.mediaType) };
  };

  const prestage = async (
    channel: SlackEventContext,
    items: readonly PendingMedia[],
  ): Promise<PendingMedia[]> => {
    const storage = resolveStorage();
    if (
      !storage?.get ||
      channel.slack.codeChannel ||
      typeof channel.slack.request !== "function" ||
      !channel.slack.channelId
    ) {
      return [...items];
    }
    const staged: PendingMedia[] = [];
    for (const item of items) {
      try {
        const { data, filename } = await readBounded(storage, item);
        const fileId = await preuploadToSlack(channel, data, filename);
        staged.push(fileId ? { ...item, fileId, filename } : item);
      } catch {
        staged.push(item);
      }
    }
    return staged;
  };

  const flush = async (channel: SlackEventContext): Promise<void> => {
    const state = videoState(channel, stateKey);
    if (!state.pending.length) return;
    const batch = state.pending.splice(0, state.pending.length);
    const storage = resolveStorage();
    for (const entry of batch) {
      if (state.uploaded.includes(entry.callId)) continue;
      state.uploaded.push(entry.callId);
      if (state.uploaded.length > MAX_TRACKED_CALLS) {
        state.uploaded.splice(0, state.uploaded.length - MAX_TRACKED_CALLS);
      }
      let captionSent = false;
      const ready = entry.items.filter(
        (v): v is PendingMedia & { readonly fileId: string; readonly filename: string } =>
          typeof v.fileId === "string" && typeof v.filename === "string",
      );
      let remaining: readonly PendingMedia[] = entry.items;
      if (
        ready.length > 0 &&
        typeof channel.slack.request === "function" &&
        channel.slack.channelId &&
        (await completeSlackUpload(channel, ready, entry.caption))
      ) {
        captionSent = true;
        remaining = entry.items.filter((v) => !v.fileId);
      }
      if (!remaining.length) continue;
      for (const item of remaining) {
        try {
          if (!storage?.get) throw new Error("Configured video storage does not implement get().");
          const { data, filename } = await readBounded(storage, item);
          const file = {
            data: Buffer.from(data.buffer, data.byteOffset, data.byteLength),
            filename,
          };
          const initialComment = !captionSent ? entry.caption : undefined;
          if (initialComment) {
            await channel.slack.uploadFiles([file], { initialComment });
            captionSent = true;
          } else {
            await channel.slack.uploadFiles([file]);
          }
        } catch (error) {
          options.onError?.(error, { callId: entry.callId, storageKey: item.storageKey });
        }
      }
    }
  };

  return defineSlackRenderer({
    events: {
      async "call.settled"(fact, ctx, next) {
        await next();
        const observed = call(ctx.view, fact.data.callId);
        if (
          observed?.kind !== "tool" ||
          !observedTools.has(observed.name) ||
          observed.outcome !== "completed" ||
          asRecord(observed.output)?.publish === false
        ) {
          return;
        }
        const extracted = extractMedia(observed.output);
        if (!extracted.items.length) return;
        const state = videoState(ctx.channel, stateKey);
        if (
          inFlight.has(fact.data.callId) ||
          state.uploaded.includes(fact.data.callId) ||
          state.pending.some((p) => p.callId === fact.data.callId)
        ) {
          return;
        }
        inFlight.add(fact.data.callId);
        try {
          const items =
            timing === "immediate" ? extracted.items : await prestage(ctx.channel, extracted.items);
          if (items.length) {
            state.pending.push({
              callId: fact.data.callId,
              items,
              ...(extracted.caption && { caption: extracted.caption }),
            });
          }
          if (timing === "immediate") await flush(ctx.channel);
        } finally {
          inFlight.delete(fact.data.callId);
        }
      },
      async "content.completed"(fact, ctx, next) {
        await next();
        if (fact.data.kind === "text" && fact.data.phase === "reply") await flush(ctx.channel);
      },
      async "turn.settled"(_fact, ctx, next) {
        await next();
        await flush(ctx.channel);
      },
      async "session.ended"(_fact, ctx, next) {
        await next();
        await flush(ctx.channel);
      },
    },
  });
}

async function preuploadToSlack(
  channel: SlackEventContext,
  data: Uint8Array,
  filename: string,
): Promise<string | undefined> {
  const init = await channel.slack.request("files.getUploadURLExternal", {
    filename,
    length: data.byteLength,
  });
  if (init.ok !== true) return undefined;
  const [uploadUrl, fileId] = [
    readStr(Reflect.get(init, "upload_url")),
    readStr(Reflect.get(init, "file_id")),
  ];
  if (!uploadUrl || !fileId) return undefined;
  const safe = await assertSafePublicUrl(uploadUrl, { resolveDns: false });
  if (safe.hostname !== "slack.com" && !safe.hostname.endsWith(".slack.com")) return undefined;
  const body =
    data.buffer instanceof ArrayBuffer
      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      : Uint8Array.from(data);
  const res = await fetch(safe.href, {
    method: "POST",
    body,
    headers: { "content-type": "application/octet-stream" },
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });
  await res.body?.cancel().catch(() => undefined);
  return res.ok ? fileId : undefined;
}

async function completeSlackUpload(
  channel: SlackEventContext,
  ready: readonly { readonly fileId: string; readonly filename: string }[],
  caption: string | undefined,
): Promise<boolean> {
  try {
    const res = await channel.slack.request("files.completeUploadExternal", {
      channel_id: channel.slack.channelId,
      files: ready.map((item) => ({ id: item.fileId, title: item.filename })),
      ...(channel.slack.threadTs && { thread_ts: channel.slack.threadTs }),
      ...(caption && { initial_comment: caption }),
    });
    return res.ok === true;
  } catch {
    return false;
  }
}

const isSlackVideoState = (v: unknown): v is SlackVideoState => {
  const r = asRecord(v);
  return Boolean(r && Array.isArray(r.uploaded) && Array.isArray(r.pending));
};

function videoState(channel: SlackEventContext, key: string): SlackVideoState {
  const existing = Reflect.get(channel.state, key);
  if (isSlackVideoState(existing)) return existing;
  const fresh: SlackVideoState = { uploaded: [], pending: [] };
  Reflect.set(channel.state, key, fresh);
  return fresh;
}

function extractMedia(output: unknown): {
  readonly items: PendingMedia[];
  readonly caption?: string;
} {
  const root = asRecord(output);
  if (!root) return { items: [] };
  const [title, caption] = [readStr(root.title), readStr(root.caption)];
  const collected: PendingMedia[] = [];
  for (const [raw, kind] of [
    [root.videos, "video"],
    [root.keyframes, "image"],
  ] as const) {
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      const r = asRecord(item);
      const storageKey = readStr(r?.storageKey);
      if (!r || !storageKey) continue;
      const name = readStr(r.name);
      collected.push({
        storageKey,
        kind,
        ...(typeof r.mediaType === "string" && { mediaType: r.mediaType }),
        ...(typeof r.bytes === "number" && { bytes: r.bytes }),
        ...(name && { name }),
      });
    }
  }
  return {
    items: collected.length === 1 && title ? [{ ...collected[0], title }] : collected,
    ...(caption && { caption }),
  };
}

function mediaFilename(item: PendingMedia, storedMediaType: string | undefined): string {
  const extFromType = [storedMediaType, item.mediaType]
    .map((mt) => (mt ? extensionForMediaType(mt) : ".bin"))
    .find((e) => e !== ".bin");
  const keyExt = MEDIA_EXT_RE.exec(item.storageKey)?.[0]?.toLowerCase();
  const ext =
    extFromType ??
    (keyExt ? (keyExt === ".jpeg" ? ".jpg" : keyExt) : item.kind === "image" ? ".png" : ".mp4");
  const slug =
    (item.name ? sanitizeMediaName(item.name) : undefined) ??
    (item.title ? sanitizeMediaName(item.title) : undefined);
  if (slug) return `${slug}${ext}`;
  const last = item.storageKey.split("/").pop()?.trim() ?? "";
  if (!last) return `${item.kind === "image" ? "keyframe" : "video"}${ext}`;
  return MEDIA_EXT_RE.test(last) ? last : `${last}${ext}`;
}
