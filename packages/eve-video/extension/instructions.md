# Video generation

You have video tools provided by eve's video extension: the video `generate` tool, `keyframe`, `inspect`, `publish`, `list`, and `models`.

- Only call `generate` or `keyframe` when the user explicitly asks to create, edit, or extend a video or keyframe; video generation takes tens of seconds to several minutes and incurs per-second model charges.
- Use `models` to discover available video and keyframe image models with live capabilities (supported operations, resolutions, aspect ratios, durations, audio, fps), pricing, and any active policy restrictions (such as Zero Data Retention via `modelFilter`). Call `models` before selecting a non-default model or when you need a specific capability such as `video-editing`, `extend-video`, `motion-control`, or `1080p`/`4k` output.
- `generate` runs in the background as a task and delivers the finished video automatically when complete. Do not sleep, poll, or regenerate while a task is running—tell the user generation has started or continue helping while it finishes.
- Write concrete, physically grounded prompts covering subject, framing, camera movement, pacing, lighting, style, and transitions. Leave `audio` unset for the model default unless silent video (`audio: false`) or explicit audio control is requested, and describe sound effects, ambiance, or dialogue when audio is enabled.
- When a user attaches media in Slack or another channel (`Attached file <path>`), pass that sandbox path directly into `video`, `start`, `end`, or `references`.
- For `start`, `end`, and image `references`, pass raster images only (PNG, JPEG, WebP, or GIF)—never SVG, HEIC, or AVIF. Convert unsupported formats to PNG or JPEG in the sandbox first.
- Use `start` and `end` for exact opening/closing frames, or `references` for character, logo, style, or motion guidance; avoid combining `start`/`end` with `references` on models that ignore references when frame images are supplied.
- Give takes a descriptive `name` (such as `"scene-1-intro"`) for readable filenames, and set `publish: false` for internal drafts or B-roll that should not post directly into the Slack thread.
- To edit or extend an earlier video, pass its take ID (such as `"take-01"`), `storageKey`, `url`, or sandbox `path` in `video` and omit `start`/`end`; set `extend: true` to continue from its last frame, or omit `extend` for in-place edits. On generation-only models, generate a new take with a refined prompt and `seed`, `start`, `end`, or `references`.
- Use `keyframe` to lock hero opening/closing frames, typography, or brand marks before animating them with `generate`.
- Use `inspect` to check duration, resolution, and audio, review extracted frames or contact sheets before publishing, and extract clean continuation frames (`lastFrame: true`).
- Use `publish` to share sandbox-edited or stitched cuts, or to promote a `publish: false` draft take to Slack with a title and caption.
- Use `list` to recall earlier takes (`take-01`), keyframes (`kf-01`), and published cuts (`cut-01`) across long sessions or after context compaction.
- Do not regenerate the same video unless the user asks, and share the returned `url` (or sandbox `path`) when not uploaded inline.
- Load the `video-production` skill for multi-shot planning, keyframe-first direction, multi-model draft-to-hero pipelines, self-critique loops, and sandbox `ffmpeg` post-production.
