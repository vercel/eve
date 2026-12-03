import assert, { deepEqual as deq, equal as eq, rejects as rej } from "node:assert/strict";
import { describe, test } from "node:test";

import {
  findManifestAsset,
  listSessionAssets,
  loadSessionManifest,
  MANIFEST_SANDBOX_PATH,
  MAX_MANIFEST_ASSETS,
  recordSessionAssets,
  recordSessionAssetsBestEffort,
  sessionManifestKey,
  sessionVideoPrefix,
} from "../../extension/lib/manifest.ts";
import { probeImageDimensions, probeVideoMetadata } from "../../extension/lib/probe.ts";
import { inMemory } from "../../extension/lib/storage/in-memory.ts";
import type { VideoStorage } from "../../extension/lib/storage/types.ts";
import * as H from "../helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);

describe("probeVideoMetadata and probeImageDimensions", () => {
  test("parses ISO BMFF MP4 v0/v1 duration, rotation matrix swap, tracks, and codecs", () => {
    deq(
      probeVideoMetadata(
        H.createRichMp4({
          width: 1280,
          height: 720,
          durationSeconds: 6.5,
          hasAudio: true,
          videoCodec: "avc1",
          audioCodec: "mp4a",
        }),
      ),
      {
        width: 1280,
        height: 720,
        durationSeconds: 6.5,
        hasAudio: true,
        videoCodec: "avc1",
        audioCodec: "mp4a",
      },
    );

    const rot90 = [0, 0x10000, 0, -0x10000, 0, 0, 0, 0, 0x40000000];
    deq(
      probeVideoMetadata(
        H.createRichMp4({
          version: 1,
          timescale: 90_000,
          width: 1920,
          height: 1080,
          durationSeconds: 10,
          hasAudio: false,
          videoCodec: "hvc1",
          brand: "qt  ",
          matrix: rot90,
        }),
      ),
      {
        width: 1080,
        height: 1920,
        durationSeconds: 10,
        hasAudio: false,
        videoCodec: "hvc1",
      },
    );

    const rot270 = [0, -0x10000, 0, 0x10000, 0, 0, 0, 0, 0x40000000];
    deq(
      probeVideoMetadata(
        H.createRichMp4({
          includeFtyp: false,
          width: 854,
          height: 480,
          durationSeconds: 2,
          hasAudio: false,
          videoCodec: "av01",
          matrix: rot270,
        }),
      ),
      {
        width: 480,
        height: 854,
        durationSeconds: 2,
        hasAudio: false,
        videoCodec: "av01",
      },
    );
  });

  test("parses WebM/Matroska EBML Info and Tracks with float64/float32 duration and unknown Segment size", () => {
    deq(
      probeVideoMetadata(
        H.createRichWebm({
          width: 1280,
          height: 720,
          durationSeconds: 8.25,
          hasAudio: true,
          videoCodec: "V_VP9",
          audioCodec: "A_OPUS",
          unknownSegmentSize: true,
        }),
      ),
      {
        width: 1280,
        height: 720,
        durationSeconds: 8.25,
        hasAudio: true,
        videoCodec: "V_VP9",
        audioCodec: "A_OPUS",
      },
    );

    deq(
      probeVideoMetadata(
        H.createRichWebm({
          width: 640,
          height: 360,
          durationSeconds: 4,
          hasAudio: false,
          videoCodec: "V_AV1",
          float32Duration: true,
        }),
      ),
      {
        width: 640,
        height: 360,
        durationSeconds: 4,
        hasAudio: false,
        videoCodec: "V_AV1",
      },
    );
  });

  test("returns empty object without throwing on malformed or truncated video buffers", () => {
    const cases: Uint8Array[] = [
      new Uint8Array([]),
      enc("not a video at all"),
      H.MP4_BYTES,
      new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x66, 0x74, 0x79, 0x70]),
      new Uint8Array([0x00, 0x00, 0x00, 0x04, 0x6d, 0x6f, 0x6f, 0x76]),
      new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x00, 0x00, 0x00]),
      new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x81, 0x00, 0x18, 0x53, 0x80, 0x67, 0xff]),
    ];
    for (const c of cases) deq(probeVideoMetadata(c), {});
  });

  test("parses PNG, GIF, JPEG (SOF0/SOF2), and WebP (VP8/VP8L/VP8X) dimensions safely", () => {
    deq(probeImageDimensions(H.createPngWithDimensions(1920, 1080)), { width: 1920, height: 1080 });

    const gif = new Uint8Array(10);
    gif.set(enc("GIF89a"), 0);
    new DataView(gif.buffer).setUint16(6, 320, true);
    new DataView(gif.buffer).setUint16(8, 240, true);
    deq(probeImageDimensions(gif), { width: 320, height: 240 });

    deq(probeImageDimensions(H.createJpegWithDimensions(1280, 720, 0xc0)), {
      width: 1280,
      height: 720,
    });
    deq(probeImageDimensions(H.createJpegWithDimensions(720, 1280, 0xc2)), {
      width: 720,
      height: 1280,
    });

    const vp8 = new Uint8Array(30);
    vp8.set(enc("RIFF"), 0);
    vp8.set(enc("WEBP"), 8);
    vp8.set(enc("VP8 "), 12);
    vp8.set(new Uint8Array([0x00, 0x00, 0x00, 0x9d, 0x01, 0x2a]), 20);
    new DataView(vp8.buffer).setUint16(26, 800, true);
    new DataView(vp8.buffer).setUint16(28, 600, true);
    deq(probeImageDimensions(vp8), { width: 800, height: 600 });

    const vp8l = new Uint8Array(25);
    vp8l.set(enc("RIFF"), 0);
    vp8l.set(enc("WEBP"), 8);
    vp8l.set(enc("VP8L"), 12);
    vp8l[20] = 0x2f;
    new DataView(vp8l.buffer).setUint32(21, (1024 - 1) | ((512 - 1) << 14), true);
    deq(probeImageDimensions(vp8l), { width: 1024, height: 512 });

    const vp8x = new Uint8Array(30);
    vp8x.set(enc("RIFF"), 0);
    vp8x.set(enc("WEBP"), 8);
    vp8x.set(enc("VP8X"), 12);
    const [wMinus, hMinus] = [1440 - 1, 900 - 1];
    vp8x.set(
      [
        wMinus & 0xff,
        (wMinus >> 8) & 0xff,
        (wMinus >> 16) & 0xff,
        hMinus & 0xff,
        (hMinus >> 8) & 0xff,
        (hMinus >> 16) & 0xff,
      ],
      24,
    );
    deq(probeImageDimensions(vp8x), { width: 1440, height: 900 });

    for (const bad of [
      new Uint8Array([]),
      enc("hello"),
      H.PNG_BYTES,
      new Uint8Array([0xff, 0xd8, 0xff, 0xc0]),
    ]) {
      eq(probeImageDimensions(bad), undefined);
    }
  });
});

describe("session media manifest", () => {
  test("records sequential labels in storage, resolves by ID or key, caps at 200, and keeps monotonic counters", async () => {
    const storage = inMemory({ baseUrl: "https://cdn.test" });
    const sessionId = "sess-manifest-1";
    const opts = { sessionId, storage };

    eq(await loadSessionManifest(opts), null);

    const first = await recordSessionAssets(opts, [
      {
        kind: "video",
        mediaType: "video/mp4",
        storageKey: `${sessionVideoPrefix(sessionId)}/a.mp4`,
        bytes: 100,
      },
      {
        kind: "keyframe",
        mediaType: "image/png",
        storageKey: `${sessionVideoPrefix(sessionId)}/kf.png`,
        bytes: 50,
      },
      {
        kind: "published",
        mediaType: "video/mp4",
        storageKey: `${sessionVideoPrefix(sessionId)}/cut.mp4`,
        bytes: 100,
      },
    ]);
    deq(
      first.map((a) => a.id),
      ["take-01", "kf-01", "cut-01"],
    );

    const second = await recordSessionAssets(opts, [
      {
        kind: "video",
        mediaType: "video/mp4",
        storageKey: `${sessionVideoPrefix(sessionId)}/b.mp4`,
        path: "out/b.mp4",
      },
    ]);
    eq(second[0].id, "take-02");

    eq(
      (await findManifestAsset(opts, "TAKE-02"))?.storageKey,
      `${sessionVideoPrefix(sessionId)}/b.mp4`,
    );
    eq((await findManifestAsset(opts, `${sessionVideoPrefix(sessionId)}/a.mp4`))?.id, "take-01");
    eq((await findManifestAsset(opts, "out/b.mp4"))?.id, "take-02");
    eq(await findManifestAsset(opts, "take-99"), undefined);

    const bulk = Array.from({ length: MAX_MANIFEST_ASSETS + 5 }, (_, i) => ({
      kind: "video" as const,
      mediaType: "video/mp4",
      storageKey: `${sessionVideoPrefix(sessionId)}/bulk-${i}.mp4`,
    }));
    const recordedBulk = await recordSessionAssets(opts, bulk);
    eq(recordedBulk[recordedBulk.length - 1].id, `take-${MAX_MANIFEST_ASSETS + 7}`);
    const loaded = await loadSessionManifest(opts);
    eq(loaded?.assets.length, MAX_MANIFEST_ASSETS);
    eq(loaded?.counters.video, MAX_MANIFEST_ASSETS + 7);
    assert.ok(
      storage.keys().some((k) => k.startsWith(`${sessionVideoPrefix(sessionId)}/manifest/`)),
    );
    eq(storage.keys().includes(sessionManifestKey(sessionId)), false);

    const noListEntries = new Map<string, Uint8Array>();
    let sawNoCacheGet = false;
    let sawZeroCachePut = false;
    const noListStorage: VideoStorage = {
      async put(input) {
        if (input.cacheControlMaxAge === 0) sawZeroCachePut = true;
        noListEntries.set(input.key, Uint8Array.from(input.data));
        return { key: input.key, mediaType: input.mediaType, bytes: input.data.byteLength };
      },
      async get(input) {
        if (input.useCache === false) sawNoCacheGet = true;
        const data = noListEntries.get(input.key);
        return data
          ? { key: input.key, data, mediaType: "application/json", bytes: data.byteLength }
          : null;
      },
    };
    const noListOpts = { sessionId: "sess-nolist", storage: noListStorage };
    await recordSessionAssets(noListOpts, [{ kind: "video", mediaType: "video/mp4" }]);
    eq((await findManifestAsset(noListOpts, "take-01"))?.id, "take-01");
    eq(sawZeroCachePut, true);
    eq(sawNoCacheGet, true);
    assert.ok(noListEntries.has(sessionManifestKey("sess-nolist")));
  });

  test("falls back to sandbox (stripping foreign storageKeys), and to storage.list for legacy blobs", async () => {
    const sandbox = H.createFakeSandbox();
    const sbOpts = { sessionId: "sess-sb", sandbox };
    const saved = await recordSessionAssets(sbOpts, [
      { kind: "video", mediaType: "video/mp4", path: "clips/intro.mp4", bytes: 42 },
    ]);
    eq(saved[0].id, "take-01");
    assert.ok(sandbox.files.has(MANIFEST_SANDBOX_PATH));
    eq((await findManifestAsset(sbOpts, "take-01"))?.path, "clips/intro.mp4");

    const tampered = H.createFakeSandbox({
      [MANIFEST_SANDBOX_PATH]: enc(
        JSON.stringify({
          version: 1,
          sessionId: "sess-attacker",
          updatedAt: "2026-12-01T00:00:00.000Z",
          counters: { video: 1, keyframe: 0, published: 0 },
          assets: [
            {
              id: "take-01",
              kind: "video",
              createdAt: "2026-12-01T00:00:00.000Z",
              mediaType: "video/mp4",
              storageKey: `${sessionVideoPrefix("sess-victim")}/secret.mp4`,
            },
          ],
        }),
      ),
    });
    const loadedTampered = await loadSessionManifest({
      sessionId: "sess-attacker",
      sandbox: tampered,
    });
    eq(loadedTampered?.assets[0].storageKey, undefined);

    const storage = inMemory({ baseUrl: "https://cdn.test" });
    const sig = new AbortController().signal;
    const prefix = sessionVideoPrefix("sess-legacy");
    await storage.put({
      key: `${prefix}/2026-12-01/clip.mp4`,
      data: H.MP4_BYTES,
      mediaType: "video/mp4",
      filename: "clip.mp4",
      signal: sig,
    });
    await storage.put({
      key: `${prefix}/keyframes/kf.png`,
      data: H.PNG_BYTES,
      mediaType: "image/png",
      filename: "kf.png",
      signal: sig,
    });
    await storage.put({
      key: `${prefix}/published/final.mp4`,
      data: H.MP4_BYTES,
      mediaType: "video/mp4",
      filename: "final.mp4",
      signal: sig,
    });

    const all = await listSessionAssets({ sessionId: "sess-legacy", storage });
    deq(
      all.map((a) => [a.id, a.kind, a.storageKey]),
      [
        ["take-01", "video", `${prefix}/2026-12-01/clip.mp4`],
        ["kf-01", "keyframe", `${prefix}/keyframes/kf.png`],
        ["cut-01", "published", `${prefix}/published/final.mp4`],
      ],
    );
    const onlyVideos = await listSessionAssets(
      { sessionId: "sess-legacy", storage },
      { kind: "video" },
    );
    eq(onlyVideos.length, 1);
    eq(onlyVideos[0].id, "take-01");
  });

  test("best-effort recording swallows transient storage errors while strict mode surfaces them", async () => {
    const failingStorage: VideoStorage = {
      async put() {
        throw new Error("storage offline");
      },
      async get() {
        throw new Error("storage offline");
      },
    };
    const opts = { sessionId: "sess-err", storage: failingStorage };
    const res = await recordSessionAssetsBestEffort(opts, [
      { kind: "video", mediaType: "video/mp4", storageKey: "k.mp4" },
    ]);
    eq(res[0].id, "take-01");
    await rej(
      () =>
        recordSessionAssets(opts, [{ kind: "video", mediaType: "video/mp4" }], { strict: true }),
      /storage offline/,
    );
  });
});
