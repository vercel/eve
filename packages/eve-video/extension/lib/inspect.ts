import { randomUUID } from "node:crypto";

import type { SandboxSession } from "eve/sandbox";
import type { ToolModelOutput, ToolModelOutputContext } from "eve/tools";

import * as media from "./media.ts";
import { probeImageDimensions, probeVideoMetadata, type VideoContainerMetadata } from "./probe.ts";
import * as sh from "./shared.ts";
import { shellQuote } from "./shared.ts";
import { resolveConfiguredStorage } from "./storage/default.ts";
import type * as t from "./types.ts";

export { shellQuote };

export const DEFAULT_INSPECT_FRAMES = 6;
export const MAX_INSPECT_FRAMES = 12;
export const MAX_INSPECT_TIMESTAMPS = 12;
export const MAX_MODEL_OUTPUT_IMAGE_BYTES = sh.MAX_MODEL_OUTPUT_IMAGE_BYTES;
export const MAX_MODEL_OUTPUT_INDIVIDUAL_FRAMES = 6;

const MAX_EXTRACTED_FRAME_BYTES = 20 * 1024 * 1024;
const CONTACT_SHEET_MAX_WIDTH = 1280;
const CONTACT_SHEET_MAX_COLS = 3;
const CONTACT_SHEET_PADDING = 4;
const LAST_FRAME_RE = /(?:^|\/)last-frame\.(?:png|jpe?g|webp)$/i;

export type InspectSandbox = Pick<
  SandboxSession,
  "readFile" | "writeBinaryFile" | "run" | "removePath"
> &
  Partial<Pick<SandboxSession, "spawn" | "readBinaryFile">>;

export interface InspectToolContext {
  readonly abortSignal: AbortSignal;
  readonly session: { readonly id: string };
  getSandbox(): Promise<InspectSandbox>;
}

interface FramePlan {
  readonly filename: string;
  readonly timestampSeconds: number;
  readonly seekMode: "ss" | "sseof";
  readonly seekValue: number;
  readonly isLastFrame: boolean;
  readonly mediaType: "image/jpeg" | "image/png";
  readonly keepNativeResolution: boolean;
}

export async function inspectVideo(
  config: t.VideoExtensionConfig,
  input: t.InspectVideoToolInput,
  ctx: InspectToolContext,
): Promise<t.InspectVideoToolOutput> {
  const signal = ctx.abortSignal;
  signal.throwIfAborted();

  const videoRef = input.video.trim();
  if (!videoRef) throw new Error('Input "video" must be a non-empty string.');

  const wantLastFrame = Boolean(input.lastFrame);
  const requestedTimestamps = input.timestamps;
  if (requestedTimestamps !== undefined) {
    if (requestedTimestamps.length > MAX_INSPECT_TIMESTAMPS) {
      throw new Error(`At most ${MAX_INSPECT_TIMESTAMPS} timestamps are allowed.`);
    }
    for (const ts of requestedTimestamps) {
      if (typeof ts !== "number" || !Number.isFinite(ts)) {
        throw new Error(`Invalid timestamp value: ${String(ts)}.`);
      }
    }
  }

  const defaultFrames =
    requestedTimestamps === undefined && !wantLastFrame ? DEFAULT_INSPECT_FRAMES : 0;
  const frameCount = input.frames ?? defaultFrames;
  if (!Number.isInteger(frameCount) || frameCount < 0 || frameCount > MAX_INSPECT_FRAMES) {
    throw new Error(
      `Invalid frames count: ${frameCount}. Expected an integer from 0 to ${MAX_INSPECT_FRAMES}.`,
    );
  }

  const normalizedOutputDir =
    input.outputDir !== undefined ? normalizeOutputDir(input.outputDir) : undefined;
  const wantsFrames = frameCount > 0 || (requestedTimestamps?.length ?? 0) > 0 || wantLastFrame;

  const maxOut = sh.pos(
    config.limits?.maxOutputBytes ?? media.DEFAULT_MAX_OUTPUT_BYTES,
    "maxOutputBytes",
  );
  const storage = resolveConfiguredStorage(config.storage);
  const sandbox = await ctx.getSandbox().catch(() => undefined);

  const resolved = await sh.resolveSessionAssetInput(videoRef, {
    sessionId: ctx.session.id,
    storage,
    sandbox,
    signal,
    allowed: ["video"],
    mode: "inspect",
    urlMode: "download",
    maxSandboxBytes: maxOut,
    maxStorageBytes: maxOut,
  });
  if (resolved.kind !== "bytes") throw new Error(`Video "${videoRef}" could not be read.`);

  const meta: {
    width?: number;
    height?: number;
    durationSeconds?: number;
    hasAudio?: boolean;
    videoCodec?: string;
    audioCodec?: string;
  } = { ...probeVideoMetadata(resolved.data) };
  const warnings: string[] = [];

  const finish = (
    frames?: readonly t.InspectedFrameItem[],
    contactSheet?: t.InspectedFrameItem,
  ): t.InspectVideoToolOutput => ({
    video: videoRef,
    ...(resolved.asset?.id && { id: resolved.asset.id }),
    ...(resolved.ownedKey && { storageKey: resolved.ownedKey }),
    mediaType: resolved.mediaType,
    bytes: resolved.data.byteLength,
    ...(meta.width !== undefined && { width: meta.width }),
    ...(meta.height !== undefined && { height: meta.height }),
    ...(meta.durationSeconds !== undefined && {
      durationSeconds: roundSeconds(meta.durationSeconds),
    }),
    ...(meta.hasAudio !== undefined && { hasAudio: meta.hasAudio }),
    ...(meta.videoCodec !== undefined && { videoCodec: meta.videoCodec }),
    ...(meta.audioCodec !== undefined && { audioCodec: meta.audioCodec }),
    ...(frames?.length && { frames }),
    ...(contactSheet && { contactSheet }),
    ...(warnings.length > 0 && { warnings }),
  });

  if (!wantsFrames) return finish();
  if (!sandbox) {
    warnings.push(
      "Frame extraction requires an agent sandbox with ffmpeg; returning container metadata only.",
    );
    return finish();
  }
  let ffmpegCheck: { readonly exitCode: number };
  try {
    ffmpegCheck = await sh.runBoundedSandboxCommand(sandbox, {
      command: "command -v ffmpeg",
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    ffmpegCheck = { exitCode: 1 };
  }
  if (ffmpegCheck.exitCode !== 0) {
    warnings.push("ffmpeg is not installed in the sandbox; returning container metadata only.");
    return finish();
  }

  const workDir = `.eve/video-inspect/${sh.uid("insp", 12)}`;
  const destDir = normalizedOutputDir ?? workDir;
  let tempSourcePath: string | undefined;
  let inputSandboxPath = resolved.sandboxPath;

  try {
    if (!inputSandboxPath) {
      tempSourcePath = `${workDir}/source${media.extensionForMediaType(resolved.mediaType)}`;
      await sandbox.writeBinaryFile({ path: tempSourcePath, content: resolved.data, signal });
      inputSandboxPath = tempSourcePath;
    }

    const mkdirRes = await sh.runBoundedSandboxCommand(sandbox, {
      command: `mkdir -p -- ${shellQuote(safeFfmpegPath(destDir))}`,
      signal,
    });
    if (mkdirRes.exitCode !== 0) {
      throw new Error(
        `Failed to create output directory "${destDir}": ${mkdirRes.stderr.trim() || `exit ${mkdirRes.exitCode}`}`,
      );
    }

    if (
      meta.durationSeconds === undefined ||
      meta.width === undefined ||
      meta.height === undefined ||
      meta.hasAudio === undefined ||
      meta.videoCodec === undefined ||
      (meta.hasAudio && meta.audioCodec === undefined)
    ) {
      const enriched = await probeWithFfprobe(sandbox, inputSandboxPath, signal);
      meta.width ??= enriched.width;
      meta.height ??= enriched.height;
      meta.durationSeconds ??= enriched.durationSeconds;
      meta.hasAudio ??= enriched.hasAudio;
      meta.videoCodec ??= enriched.videoCodec;
      meta.audioCodec ??= enriched.audioCodec;
    }

    const plans = buildFramePlans({
      frameCount,
      timestamps: requestedTimestamps,
      wantLastFrame,
      durationSeconds: meta.durationSeconds,
      losslessLastFrame: normalizedOutputDir !== undefined,
    });

    const extractedFrames: t.InspectedFrameItem[] = [];
    for (const plan of plans) {
      signal.throwIfAborted();
      const item = await extractSingleFrame(
        sandbox,
        inputSandboxPath,
        `${destDir}/${plan.filename}`,
        plan,
        signal,
      );
      if (item) extractedFrames.push(item);
      else {
        warnings.push(
          `Could not extract frame at ${roundSeconds(plan.timestampSeconds)}s (${plan.filename}).`,
        );
      }
    }

    let contactSheet: t.InspectedFrameItem | undefined;
    if (extractedFrames.length >= 2) {
      contactSheet = await buildContactSheet(
        sandbox,
        extractedFrames,
        `${destDir}/contact-sheet.jpg`,
        meta.width,
        meta.height,
        signal,
      );
      if (!contactSheet) {
        warnings.push("Failed to compose tiled contact sheet; returning individual frames.");
      }
    } else if (extractedFrames.length === 0) {
      warnings.push("ffmpeg could not decode any frames from this video.");
    }

    return finish(extractedFrames, contactSheet);
  } finally {
    if (tempSourcePath) {
      await sandbox
        .removePath({
          path: destDir !== workDir ? workDir : tempSourcePath,
          force: true,
          recursive: destDir !== workDir,
        })
        .catch(() => undefined);
    }
  }
}

export async function buildInspectModelOutput(
  output: t.InspectVideoToolOutput,
  ctx: Pick<ToolModelOutputContext, "getSandbox">,
  config: t.VideoExtensionConfig,
): Promise<ToolModelOutput> {
  return sh.buildImageModelOutput(output, ctx, config, async (attach) => {
    if (!output.contactSheet && !output.frames?.length) return;
    if (output.contactSheet && (await attach(output.contactSheet))) {
      const last = output.frames?.[output.frames.length - 1];
      if (
        last &&
        (output.frames?.length === 1 || (last.path !== undefined && LAST_FRAME_RE.test(last.path)))
      ) {
        await attach(last);
      }
      return;
    }
    if (!output.frames?.length) return;
    const frames = output.frames;
    const last = frames[frames.length - 1];
    const ordered =
      frames.length > MAX_MODEL_OUTPUT_INDIVIDUAL_FRAMES &&
      last.path !== undefined &&
      LAST_FRAME_RE.test(last.path)
        ? [last, ...frames.slice(0, -1)]
        : frames;
    let attached = 0;
    for (const frame of ordered) {
      if (attached >= MAX_MODEL_OUTPUT_INDIVIDUAL_FRAMES) break;
      if (await attach(frame)) attached += 1;
    }
  });
}

async function probeWithFfprobe(
  sandbox: InspectSandbox,
  inputPath: string,
  signal: AbortSignal,
): Promise<VideoContainerMetadata> {
  try {
    const marker = `__EVE_FFPROBE_${randomUUID().replaceAll("-", "")}__`;
    const res = await sh.runBoundedSandboxCommand(sandbox, {
      command: `printf '%s' ${shellQuote(marker)}; ffprobe -v error -protocol_whitelist file -print_format json -show_format -show_streams -i ${shellQuote(safeFfmpegPath(inputPath))}`,
      signal,
      marker,
    });
    if (res.exitCode !== 0 || !res.stdout.trim()) return {};
    const root = sh.asRecord(JSON.parse(res.stdout));
    const streams = Array.isArray(root?.streams) ? root.streams : [];
    const format = sh.asRecord(root?.format);
    let width: number | undefined;
    let height: number | undefined;
    let videoCodec: string | undefined;
    let audioCodec: string | undefined;
    let hasAudio: boolean | undefined;
    let streamDur: number | undefined;
    let sawStream = false;

    for (const raw of streams) {
      const s = sh.asRecord(raw);
      if (!s) continue;
      if (s.codec_type === "video") {
        sawStream = true;
        const [w, h] = [positiveNumber(s.width), positiveNumber(s.height)];
        if (width === undefined && w !== undefined && h !== undefined) {
          [width, height] = [Math.round(w), Math.round(h)];
        }
        videoCodec ??= sh.readStr(s.codec_name);
        const d = positiveNumber(s.duration);
        if (d !== undefined && (streamDur === undefined || d > streamDur)) streamDur = d;
      } else if (s.codec_type === "audio") {
        sawStream = true;
        hasAudio = true;
        audioCodec ??= sh.readStr(s.codec_name);
      }
    }
    if (hasAudio === undefined && sawStream) hasAudio = false;
    const durationSeconds = positiveNumber(format?.duration) ?? streamDur;
    return {
      ...(width !== undefined && height !== undefined && { width, height }),
      ...(durationSeconds !== undefined && { durationSeconds }),
      ...(hasAudio !== undefined && { hasAudio }),
      ...(videoCodec !== undefined && { videoCodec }),
      ...(audioCodec !== undefined && { audioCodec }),
    };
  } catch (error) {
    if (signal.aborted) throw error;
    return {};
  }
}

function buildFramePlans(opts: {
  readonly frameCount: number;
  readonly timestamps?: readonly number[];
  readonly wantLastFrame: boolean;
  readonly durationSeconds?: number;
  readonly losslessLastFrame: boolean;
}): FramePlan[] {
  const plans: FramePlan[] = [];
  const dur = opts.durationSeconds;
  const hasDur = dur !== undefined && dur > 0;
  const clamp = (ts: number) => Math.max(0, Math.min(ts, Math.max(0, (dur ?? 0) - 0.05)));
  const add = (
    filename: string,
    ts: number,
    seekMode: "ss" | "sseof",
    seekValue: number,
    isLastFrame = false,
    lossless = false,
  ) =>
    plans.push({
      filename,
      timestampSeconds: roundSeconds(ts),
      seekMode,
      seekValue,
      isLastFrame,
      mediaType: lossless ? "image/png" : "image/jpeg",
      keepNativeResolution: lossless,
    });

  if (opts.timestamps?.length) {
    opts.timestamps.forEach((raw, i) => {
      const name = `frame-${String(i + 1).padStart(2, "0")}.jpg`;
      if (raw < 0 && !hasDur) add(name, 0, "sseof", raw);
      else {
        const ts = hasDur ? clamp(raw < 0 ? dur + raw : raw) : raw;
        add(name, ts, "ss", ts);
      }
    });
  } else {
    for (let i = 0; i < opts.frameCount; i += 1) {
      const ts = hasDur
        ? opts.frameCount === 1
          ? dur * 0.5
          : dur * (0.05 + (0.9 * i) / (opts.frameCount - 1))
        : i;
      add(`frame-${String(i + 1).padStart(2, "0")}.jpg`, ts, "ss", ts);
    }
  }
  if (opts.wantLastFrame) {
    const lastTs = hasDur ? Math.max(0, dur - 0.08) : 0;
    add(
      `last-frame.${opts.losslessLastFrame ? "png" : "jpg"}`,
      lastTs,
      hasDur ? "ss" : "sseof",
      hasDur ? lastTs : -0.1,
      true,
      opts.losslessLastFrame,
    );
  }
  return plans;
}

async function readExtractedImage(
  sandbox: InspectSandbox,
  outPath: string,
  timestampSeconds: number,
  fallbackType: string,
  signal: AbortSignal,
): Promise<t.InspectedFrameItem | undefined> {
  const bytes = await sh
    .readSandboxBounded(sandbox, outPath, MAX_EXTRACTED_FRAME_BYTES, signal, "Frame too large.")
    .catch(() => null);
  if (!bytes?.byteLength) return undefined;
  const dims = probeImageDimensions(bytes);
  return {
    timestampSeconds,
    path: outPath,
    mediaType: media.detectMediaType(bytes) ?? fallbackType,
    bytes: bytes.byteLength,
    ...(dims && { width: dims.width, height: dims.height }),
  };
}

async function extractSingleFrame(
  sandbox: InspectSandbox,
  inputPath: string,
  outPath: string,
  plan: FramePlan,
  signal: AbortSignal,
): Promise<t.InspectedFrameItem | undefined> {
  const formatFlags = plan.keepNativeResolution
    ? ""
    : `-q:v 4 -vf ${shellQuote("scale=min(1280\\,iw):-2")}`;
  const runExtract = async (mode: "ss" | "sseof", value: number) => {
    const cmd = [
      "ffmpeg -y -v error -protocol_whitelist file",
      `-${mode} ${formatSeconds(value)}`,
      `-i ${shellQuote(safeFfmpegPath(inputPath))}`,
      "-frames:v 1 -update 1",
      formatFlags,
      shellQuote(safeFfmpegPath(outPath)),
    ]
      .filter(Boolean)
      .join(" ");
    let res: { readonly exitCode: number };
    try {
      res = await sh.runBoundedSandboxCommand(sandbox, { command: cmd, signal });
    } catch (error) {
      if (signal.aborted) throw error;
      return undefined;
    }
    if (res.exitCode !== 0) return undefined;
    return readExtractedImage(sandbox, outPath, plan.timestampSeconds, plan.mediaType, signal);
  };

  return (
    (await runExtract(plan.seekMode, plan.seekValue)) ??
    (plan.isLastFrame && plan.seekMode === "ss" ? await runExtract("sseof", -0.1) : undefined)
  );
}

async function buildContactSheet(
  sandbox: InspectSandbox,
  frames: readonly t.InspectedFrameItem[],
  outPath: string,
  videoWidth: number | undefined,
  videoHeight: number | undefined,
  signal: AbortSignal,
): Promise<t.InspectedFrameItem | undefined> {
  const paths = frames.map((f) => f.path).filter((p): p is string => Boolean(p));
  if (paths.length < 2) return undefined;

  const cols = Math.min(CONTACT_SHEET_MAX_COLS, paths.length);
  const rows = Math.ceil(paths.length / cols);
  const refW = frames[0].width ?? videoWidth ?? 16;
  const refH = frames[0].height ?? videoHeight ?? 9;
  const tileW = Math.max(
    64,
    Math.floor((CONTACT_SHEET_MAX_WIDTH - (cols + 1) * CONTACT_SHEET_PADDING) / cols / 2) * 2,
  );
  const tileH = Math.max(64, Math.min(720, Math.round((tileW * refH) / Math.max(1, refW) / 2) * 2));

  const inputs = paths.map((p) => `-i ${shellQuote(safeFfmpegPath(p))}`).join(" ");
  const scales = paths
    .map(
      (_p, i) =>
        `[${i}:v]scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2:black,setsar=1[v${i}]`,
    )
    .join(";");
  const filter = `${scales};${paths.map((_p, i) => `[v${i}]`).join("")}concat=n=${paths.length}:v=1:a=0,tile=${cols}x${rows}:padding=${CONTACT_SHEET_PADDING}:margin=${CONTACT_SHEET_PADDING}:color=black[out]`;

  const cmd = `ffmpeg -y -v error -protocol_whitelist file ${inputs} -filter_complex ${shellQuote(filter)} -map '[out]' -frames:v 1 -update 1 -q:v 4 ${shellQuote(safeFfmpegPath(outPath))}`;
  let res: { readonly exitCode: number };
  try {
    res = await sh.runBoundedSandboxCommand(sandbox, { command: cmd, signal });
  } catch (error) {
    if (signal.aborted) throw error;
    return undefined;
  }
  if (res.exitCode !== 0) return undefined;
  return readExtractedImage(sandbox, outPath, frames[0].timestampSeconds, "image/jpeg", signal);
}

function safeFfmpegPath(p: string): string {
  if (/[\0\r\n]/.test(p)) throw new Error("Path contains invalid control characters.");
  return p.startsWith("-") || (!p.startsWith("/") && /^[^/]+:/.test(p)) ? `./${p}` : p;
}

function normalizeOutputDir(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Input "outputDir" must be a non-empty string.');
  if (/[\0\r\n\\%]/.test(trimmed)) {
    throw new Error('Input "outputDir" contains invalid characters.');
  }
  const clean = trimmed.replace(/\/+$/, "");
  if (!clean || clean.split("/").some((s) => s === "..")) {
    throw new Error(
      `Invalid outputDir "${raw}": path traversal and root directory are not allowed.`,
    );
  }
  return clean;
}

const roundSeconds = (n: number): number => Math.round(n * 1000) / 1000;

const formatSeconds = (n: number): string => {
  if (!Number.isFinite(n)) throw new Error(`Invalid timestamp: ${n}.`);
  return String(roundSeconds(n));
};

const positiveNumber = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
};
