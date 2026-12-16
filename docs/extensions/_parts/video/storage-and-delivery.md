## Configure storage

Video storage handles byte-serving models (such as Google Veo, which return inline bytes rather than URLs), persists videos and keyframes past expiring provider URLs, stores the session manifest, and stages local inputs over 180 KiB (and local Grok edit/extend videos) so async AI Gateway requests stay under their 300 KiB inline body limit.

### Automatic storage selection

When `storage` is omitted, `@eve/video` chooses a storage backend in this order:

| Condition                                                                          | Selected backend                                               |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `EVE_VIDEO_BLOB_STORE_ID` or `EVE_VIDEO_BLOB_READ_WRITE_TOKEN` is set              | `vercelBlob()`                                                 |
| Running on Vercel (`VERCEL` is set) and `BLOB_STORE_ID` or `BLOB_READ_WRITE_TOKEN` | `vercelBlob()`                                                 |
| Running under `eve dev` (`EVE_DEV=1`)                                              | `localDisk()`                                                  |
| None of the above                                                                  | None; configure `storage` or pass a sandbox `path` on the call |

Set `storage: false` to disable automatic storage selection (for example, to write only to a sandbox `path`).

### Vercel Blob

Import `vercelBlob` from `@eve/video/vercel` to configure Vercel Blob explicitly:

```ts title="agent/extensions/video.ts"
import video from "@eve/video";
import { vercelBlob } from "@eve/video/vercel";

export default video({
  storage: vercelBlob({
    access: "public", // or "private" (uses short-lived signed URLs for staging and edits)
    prefix: "eve/video", // default
    ttlDays: 30,
  }),
});
```

An explicit `token` option takes precedence over OIDC. With environment variables, `EVE_VIDEO_BLOB_STORE_ID` uses OIDC when `VERCEL_OIDC_TOKEN` is set or `EVE_VIDEO_BLOB_READ_WRITE_TOKEN` is absent; otherwise `EVE_VIDEO_BLOB_READ_WRITE_TOKEN` is used, and when neither `EVE_VIDEO_BLOB_*` variable is set, `@vercel/blob` falls back to `BLOB_STORE_ID` + OIDC or `BLOB_READ_WRITE_TOKEN`. Blobs are stored under `${prefix}/${key}` while `put` returns the unprefixed logical `key`. With `access: "private"`, `put` omits the unauthenticated `url`, and `vercelBlob()` implements `getSignedUrl` via Vercel Blob signed tokens (`issueSignedToken` + `presignUrl`) so staging and same-session edits work without making the store public. `vercelBlob()` also implements `list()` for session asset fallback, and uploads over 5 MiB use multipart automatically unless `multipart` is set.

### Local disk and in-memory storage

Import `localDisk` or `inMemory` from `@eve/video/storage` for local development, self-hosted file serving, or tests:

```ts title="agent/extensions/video.ts"
import video from "@eve/video";
import { localDisk } from "@eve/video/storage";

export default video({
  storage: localDisk({
    directory: "./data/videos", // defaults to <tmpdir>/eve-videos
    publicBaseUrl: "https://media.example.com/videos",
  }),
});
```

`localDisk()` writes files atomically and implements `get`, `delete`, and `list`. `inMemory({ baseUrl?, visibility? })` keeps bytes in memory and exposes `get`, `delete`, `list`, `keys()`, and `clear()`.

### Custom storage adapter

Implement `VideoStorage` from `@eve/video/storage` to persist videos to Amazon S3, Cloudflare R2, Google Cloud Storage, or another backend. Only `put` is required; implementing `get` lets callers iterate by `storageKey`, inspect clips, read the session manifest, and upload inline with `slackVideoRenderer`; implementing `getSignedUrl` enables staging and edits on private stores; implementing `delete` cleans up staged inputs and partial batches; implementing `list` enables session listing fallback when no manifest is present:

```ts title="agent/lib/r2-video-storage.ts"
import type { VideoStorage } from "@eve/video/storage";
import { DeleteObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";

const client = new S3Client({ region: "auto", endpoint: process.env.R2_ENDPOINT });

export const r2VideoStorage: VideoStorage = {
  async put({ key, data, mediaType, signal }) {
    await client.send(
      new PutObjectCommand({
        Bucket: process.env.R2_BUCKET,
        Key: key,
        Body: data,
        ContentType: mediaType,
      }),
      { abortSignal: signal },
    );
    return {
      key,
      url: `https://media.example.com/${key}`,
      mediaType,
      bytes: data.byteLength,
      visibility: "public",
    };
  },
  async delete({ key, signal }) {
    await client.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET, Key: key }), {
      abortSignal: signal,
    });
  },
};
```

Pass `storage: r2VideoStorage` to `video(...)` in `agent/extensions/video.ts`.

## Save videos to a sandbox

When your agent has a [sandbox](/docs/sandbox), `@eve/video` reads input media from sandbox paths (including inbound Slack attachments at `/workspace/.eve/attachments/...`) and writes generated videos, keyframes, and extracted inspection frames directly to disk.

- **Inputs (`video`, `start`, `end`, `references`):** pass public `https://` URLs, session manifest IDs (`"take-01"`, `"kf-01"`, `"cut-01"`), sandbox file paths, or a `storageKey` from the same session when configured storage implements `get`. `video` accepts videos (MP4, WebM, MOV); `start` and `end` accept raster images (PNG, JPEG, WebP, GIF); `references` accepts images, videos, or audio (MP3, WAV, OGG, FLAC, M4A). Non-HTTPS URLs, embedded credentials, and private, loopback, link-local, or metadata hosts are blocked before any request runs.
- **Automatic staging:** for AI Gateway asynchronous models, local inputs that would exceed the inline request budget (and any local bytes passed to Grok edit/extend) upload incrementally to public HTTPS storage (`ttlDays: 1`) before the request and are deleted in `finally` when the task ends. Direct provider models (such as `@ai-sdk/google`) keep local inputs inline.
- **Output (`path`):** pass `path` (for example `output/clip.mp4`) to save videos into the sandbox. When `n > 1`, `@eve/video` writes `output/clip.mp4`, `output/clip-1.mp4`, and so on. When both storage and `path` are present, `@eve/video` writes to both and returns both `url` and `path`; set `storage: false` to write only to the sandbox.

## Require approval and set limits

Video models bill per second and can take several minutes. Gate calls behind [human approval](/docs/tools) and cap duration, batch count, and media sizes directly on the mount:

```ts title="agent/extensions/video.ts"
import video from "@eve/video";
import { always } from "eve/tools/approval";

export default video({
  approval: always(),
  limits: {
    maxDurationSeconds: 10,
    maxVideosPerCall: 2,
    maxInputBytes: 50 * 1024 * 1024,
    maxOutputBytes: 256 * 1024 * 1024,
  },
});
```

When you pass an approval policy such as `always()`, `@eve/video` formats an approval prompt with the action (`Generate`, `Edit`, or `Extend`), model, video settings, source `video`, count, sandbox path, and up to 300 characters of the prompt. Pass a full `ApprovalConfiguration` object to customize `prompt` or `response`.

Because `generate` is a `defineWorkflowTool`, configure `approval`, `defaults`, `limits`, `poll`, and `webhook` directly on `video(...)` rather than spreading `generate` into `defineTool()`. To remove any contributed tool, export `disableTool()` in `agent/extensions/video/tools/<name>.ts` (see [Override a contribution](/docs/extensions#override-a-contribution)).

## Play videos inline in Slack

Slack does not render a bare `.mp4` link as an inline player. For long iterative Slack sessions, configure a [sandbox](/docs/sandbox) on your agent (so inbound Slack clips land on disk and `inspect` / `ffmpeg` can run), raise Slack's inbound `uploadPolicy.maxBytes` above the default 25 MB so users can drop phone videos and reference clips directly into threads, and add `slackVideoRenderer()` from `@eve/video/slack` to `renderers`:

```ts title="agent/channels/slack.ts"
import { slackChannel } from "eve/channels/slack";
import { slackVideoRenderer } from "@eve/video/slack";

export default slackChannel({
  // Raise the inbound attachment cap (default 25 MB) for phone videos and reference clips.
  uploadPolicy: { maxBytes: 100 * 1024 * 1024 },
  renderers: [slackVideoRenderer()],
});
```

- **Automatic storage sharing:** `slackVideoRenderer()` reads `storage` directly from your `video(...)` mount configuration in `agent/extensions/video.ts` (including private `vercelBlob({ access: "private", prefix: "custom" })` or custom `VideoStorage` adapters) and falls back to automatic storage selection. Pass `{ storage }` only when overriding storage for a separate mount.
- **Observed tools:** by default, `slackVideoRenderer()` observes `<mount>__generate`, `<mount>__publish`, and `<mount>__keyframe`. Set `includeKeyframes: false` to keep keyframes out of the thread, or set `toolName` to observe one exact tool name.
- **Draft filtering and publishing:** calls returning `publish: false` (such as internal drafts or B-roll) are skipped so exploratory takes do not flood the Slack thread. When a take or `ffmpeg` cut is ready, `<mount>__publish` uploads it inline with its `caption` as Slack's `initial_comment`.
- **Readable filenames and delivery timing:** filenames derive from `name` (or `title` on single-item outputs) rather than random storage keys. By default (`timing: "after-reply"`), bytes pre-upload on `call.settled` while the reply is written and complete immediately after the reply posts via `files.completeUploadExternal` (flushing on `turn.settled` or `session.ended` if no reply posts). Pass `timing: "immediate"` to upload as soon as the tool finishes.
- **Error reporting:** missing `storage.get()`, missing or empty objects, files over `maxBytes` (default 100 MiB), and Slack upload errors invoke `onError(error, { callId, storageKey })` instead of silently dropping files.
