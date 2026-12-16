import assert, { deepEqual as deq, equal as eq } from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import type { JsonValue } from "eve/events";
import type { ToolDefinition, WorkflowStepToolContext } from "eve/tools";

import extension from "../../extension/extension.ts";
import { clearModelCatalogCache } from "../../extension/lib/catalog.ts";
import { shellQuote } from "../../extension/lib/inspect.ts";
import { MAX_MODEL_OUTPUT_IMAGE_BYTES } from "../../extension/lib/keyframe.ts";
import {
  loadSessionManifest,
  MANIFEST_SANDBOX_PATH,
  recordSessionAssets,
  sessionVideoPrefix,
} from "../../extension/lib/manifest.ts";
import { slackVideoRenderer } from "../../extension/lib/slack.ts";
import { inMemory } from "../../extension/lib/storage/in-memory.ts";
import { submitVideoStep } from "../../extension/lib/workflow-steps.ts";
import inspectTool from "../../extension/tools/inspect.ts";
import keyframeTool from "../../extension/tools/keyframe.ts";
import listTool from "../../extension/tools/list.ts";
import modelsTool from "../../extension/tools/models.ts";
import publishTool from "../../extension/tools/publish.ts";
import * as H from "../helpers.ts";

const SIG = new AbortController().signal;
const OWN = sessionVideoPrefix("session-1");

async function runTool<I, O>(
  tool: ToolDefinition<I, O>,
  input: I,
  ctx: WorkflowStepToolContext,
): Promise<O> {
  const result = await tool.execute!(input, ctx as never);
  if (typeof result === "object" && result !== null && Symbol.asyncIterator in result) {
    assert.fail("Unexpected streaming tool result");
  }
  return result as O;
}

function parseQuotedArgs(command: string): string[] {
  const args: string[] = [];
  let cur = "";
  let inSingle = false;
  let hasToken = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else cur += ch;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(cur);
        cur = "";
        hasToken = false;
      }
    } else if (ch === "\\" && i + 1 < command.length) {
      i += 1;
      cur += command[i];
      hasToken = true;
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (hasToken) args.push(cur);
  return args;
}

function createMockFfmpegSandbox(
  initial: Readonly<Record<string, Uint8Array>>,
  ffprobePayload?: Record<string, unknown>,
) {
  const frameJpg = H.createJpegWithDimensions(640, 360);
  const lastPng = H.createPngWithDimensions(1280, 720);
  const sheetJpg = H.createJpegWithDimensions(1280, 720);
  return H.createFakeSandbox(initial, {
    onRun(command, files) {
      if (command === "command -v ffmpeg") {
        return { exitCode: 0, stdout: "/usr/bin/ffmpeg\n", stderr: "" };
      }
      if (command.startsWith("mkdir -p ")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      const ffprobeMatch = /^(?:printf '%s' '([^']+)';\s*)?ffprobe\s/.exec(command);
      if (ffprobeMatch) {
        if (!ffprobePayload) return { exitCode: 1, stdout: "", stderr: "ffprobe failed" };
        const prefix = ffprobeMatch[1] ? `motd banner\n${ffprobeMatch[1]}` : "";
        return { exitCode: 0, stdout: `${prefix}${JSON.stringify(ffprobePayload)}`, stderr: "" };
      }
      if (command.startsWith("ffmpeg ")) {
        const args = parseQuotedArgs(command);
        const rawOut = args[args.length - 1];
        const outPath = rawOut.startsWith("./-") ? rawOut.slice(2) : rawOut;
        const payload = outPath.endsWith("contact-sheet.jpg")
          ? sheetJpg
          : outPath.endsWith(".png")
            ? lastPng
            : frameJpg;
        files.set(outPath, Uint8Array.from(payload));
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 127, stdout: "", stderr: `unexpected: ${command}` };
    },
  });
}

afterEach(() => {
  extension({});
  clearModelCatalogCache();
});

describe("video__keyframe tool", () => {
  test("generates and edits keyframes from sandbox/storage/manifest references, rejects invalid formats or imageModel:false, and emits multimodal model output", async () => {
    const storage = inMemory({ baseUrl: "https://media.test/kf" });
    const imgA = H.createPngWithDimensions(1280, 720);
    const imgB = H.createPngWithDimensions(720, 1280);
    const imgModel = H.createImageModel({
      modelId: "test/studio-image",
      images: [imgA, imgB],
      warnings: [{ type: "other", message: "Using fast sampler" }],
      providerMetadata: {
        gateway: {
          requestId: "req-1",
          apiKey: "sk-secret",
          token: "tok-secret",
          inlineData: "data:image/png;base64,AA==",
        },
      },
    });
    const sandbox = H.createFakeSandbox({
      "refs/char.png": H.createPngWithDimensions(512, 512),
      "refs/logo.svg": new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      "refs/raw.bin": new TextEncoder().encode("<svg viewBox='0 0 10 10'/>"),
      "refs/photo.heic": H.HEIC_BYTES,
      "refs/photo.avif": H.AVIF_BYTES,
    });
    await storage.put({
      key: `${OWN}/ref-stored.jpg`,
      data: H.createJpegWithDimensions(640, 480),
      mediaType: "image/jpeg",
      filename: "ref-stored.jpg",
      signal: SIG,
    });
    extension({ imageModel: imgModel.model, storage });

    const ctx = H.createFakeStepContext({ sandbox, toolName: "video__keyframe" });
    const prevWarnLog = Reflect.get(globalThis, "AI_SDK_LOG_WARNINGS");
    Reflect.set(globalThis, "AI_SDK_LOG_WARNINGS", false);
    const genOut = await runTool(
      keyframeTool,
      {
        prompt: "Minimalist studio hero still",
        aspectRatio: "16:9",
        n: 2,
        name: "Hero Board",
        path: "frames/hero.png",
      },
      ctx,
    ).finally(() => {
      if (prevWarnLog === undefined) Reflect.deleteProperty(globalThis, "AI_SDK_LOG_WARNINGS");
      else Reflect.set(globalThis, "AI_SDK_LOG_WARNINGS", prevWarnLog);
    });
    eq(genOut.status, "completed");
    eq(genOut.model, "test/studio-image");
    eq(genOut.publish, true);
    deq(genOut.warnings, ["Using fast sampler"]);
    deq(genOut.providerMetadata, { gateway: { requestId: "req-1" } });
    eq(genOut.keyframes.length, 2);
    deq(
      genOut.keyframes.map((k) => [k.id, k.name, k.width, k.height, k.path]),
      [
        ["kf-01", "hero-board", 1280, 720, "frames/hero.png"],
        ["kf-02", "hero-board", 720, 1280, "frames/hero-1.png"],
      ],
    );
    assert.match(genOut.keyframes[0].storageKey!, /\/keyframes\/.*\/hero-board-kf_[a-f0-9]+\.png$/);
    deq(sandbox.files.get("frames/hero.png"), imgA);
    deq(sandbox.files.get("frames/hero-1.png"), imgB);

    const imgABase64 = Buffer.from(imgA).toString("base64");
    assert.equal(JSON.stringify(genOut).includes(imgABase64), false);

    const modelOut = await keyframeTool.toModelOutput!(genOut, ctx as never);
    eq(modelOut.type, "content");
    if (modelOut.type !== "content") assert.fail();
    eq(modelOut.value.length, 3);
    eq(modelOut.value[0].type, "text");
    if (modelOut.value[0].type !== "text") assert.fail();
    deq(JSON.parse(modelOut.value[0].text), genOut);
    deq(modelOut.value[1], {
      type: "file",
      data: { type: "data", data: imgABase64 },
      mediaType: "image/png",
      filename: "hero.png",
    });
    deq(modelOut.value[2], {
      type: "file",
      data: { type: "data", data: Buffer.from(imgB).toString("base64") },
      mediaType: "image/png",
      filename: "hero-1.png",
    });

    const editModel = H.createImageModel({ modelId: "test/studio-edit", images: [imgA] });
    extension({ imageModel: editModel.model, storage });
    const editOut = await runTool(
      keyframeTool,
      {
        prompt: "Add warm rim light",
        references: [
          "refs/char.png",
          `${OWN}/ref-stored.jpg`,
          "kf-01",
          "https://cdn.test/style.png",
        ],
        publish: false,
      },
      ctx,
    );
    eq(editOut.publish, false);
    eq(editOut.keyframes[0].id, "kf-03");
    eq(editModel.generateCalls.length, 1);
    const filesArg = editModel.generateCalls[0].files as readonly { type: string }[];
    eq(filesArg.length, 4);
    deq(
      filesArg.map((f) => f.type),
      ["file", "file", "file", "url"],
    );

    const manifest = await loadSessionManifest({ sessionId: "session-1", storage });
    deq(
      manifest?.assets.map((a) => a.id),
      ["kf-01", "kf-02", "kf-03"],
    );

    await recordSessionAssets({ sessionId: "session-1", storage }, [
      {
        kind: "video",
        mediaType: "video/mp4",
        storageKey: `${OWN}/clip.mp4`,
        bytes: H.MP4_BYTES.byteLength,
      },
    ]);
    const rejectRows: readonly [Record<string, unknown>, RegExp][] = [
      [{ prompt: "svg", references: ["refs/logo.svg"] }, /SVG images are not supported/],
      [{ prompt: "svg-raw", references: ["refs/raw.bin"] }, /SVG images are not supported/],
      [{ prompt: "heic", references: ["refs/photo.heic"] }, /convert HEIC\/AVIF/],
      [{ prompt: "avif", references: ["refs/photo.avif"] }, /convert HEIC\/AVIF/],
      [{ prompt: "vid", references: ["take-01"] }, /is a video, not an image.*video__inspect/],
      [{ prompt: "auto", aspectRatio: "auto" }, /cannot be "auto" or "adaptive"/],
    ];
    for (const [inp, re] of rejectRows) {
      await assert.rejects(() => runTool(keyframeTool, inp as never, ctx), re);
    }
    eq(editModel.generateCalls.length, 1);

    const oversizedOut = {
      ...editOut,
      keyframes: [{ ...editOut.keyframes[0], bytes: MAX_MODEL_OUTPUT_IMAGE_BYTES + 1 }],
    };
    const skippedModelOut = await keyframeTool.toModelOutput!(oversizedOut, ctx as never);
    eq(skippedModelOut.type === "content" && skippedModelOut.value.length, 1);

    const bigFrame = H.createSizedPng(2_800_000);
    const budgetSb = H.createFakeSandbox({
      "b/1.png": bigFrame,
      "b/2.png": bigFrame,
      "b/3.png": bigFrame,
      "b/4.png": bigFrame,
    });
    const budgetOut = {
      ...editOut,
      keyframes: [1, 2, 3, 4].map((i) => ({
        ...editOut.keyframes[0],
        path: `b/${i}.png`,
        storageKey: undefined,
        bytes: bigFrame.byteLength,
      })),
    };
    const cappedModelOut = await keyframeTool.toModelOutput!(
      budgetOut,
      H.createFakeStepContext({ sandbox: budgetSb, toolName: "video__keyframe" }) as never,
    );
    eq(cappedModelOut.type === "content" && cappedModelOut.value.length, 4);

    extension({ imageModel: false, storage });
    await assert.rejects(
      () => runTool(keyframeTool, { prompt: "Disabled" }, ctx),
      /disabled by configuration \(imageModel: false\)/,
    );
  });
});

describe("video__inspect tool", () => {
  test("probes MP4/WebM metadata in pure JS without sandbox or without ffmpeg, and extracts frames, contact sheet, and lastFrame with shell-safe quoting", async () => {
    const storage = inMemory({ baseUrl: "https://media.test/insp" });
    const richMp4 = H.createRichMp4({
      width: 1280,
      height: 720,
      durationSeconds: 6.5,
      hasAudio: true,
      videoCodec: "avc1",
      audioCodec: "mp4a",
    });
    const richWebm = H.createRichWebm({
      width: 854,
      height: 480,
      durationSeconds: 4.5,
      hasAudio: false,
      videoCodec: "V_VP9",
    });
    const takeKey = `${OWN}/take-01.mp4`;
    const minimalKey = `${OWN}/minimal.mp4`;
    const webmKey = `${OWN}/clip.webm`;
    await storage.put({
      key: takeKey,
      data: richMp4,
      mediaType: "video/mp4",
      filename: "take-01.mp4",
      signal: SIG,
    });
    await storage.put({
      key: minimalKey,
      data: H.MP4_BYTES,
      mediaType: "video/mp4",
      filename: "minimal.mp4",
      signal: SIG,
    });
    await storage.put({
      key: webmKey,
      data: richWebm,
      mediaType: "video/webm",
      filename: "clip.webm",
      signal: SIG,
    });
    await recordSessionAssets({ sessionId: "session-1", storage }, [
      {
        kind: "video",
        mediaType: "video/mp4",
        storageKey: takeKey,
        bytes: richMp4.byteLength,
      },
    ]);
    extension({ storage });

    const noSbCtx = H.createFakeStepContext({ toolName: "video__inspect" });
    const mp4NoSb = await runTool(inspectTool, { video: "take-01" }, noSbCtx);
    deq(
      [
        mp4NoSb.id,
        mp4NoSb.storageKey,
        mp4NoSb.width,
        mp4NoSb.height,
        mp4NoSb.durationSeconds,
        mp4NoSb.hasAudio,
        mp4NoSb.videoCodec,
        mp4NoSb.audioCodec,
      ],
      ["take-01", takeKey, 1280, 720, 6.5, true, "avc1", "mp4a"],
    );
    eq(mp4NoSb.warnings?.length, 1);
    assert.match(mp4NoSb.warnings![0], /requires an agent sandbox with ffmpeg/);

    const webmMetaOnly = await runTool(inspectTool, { video: webmKey, frames: 0 }, noSbCtx);
    deq(
      [
        webmMetaOnly.mediaType,
        webmMetaOnly.width,
        webmMetaOnly.height,
        webmMetaOnly.durationSeconds,
        webmMetaOnly.hasAudio,
        webmMetaOnly.videoCodec,
        webmMetaOnly.warnings,
      ],
      ["video/webm", 854, 480, 4.5, false, "V_VP9", undefined],
    );

    const noFfmpegSb = H.createFakeSandbox();
    const noFfmpegOut = await runTool(
      inspectTool,
      { video: "take-01", frames: 3 },
      H.createFakeStepContext({ sandbox: noFfmpegSb, toolName: "video__inspect" }),
    );
    eq(noFfmpegOut.durationSeconds, 6.5);
    eq(noFfmpegOut.width, 1280);
    assert.match(noFfmpegOut.warnings?.[0] ?? "", /ffmpeg is not installed/);

    const ffprobePayload = {
      format: { duration: "8.0" },
      streams: [
        { codec_type: "video", codec_name: "h264", width: 1920, height: 1080 },
        { codec_type: "audio", codec_name: "aac" },
      ],
    };
    const mockSb = createMockFfmpegSandbox(
      {
        "-leading.mp4": richMp4,
        "1_clip:2.mp4": richMp4,
        "evil.m3u8": new TextEncoder().encode("#EXTM3U\nhttp://169.254.169.254/latest\n"),
      },
      ffprobePayload,
    );
    const mockCtx = H.createFakeStepContext({ sandbox: mockSb, toolName: "video__inspect" });
    const fullOut = await runTool(
      inspectTool,
      {
        video: minimalKey,
        frames: 3,
        lastFrame: true,
        outputDir: "frames/shot 1's",
      },
      mockCtx,
    );
    deq(
      [
        fullOut.width,
        fullOut.height,
        fullOut.durationSeconds,
        fullOut.hasAudio,
        fullOut.videoCodec,
        fullOut.audioCodec,
      ],
      [1920, 1080, 8, true, "h264", "aac"],
    );
    eq(fullOut.frames?.length, 4);
    deq(
      fullOut.frames?.map((f) => f.path),
      [
        "frames/shot 1's/frame-01.jpg",
        "frames/shot 1's/frame-02.jpg",
        "frames/shot 1's/frame-03.jpg",
        "frames/shot 1's/last-frame.png",
      ],
    );
    eq(fullOut.frames![3].mediaType, "image/png");
    eq(fullOut.frames![3].width, 1280);
    eq(fullOut.contactSheet?.path, "frames/shot 1's/contact-sheet.jpg");
    eq(fullOut.contactSheet?.width, 1280);
    assert.ok(mockSb.commands.some((c) => c.includes("'frames/shot 1'\\''s/last-frame.png'")));
    assert.equal(
      [...mockSb.files.keys()].some((k) => k.startsWith(".eve/video-inspect/")),
      false,
    );

    const modelOut = await inspectTool.toModelOutput!(fullOut, mockCtx as never);
    eq(modelOut.type, "content");
    if (modelOut.type !== "content") assert.fail();
    eq(modelOut.value.length, 3);
    eq(modelOut.value[0].type, "text");
    deq(
      modelOut.value.slice(1).map((p) => (p.type === "file" ? [p.filename, p.mediaType] : [])),
      [
        ["contact-sheet.jpg", "image/jpeg"],
        ["last-frame.png", "image/png"],
      ],
    );

    const dashOut = await runTool(
      inspectTool,
      { video: "-leading.mp4", timestamps: [-0.25] },
      mockCtx,
    );
    eq(dashOut.frames?.length, 1);
    eq(dashOut.frames![0].timestampSeconds, 6.25);
    eq(dashOut.contactSheet, undefined);
    assert.ok(mockSb.commands.some((c) => c.includes("-i './-leading.mp4'")));
    const singleModelOut = await inspectTool.toModelOutput!(dashOut, mockCtx as never);
    eq(singleModelOut.type === "content" && singleModelOut.value.length, 2);

    eq(shellQuote("dir/it's ok.mp4"), "'dir/it'\\''s ok.mp4'");
    assert.throws(() => shellQuote("bad\0path"), /NUL byte/);

    await runTool(inspectTool, { video: "1_clip:2.mp4", timestamps: [1] }, mockCtx);
    assert.ok(
      mockSb.commands.some(
        (c) => c.includes("-protocol_whitelist file") && c.includes("-i './1_clip:2.mp4'"),
      ),
    );
    await assert.rejects(
      () => runTool(inspectTool, { video: "concat:tricky.mp4", timestamps: [1] }, mockCtx),
      /Refusing non-HTTPS URL/,
    );
    await assert.rejects(
      () => runTool(inspectTool, { video: "evil.m3u8", timestamps: [1] }, mockCtx),
      /Unsupported or unrecognized media file format/,
    );
    for (const badDir of [
      "../escape",
      "frames/../../escape",
      "/",
      "frames\\sub",
      "frames/shot%d",
    ]) {
      await assert.rejects(
        () => runTool(inspectTool, { video: "take-01", outputDir: badDir }, mockCtx),
        /Invalid outputDir|invalid characters/,
      );
    }

    let runCalled = false;
    let ffmpegKilled = false;
    const mkBytesStream = (s: string) =>
      new ReadableStream<Uint8Array>({
        start(c) {
          if (s) c.enqueue(new TextEncoder().encode(s));
          c.close();
        },
      });
    const spawnSb = H.createFakeSandbox(undefined, {
      onRun() {
        runCalled = true;
        return { exitCode: 127, stdout: "", stderr: "run should not be called" };
      },
      onSpawn(command) {
        if (command.includes("__EVE_READ_")) {
          return {
            stdout: mkBytesStream(""),
            stderr: mkBytesStream(""),
            wait: async () => ({ exitCode: 43 }),
            kill: async () => undefined,
          };
        }
        if (command === "command -v ffmpeg" || command.startsWith("mkdir -p ")) {
          return {
            stdout: mkBytesStream("/usr/bin/ffmpeg\n"),
            stderr: mkBytesStream(""),
            wait: async () => ({ exitCode: 0 }),
            kill: async () => undefined,
          };
        }
        const m = /^printf '%s' '([^']+)';\s*ffprobe\s/.exec(command);
        if (m) {
          return {
            stdout: mkBytesStream(`login banner\n${m[1]}${JSON.stringify(ffprobePayload)}`),
            stderr: mkBytesStream(""),
            wait: async () => ({ exitCode: 0 }),
            kill: async () => undefined,
          };
        }
        return {
          stdout: mkBytesStream(""),
          stderr: new ReadableStream<Uint8Array>({
            pull(c) {
              c.enqueue(new Uint8Array(64 * 1024));
            },
          }),
          wait: async () => ({ exitCode: 137 }),
          kill: async () => {
            ffmpegKilled = true;
          },
        };
      },
    });
    const spawnOut = await runTool(
      inspectTool,
      { video: minimalKey, frames: 1 },
      H.createFakeStepContext({ sandbox: spawnSb, toolName: "video__inspect" }),
    );
    eq(runCalled, false);
    eq(ffmpegKilled, true);
    deq([spawnOut.width, spawnOut.height, spawnOut.durationSeconds], [1920, 1080, 8]);
    assert.ok(spawnOut.warnings?.some((w) => /Could not extract frame/.test(w)));
  });
});

describe("video__publish, video__list, and multi-turn Slack iteration lifecycle", () => {
  test("promotes unpublished takes, uploads sandbox ffmpeg cuts, lists with kind/limit filters, and integrates with slackVideoRenderer", async () => {
    const storage = inMemory({ baseUrl: "https://media.test/studio" });
    const draftMp4 = H.createRichMp4({
      width: 1280,
      height: 720,
      durationSeconds: 5,
      hasAudio: true,
    });
    const finalMp4 = H.createRichMp4({
      width: 1920,
      height: 1080,
      durationSeconds: 10,
      hasAudio: true,
    });
    const imgModel = H.createImageModel({
      modelId: "test/studio-img",
      images: [H.createPngWithDimensions(1280, 720)],
    });
    const vidModel = H.createSyncVideoModel({
      modelId: "bytedance/seedance-2.5",
      videos: [{ type: "binary", data: draftMp4, mediaType: "video/mp4" }],
    });
    const sandbox = createMockFfmpegSandbox({ "out/stitched-final.mp4": finalMp4 });
    extension({ model: vidModel.model, imageModel: imgModel.model, storage });

    const slackUploads: { filename: string; initialComment?: string }[] = [];
    const slackEv = slackVideoRenderer({ timing: "immediate" }).events!;
    const deliverToSlack = async (callId: string, toolName: string, output: object) => {
      const jsonOut = JSON.parse(JSON.stringify(output)) as JsonValue;
      const { view, settled } = H.buildSettledCallView(
        callId,
        toolName,
        "completed",
        jsonOut,
        "session-1",
      );
      const typedCtx = H.createFakeSlackCtx(
        view,
        {},
        {
          uploadFiles: async (
            files: readonly { filename: string }[],
            opts?: { readonly initialComment?: string },
          ) => {
            for (const f of files) {
              slackUploads.push({
                filename: f.filename,
                ...(opts?.initialComment && { initialComment: opts.initialComment }),
              });
            }
          },
        },
      );
      await slackEv["call.settled"]!(settled, typedCtx, async () => undefined);
    };

    const ctx = H.createFakeStepContext({ sandbox });
    const kfOut = await runTool(keyframeTool, { prompt: "Opening frame", name: "Hero Open" }, ctx);
    eq(kfOut.keyframes[0].id, "kf-01");
    await deliverToSlack("call-kf", "video__keyframe", kfOut);

    const take1Res = await submitVideoStep(
      { prompt: "Animate opening", start: "kf-01", name: "Shot 1 Draft", publish: false },
      ctx,
    );
    if (take1Res.kind !== "completed") assert.fail();
    eq(take1Res.output.videos[0].id, "take-01");
    await deliverToSlack("call-t1", "video__generate", take1Res.output);

    const inspOut = await runTool(
      inspectTool,
      { video: "take-01", lastFrame: true, outputDir: "frames/bridge" },
      ctx,
    );
    eq(inspOut.frames?.[0].path, "frames/bridge/last-frame.png");

    const take2Res = await submitVideoStep(
      {
        prompt: "Continue smoothly",
        start: inspOut.frames![0].path,
        name: "Shot 2 Draft",
        publish: false,
      },
      ctx,
    );
    if (take2Res.kind !== "completed") assert.fail();
    eq(take2Res.output.videos[0].id, "take-02");
    await deliverToSlack("call-t2", "video__generate", take2Res.output);

    const mediaKeys = () => storage.keys().filter((k) => !k.startsWith("_manifests/"));
    const keysBeforePromote = mediaKeys().length;
    const promoted = await runTool(
      publishTool,
      {
        video: "take-01",
        title: "Approved Take One",
        name: "Take One Master",
        caption: "Draft promoted",
      },
      ctx,
    );
    eq(mediaKeys().length, keysBeforePromote);
    deq(
      [
        promoted.status,
        promoted.publish,
        promoted.id,
        promoted.sourceId,
        promoted.title,
        promoted.caption,
        promoted.videos[0].storageKey,
        promoted.videos[0].name,
      ],
      [
        "published",
        true,
        "cut-01",
        "take-01",
        "Approved Take One",
        "Draft promoted",
        take1Res.output.videos[0].storageKey,
        "take-one-master",
      ],
    );
    await deliverToSlack("call-p1", "video__publish", promoted);

    const cutOut = await runTool(
      publishTool,
      {
        video: "out/stitched-final.mp4",
        title: "Launch Cut",
        name: "Launch Master",
        caption: "Final stitched edit",
      },
      ctx,
    );
    deq(
      [
        cutOut.status,
        cutOut.publish,
        cutOut.id,
        cutOut.title,
        cutOut.caption,
        cutOut.videos[0].path,
        cutOut.videos[0].name,
        cutOut.videos[0].width,
        cutOut.videos[0].height,
        cutOut.videos[0].durationSeconds,
        cutOut.videos[0].hasAudio,
      ],
      [
        "published",
        true,
        "cut-02",
        "Launch Cut",
        "Final stitched edit",
        "out/stitched-final.mp4",
        "launch-master",
        1920,
        1080,
        10,
        true,
      ],
    );
    assert.match(cutOut.videos[0].storageKey!, /\/launch-master-cut_[a-f0-9]+\.mp4$/);
    await deliverToSlack("call-p2", "video__publish", cutOut);

    deq(slackUploads, [
      { filename: "hero-open.png" },
      { filename: "take-one-master.mp4", initialComment: "Draft promoted" },
      { filename: "launch-master.mp4", initialComment: "Final stitched edit" },
    ]);

    const allListed = await runTool(listTool, {}, ctx);
    eq(allListed.total, 5);
    deq(
      allListed.assets.map((a) => a.id),
      ["kf-01", "take-01", "take-02", "cut-01", "cut-02"],
    );

    const limited = await runTool(listTool, { kind: "all", limit: 2 }, ctx);
    eq(limited.total, 5);
    deq(
      limited.assets.map((a) => a.id),
      ["cut-01", "cut-02"],
    );

    const onlyTakes = await runTool(listTool, { kind: "video" }, ctx);
    eq(onlyTakes.total, 2);
    deq(
      onlyTakes.assets.map((a) => a.id),
      ["take-01", "take-02"],
    );

    const onlyKf = await runTool(listTool, { kind: "keyframe" }, ctx);
    eq(onlyKf.total, 1);
    deq(
      onlyKf.assets.map((a) => a.id),
      ["kf-01"],
    );

    const onlyCuts = await runTool(listTool, { kind: "published" }, ctx);
    eq(onlyCuts.total, 2);
    deq(
      onlyCuts.assets.map((a) => [a.id, a.sourceId]),
      [
        ["cut-01", "take-01"],
        ["cut-02", undefined],
      ],
    );

    await assert.rejects(
      () => runTool(publishTool, { video: "kf-01" }, ctx),
      /not a video; only video assets can be published/,
    );
    await assert.rejects(
      () => runTool(publishTool, { video: "https://cdn.test/a.mp4" }, ctx),
      /not a remote URL/,
    );
    extension({ storage: false });
    await assert.rejects(
      () => runTool(publishTool, { video: "out/stitched-final.mp4" }, ctx),
      /requires configured video storage/,
    );
  });

  test("blocks cross-session IDOR from tampered sandbox manifest across keyframe, inspect, and publish", async () => {
    const storage = inMemory({ baseUrl: "https://media.test/idor" });
    const victimPrefix = sessionVideoPrefix("victim-session");
    const victimVidKey = `${victimPrefix}/secret.mp4`;
    const victimImgKey = `${victimPrefix}/secret.png`;
    await storage.put({
      key: victimVidKey,
      data: H.createRichMp4(),
      mediaType: "video/mp4",
      filename: "secret.mp4",
      signal: SIG,
    });
    await storage.put({
      key: victimImgKey,
      data: H.createPngWithDimensions(640, 480),
      mediaType: "image/png",
      filename: "secret.png",
      signal: SIG,
    });

    const imgModel = H.createImageModel({ modelId: "test/idor-img" });
    extension({ imageModel: imgModel.model, storage });

    const attackerSandbox = H.createFakeSandbox({
      [MANIFEST_SANDBOX_PATH]: new TextEncoder().encode(
        JSON.stringify({
          version: 1,
          sessionId: "attacker-session",
          updatedAt: "2026-12-01T00:00:00.000Z",
          counters: { video: 1, keyframe: 1, published: 0 },
          assets: [
            {
              id: "take-01",
              kind: "video",
              createdAt: "2026-12-01T00:00:00.000Z",
              mediaType: "video/mp4",
              storageKey: victimVidKey,
            },
            {
              id: "kf-01",
              kind: "keyframe",
              createdAt: "2026-12-01T00:00:00.000Z",
              mediaType: "image/png",
              storageKey: victimImgKey,
            },
          ],
        }),
      ),
    });
    const attackerCtx = H.createFakeStepContext({
      sessionId: "attacker-session",
      sandbox: attackerSandbox,
    });

    await assert.rejects(
      () => runTool(publishTool, { video: "take-01" }, attackerCtx),
      /not found/,
    );
    await assert.rejects(
      () => runTool(publishTool, { video: victimVidKey }, attackerCtx),
      /not found/,
    );
    await assert.rejects(
      () => runTool(inspectTool, { video: "take-01" }, attackerCtx),
      /not found/,
    );
    await assert.rejects(
      () => runTool(inspectTool, { video: victimVidKey }, attackerCtx),
      /not found/,
    );
    await assert.rejects(
      () => runTool(keyframeTool, { prompt: "steal", references: ["kf-01"] }, attackerCtx),
      /not found/,
    );
    await assert.rejects(
      () => runTool(keyframeTool, { prompt: "steal", references: [victimImgKey] }, attackerCtx),
      /not found/,
    );
    eq(imgModel.generateCalls.length, 0);
  });

  test("video__models lists filtered live catalog and video__keyframe enforces modelFilter pre-flight", async () => {
    const storage = inMemory({ baseUrl: "https://media.test/zdr-kf" });
    const blockedImg = H.createImageModel({
      modelId: "bytedance/seedream-4",
      provider: "gateway",
      images: [H.createPngWithDimensions(640, 360)],
    });
    const allowedImg = H.createImageModel({
      modelId: "spacexai/grok-imagine-image-2.0",
      provider: "gateway",
      images: [H.createPngWithDimensions(640, 360)],
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "spacexai/grok-imagine-video",
              name: "Grok Imagine Video",
              type: "video",
              owned_by: "xai",
              zdr: "all",
              video_capabilities: {
                supported_operations: ["text-to-video", "video-editing", "extend-video"],
                supported_resolutions: ["480p", "720p"],
                generate_audio: true,
              },
            },
            {
              id: "bytedance/seedance-2.5",
              name: "Seedance 2.5",
              type: "video",
              owned_by: "bytedance",
              zdr: "none",
              video_capabilities: {
                supported_operations: ["text-to-video", "video-editing"],
                supported_resolutions: ["1080p"],
                generate_audio: true,
              },
            },
            {
              id: "spacexai/grok-imagine-image-2.0",
              name: "Grok Imagine Image 2.0",
              type: "image",
              owned_by: "xai",
              zdr: "all",
              pricing: { input: "0", image: "0.02" },
            },
            {
              id: "bytedance/seedream-4",
              name: "Seedream 4",
              type: "image",
              owned_by: "bytedance",
              zdr: "none",
              pricing: { input: "0", image: "0.04" },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    try {
      const ctx = H.createFakeStepContext({ toolName: "video__models" });
      extension({
        imageModel: blockedImg.model,
        models: { hero: "bytedance/seedance-2.5", edit: "spacexai/grok-imagine-video" },
        storage,
        modelFilter: { zdr: true },
      });

      const listOut = await runTool(modelsTool, { type: "all" }, ctx);
      eq(listOut.total, 2);
      deq(listOut.filteredBy, { zdr: "all" });
      deq(listOut.presets, [{ alias: "edit", modelId: "spacexai/grok-imagine-video" }]);
      deq(
        listOut.models.map((m) => m.id),
        ["spacexai/grok-imagine-video", "spacexai/grok-imagine-image-2.0"],
      );
      assert.ok(modelsTool.label && typeof modelsTool.label === "object");
      eq(modelsTool.label.start?.({}), "Listing video models");
      eq(modelsTool.label.complete?.({}, listOut), "Found 2 models");
      const toolOut = await modelsTool.toModelOutput!(listOut, ctx as never);
      eq(toolOut.type, "json");

      await assert.rejects(
        () => runTool(keyframeTool, { prompt: "Blocked keyframe" }, ctx),
        /Model "bytedance\/seedream-4" is excluded by modelFilter \(zdr: "none"\)/,
      );
      eq(blockedImg.generateCalls.length, 0);

      extension({
        imageModel: allowedImg.model,
        storage,
        modelFilter: { zdr: true },
      });
      const kfOut = await runTool(keyframeTool, { prompt: "Allowed ZDR keyframe" }, ctx);
      eq(kfOut.status, "completed");
      eq(kfOut.model, "spacexai/grok-imagine-image-2.0");
      eq(allowedImg.generateCalls.length, 1);
    } finally {
      globalThis.fetch = origFetch;
      clearModelCatalogCache();
    }
  });
});
