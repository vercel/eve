---
name: video-production
description: Plan, direct, critique, and finish high-craft multi-shot videos across long sessions using keyframes, multi-model draft-to-hero pipelines, frame inspection, continuation chaining, and sandbox ffmpeg post-production. Load before multi-shot production, iterative quality work, or video editing in the sandbox.
---

# Video production

Produce high-craft videos across long, multi-turn sessions by separating visual design, motion exploration, hero rendering, critique, and deterministic `ffmpeg` finishing.

## 1. Lock a compact shot plan first

Before spending video generation budget on a multi-shot request, outline the sequence in 3–6 bullets:

- Target aspect ratio (`16:9`, `9:16`, `1:1`), duration per shot, and whether audio is generated per shot or mixed in post.
- Consistent naming slugs (`shot-01-opening`, `shot-02-product`, `shot-03-logo`) so every take, keyframe, and cut is easy to reference later.
- Confirm direction with the user if the creative brief is open-ended.

## 2. Start with keyframes

Video models drift on exact logos, UI layouts, product packaging, and on-screen typography. Lock static frames first:

1. Generate hero opening/closing stills and character or brand reference sheets with `keyframe` (fast, inexpensive, crisp text and brand fidelity).
2. Share the keyframes with the user in Slack to confirm composition and styling before rendering video (or pass `publish: false` while picking the cleanest variant).
3. Animate locked frames by passing the keyframe ID (such as `"kf-01"`), `storageKey`, or sandbox `path` as `start` (and `end` on models that support closing frames) into `generate`.

## 3. Use a multi-model draft-to-hero pipeline

Match model cost and capability to the production stage—even when `models` presets are not pre-configured. Call `models` with capability filters (for example `models({ operation: "video-editing" })`, `models({ operation: "extend-video" })`, `models({ resolution: "1080p", audio: true })`, or `models({ type: "image" })`) to inspect live capabilities, pricing, and any active `modelFilter` policy (such as ZDR), then pass the exact `provider/model` ID (or configured preset alias) via `model`:

| Stage            | Goal                                         | Typical `provider/model` IDs                                                                            | Practice                                                                                                    |
| ---------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Draft / explore  | Test framing, pacing, and camera motion      | `spacexai/grok-imagine-video-1.5-lite`, `bytedance/seedance-2.5-flash` (`480p`/`720p`)                  | Set `publish: false` during exploration so Slack stays uncluttered.                                         |
| Hero render      | Final visual fidelity, lighting, and audio   | `bytedance/seedance-2.5`, `google/veo-3.1-generate-001`, `klingai/kling-v3.0-i2v`, `minimax/minimax-h3` | Reuse the proven prompt, locked `start`/`end` keyframes, and `references`.                                  |
| Edit / extend    | Targeted fixes or smooth scene continuations | `spacexai/grok-imagine-video`, `bytedance/seedance-2.5`, `google/veo-3.1-generate-001` (`extend: true`) | Pass `video: "take-02"`; omit `extend` to edit in place (Grok/Seedance), or set `extend: true` to continue. |
| Upscale / polish | Sharpen and upscale a locked hero take       | `topaz/proteus`, `topaz/starlight-precise-2.6`                                                          | Run once the edit and timing are final.                                                                     |

## 4. Critique every important take with `inspect`

Never publish an uninspected multi-shot render or draft blindly:

1. Call `inspect({ video: "take-02", frames: 6 })` (or explicit `timestamps`) to verify duration, resolution, codecs, and audio track presence, and inspect the generated contact sheet or individual frames.
2. Check for warped hands or faces, garbled text, logo drift, flicker, broken physics, or abrupt end-frame artifacts.
3. Decide the cheapest fix:
   - Good middle, bad head or tail → trim cleanly in `ffmpeg` instead of regenerating.
   - Good motion, wrong detail → run a targeted in-place edit (`video: "take-02"`).
   - Wrong composition or text → fix the `keyframe` first, then re-animate.

## 5. Chain multi-shot continuity cleanly

Keep lighting, camera height, and subject appearance continuous across shots:

- Reuse the same approved `keyframe` character/style sheets in `references` across related shots.
- To bridge directly from one shot into the next, extract the final frame—or a clean timestamp just before a tail artifact—using `inspect({ video: "take-01", lastFrame: true, outputDir: "frames" })` (or `timestamps: [-0.3]` to sample backward from the end).
- Pass the extracted frame's sandbox path as `start` for the next shot, describing continuous motion and matching lighting.

## 6. Finish in the sandbox with `ffmpeg` and share via `publish`

Use the sandbox for deterministic editing, audio mastering, and format preparation:

- **Convert unsupported inputs:** convert SVG, HEIC, or AVIF assets to PNG or JPEG before passing them to `keyframe` or `generate`.
- **Trim and normalize before stitching:** match width, height, frame rate, SAR, and pixel format (`yuv420p`) across clips before concatenating.
- **Cut or crossfade shots:** use `concat` for crisp cuts or `xfade` (video) + `acrossfade` (audio) for transitions.
- **Master audio:** normalize loudness (`-af loudnorm=I=-16:TP=-1.5:LRA=11`) and mix voiceover, sound effects, or music cleanly (`amix` / sidechain ducking).
- **Package for Slack playback:** encode H.264/AAC MP4 with `-pix_fmt yuv420p -movflags +faststart`.
- **Inspect and deliver:** run `inspect` on the finished cut, then call `publish({ video: "out/final-cut.mp4", title: "...", caption: "..." })` to store and post it inline to Slack (or promote an approved `publish: false` take with `publish({ video: "take-03", title: "...", caption: "..." })`).

## 7. Recover state across long sessions with `list`

After long iteration threads or context compaction, call `list()` (optionally with `kind: "video" | "keyframe" | "published"` and `limit`) to recover exact IDs (`take-01`, `kf-01`, `cut-01`), slugs, dimensions, durations, `storageKey`s, and sandbox paths before editing, chaining, or publishing.
