### Tool parameters (`<mount>__generate`)

| Parameter     | Type       | Required | Description                                                                                                                                    |
| ------------- | ---------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`      | `string`   | Yes      | Visual description of the video to generate, or the edit or continuation to apply to `video`.                                                  |
| `video`       | `string`   | No       | Existing video to edit or extend: a public `https://` URL, session take ID (`"take-01"`), `storageKey`, or sandbox file path.                  |
| `extend`      | `boolean`  | No       | Continue from `video`'s last frame instead of editing in place. Requires `video`.                                                              |
| `start`       | `string`   | No       | Opening frame image as a public `https://` URL, keyframe ID (`"kf-01"`), `storageKey`, or sandbox file path. Cannot be combined with `video`.  |
| `end`         | `string`   | No       | Closing frame image as a public `https://` URL, keyframe ID (`"kf-01"`), `storageKey`, or sandbox file path. Cannot be combined with `video`.  |
| `references`  | `string[]` | No       | Up to 16 reference images, videos, or audio clips as public `https://` URLs, manifest IDs, `storageKey`s, or sandbox file paths.               |
| `duration`    | `number`   | No       | Target duration in seconds.                                                                                                                    |
| `aspectRatio` | `string`   | No       | Aspect ratio such as `"16:9"`, `"9:16"`, `"1:1"`, or `"auto"`.                                                                                 |
| `resolution`  | `string`   | No       | Output resolution: `"480p"`, `"720p"`, `"1080p"`, `"4k"`, or `"widthxheight"` such as `"1280x720"`.                                            |
| `audio`       | `boolean`  | No       | Generate synchronized audio alongside the video.                                                                                               |
| `n`           | `number`   | No       | Number of video variations to generate. Defaults to `1`; capped by `limits.maxVideosPerCall`.                                                  |
| `fps`         | `number`   | No       | Target frame rate in frames per second.                                                                                                        |
| `seed`        | `number`   | No       | Integer seed for reproducible output when supported by the model.                                                                              |
| `path`        | `string`   | No       | Sandbox file path where generated videos are written.                                                                                          |
| `model`       | `string`   | No       | Video model ID (for example `"bytedance/seedance-2.5"`) or configured preset alias from `models` overriding the default `model` for this call. |
| `name`        | `string`   | No       | Human-readable slug or label used to name the stored and uploaded video file.                                                                  |
| `publish`     | `boolean`  | No       | Set `false` to keep internal drafts or B-roll out of downstream channel uploads such as Slack.                                                 |

### Tool parameters (`<mount>__keyframe`, `<mount>__inspect`, `<mount>__publish`, `<mount>__list`)

| Tool       | Parameter     | Type                                            | Required | Description                                                                                                                      |
| ---------- | ------------- | ----------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `keyframe` | `prompt`      | `string`                                        | Yes      | Description of the still keyframe image to generate or edit.                                                                     |
| `keyframe` | `aspectRatio` | `string`                                        | No       | Explicit aspect ratio such as `"16:9"`, `"9:16"`, or `"1:1"` (do not pass `"auto"`).                                             |
| `keyframe` | `size`        | `string`                                        | No       | Explicit pixel dimensions such as `"1280x720"`, when supported by the image model.                                               |
| `keyframe` | `references`  | `string[]`                                      | No       | Up to 8 reference images as `https://` URLs, manifest IDs, `storageKey`s, or sandbox paths.                                      |
| `keyframe` | `n`           | `number`                                        | No       | Number of keyframe variations to generate (`1`–`4`). Defaults to `1`.                                                            |
| `keyframe` | `seed`        | `number`                                        | No       | Deterministic integer seed when supported by the image model.                                                                    |
| `keyframe` | `model`       | `string`                                        | No       | Image model ID overriding `imageModel`.                                                                                          |
| `keyframe` | `name`        | `string`                                        | No       | Human-readable slug used to label and name the keyframe file.                                                                    |
| `keyframe` | `path`        | `string`                                        | No       | Sandbox file path where generated keyframes are written.                                                                         |
| `keyframe` | `publish`     | `boolean`                                       | No       | Share generated keyframes to downstream channels such as Slack. Defaults to `true`.                                              |
| `inspect`  | `video`       | `string`                                        | Yes      | Video to inspect: `https://` URL, take or cut ID, `storageKey`, or sandbox path.                                                 |
| `inspect`  | `frames`      | `number`                                        | No       | Evenly spaced frames to extract (`0`–`12`; defaults to `6` unless `timestamps` or `lastFrame` is set; `0` probes metadata only). |
| `inspect`  | `timestamps`  | `number[]`                                      | No       | Up to 12 explicit timestamps in seconds; negative values count backward from the end (such as `-0.2`).                           |
| `inspect`  | `lastFrame`   | `boolean`                                       | No       | Extract the video's final frame for inspection or continuation chaining (lossless PNG with `outputDir`).                         |
| `inspect`  | `outputDir`   | `string`                                        | No       | Sandbox directory where extracted frames are saved for reuse.                                                                    |
| `publish`  | `video`       | `string`                                        | Yes      | Video to publish: session take ID, session `storageKey`, or sandbox path (not a remote URL).                                     |
| `publish`  | `title`       | `string`                                        | No       | Human-readable title for the published video.                                                                                    |
| `publish`  | `name`        | `string`                                        | No       | Human-readable slug used when persisting or naming the published cut.                                                            |
| `publish`  | `caption`     | `string`                                        | No       | Optional caption sent above the uploaded video in Slack (`initial_comment`).                                                     |
| `list`     | `kind`        | `"video" \| "keyframe" \| "published" \| "all"` | No       | Filter session assets by category. Defaults to `"all"`.                                                                          |
| `list`     | `limit`       | `number`                                        | No       | Maximum number of recent assets to return (`1`–`200`). Defaults to `50`.                                                         |
| `models`   | `type`        | `"video" \| "image" \| "all"`                   | No       | Filter catalog models by modality. Defaults to `"video"`; `"image"` models are omitted when `imageModel: false`.                 |
| `models`   | `operation`   | `VideoOperation`                                | No       | Filter video models supporting a specific operation (such as `"video-editing"`, `"extend-video"`, or `"motion-control"`).        |
| `models`   | `resolution`  | `string`                                        | No       | Filter video models supporting a specific resolution (such as `"480p"`, `"720p"`, `"1080p"`, or `"4k"`).                         |
| `models`   | `audio`       | `boolean`                                       | No       | Filter video models by synchronized audio generation support.                                                                    |
| `models`   | `provider`    | `string`                                        | No       | Filter models by provider or owner name (case-insensitive).                                                                      |
| `models`   | `query`       | `string`                                        | No       | Free-text search matched across model ID, name, description, provider, aliases, operations, and guidance.                        |

### Tool outputs

- **`<mount>__generate` (`GenerateVideoToolOutput`):** returns a task receipt immediately, yields `GenerateVideoToolProgress` (`status: "generating"`, `model`, `jobId?`, `elapsedSeconds`, `attempt`, `progress?`) while waiting, and delivers `{ status: "completed", model, jobId?, videos, warnings?, publish?, title?, cost?, usage?, providerMetadata? }` in a `<task_result>` message. Each item in `videos` carries `mediaType`, `bytes`, and applicable location and probed fields (`id`, `name`, `url`, `downloadUrl`, `storageKey`, `storagePath`, `path`, `width`, `height`, `durationSeconds`, `hasAudio`, `seed`, `lastFrameUrl`, `visibility`, `expiresAt`).
- **`<mount>__keyframe` (`GenerateKeyframeToolOutput`):** returns `{ status: "completed", model, keyframes, warnings?, publish?, providerMetadata? }`, with each keyframe carrying `id` (such as `"kf-01"`), `name`, `mediaType`, `bytes`, `width`, `height`, and storage/sandbox locations.
- **`<mount>__inspect` (`InspectVideoToolOutput`):** returns container metadata (`width`, `height`, `durationSeconds`, `hasAudio`, `videoCodec`, `audioCodec`), optional extracted `frames`, and a tiled `contactSheet`.
- **`<mount>__publish` (`PublishVideoToolOutput`):** returns `{ status: "published", publish: true, id?, sourceId?, title?, caption?, videos }`.
- **`<mount>__list` (`ListVideosToolOutput`):** returns `{ assets, total }` with chronologically ordered `SessionMediaAsset` entries.
- **`<mount>__models` (`ListModelsToolOutput`):** returns `{ defaultVideoModel, defaultImageModel?, presets?, filteredBy?, models, total }` with `CatalogModelInfo` entries ordered with defaults and presets first.

`bytes` is `0` when the provider delivers directly to caller-managed storage (`uploaded`). For `vercelBlob()`, `storageKey` is the unprefixed logical `key` (matching `localDisk()` and `inMemory()`), while the blob pathname in Vercel Blob is `${prefix}/${key}`.
