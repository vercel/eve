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
  sessionManifestEntriesPrefix,
  sessionManifestKey,
  sessionVideoPrefix,
} from "../../extension/lib/manifest.ts";
import { StreamLimitExceededError } from "../../extension/lib/media.ts";
import { probeImageDimensions, probeVideoMetadata } from "../../extension/lib/probe.ts";
import { readSandboxBounded, runBoundedSandboxCommand } from "../../extension/lib/shared.ts";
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
      storage
        .keys()
        .some((k) => k.startsWith(sessionManifestEntriesPrefix(sessionId)) && k.endsWith(".bin")),
    );
    eq(storage.keys().includes(sessionManifestKey(sessionId)), false);
    eq(
      storage.keys().some((k) => k.startsWith(sessionVideoPrefix(sessionId))),
      false,
    );

    const noListEntries = new Map<string, Uint8Array>();
    let sawNoCacheGet = false;
    let sawZeroCachePut = false;
    let sawNoRandomSuffixPut = false;
    const noListStorage: VideoStorage = {
      async put(input) {
        if (input.cacheControlMaxAge === 0) sawZeroCachePut = true;
        if (input.addRandomSuffix === false) sawNoRandomSuffixPut = true;
        noListEntries.set(input.key, Uint8Array.from(input.data));
        return { key: input.key, mediaType: input.mediaType, bytes: input.data.byteLength };
      },
      async get(input) {
        if (input.useCache === false) sawNoCacheGet = true;
        const data = noListEntries.get(input.key);
        return data
          ? { key: input.key, data, mediaType: "application/octet-stream", bytes: data.byteLength }
          : null;
      },
    };
    const noListOpts = { sessionId: "sess-nolist", storage: noListStorage };
    await recordSessionAssets(noListOpts, [{ kind: "video", mediaType: "video/mp4" }]);
    eq((await findManifestAsset(noListOpts, "take-01"))?.id, "take-01");
    eq(sawZeroCachePut, true);
    eq(sawNoRandomSuffixPut, true);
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
    eq(all.length, 3);
    const clipAsset = all.find((a) => a.storageKey === `${prefix}/2026-12-01/clip.mp4`);
    const kfAsset = all.find((a) => a.storageKey === `${prefix}/keyframes/kf.png`);
    const cutAsset = all.find((a) => a.storageKey === `${prefix}/published/final.mp4`);
    assert.ok(clipAsset && /^take-legacy-[a-f0-9]{8}$/.test(clipAsset.id));
    assert.ok(kfAsset && /^kf-legacy-[a-f0-9]{8}$/.test(kfAsset.id));
    assert.ok(cutAsset && /^cut-legacy-[a-f0-9]{8}$/.test(cutAsset.id));
    eq(clipAsset.kind, "video");
    eq(kfAsset.kind, "keyframe");
    eq(cutAsset.kind, "published");

    const onlyVideos = await listSessionAssets(
      { sessionId: "sess-legacy", storage },
      { kind: "video" },
    );
    eq(onlyVideos.length, 1);
    eq(onlyVideos[0].id, clipAsset.id);
    eq(
      (await findManifestAsset({ sessionId: "sess-legacy", storage }, clipAsset.id))?.storageKey,
      `${prefix}/2026-12-01/clip.mp4`,
    );
    eq(
      (await findManifestAsset({ sessionId: "sess-legacy", storage }, kfAsset.id.toUpperCase()))
        ?.storageKey,
      `${prefix}/keyframes/kf.png`,
    );
    eq(
      (await findManifestAsset({ sessionId: "sess-legacy", storage }, cutAsset.id))?.storageKey,
      `${prefix}/published/final.mp4`,
    );

    await storage.put({
      key: `${prefix}/2026-11-01/earlier.mp4`,
      data: H.MP4_BYTES,
      mediaType: "video/mp4",
      filename: "earlier.mp4",
      signal: sig,
    });
    const afterInsert = await listSessionAssets({ sessionId: "sess-legacy", storage });
    eq(afterInsert.length, 4);
    eq(afterInsert.find((a) => a.storageKey === `${prefix}/2026-12-01/clip.mp4`)?.id, clipAsset.id);
    eq(afterInsert.find((a) => a.storageKey === `${prefix}/keyframes/kf.png`)?.id, kfAsset.id);
    eq(afterInsert.find((a) => a.storageKey === `${prefix}/published/final.mp4`)?.id, cutAsset.id);
    eq(
      (await findManifestAsset({ sessionId: "sess-legacy", storage }, clipAsset.id))?.storageKey,
      `${prefix}/2026-12-01/clip.mp4`,
    );
  });

  test("pins snapshot vs append protocol so upgrading a storage adapter to support list never hides prior assets", async () => {
    const backing = inMemory({ baseUrl: "https://cdn.test" });
    const snapshotOnly: VideoStorage = {
      put: (input) => backing.put(input),
      get: (input) => backing.get(input),
    };
    const sessionId = "sess-upgrade-pinned";
    const prefix = sessionVideoPrefix(sessionId);

    await recordSessionAssets({ sessionId, storage: snapshotOnly }, [
      { kind: "video", mediaType: "video/mp4", storageKey: `${prefix}/first.mp4` },
    ]);
    const beforeUpgrade = await loadSessionManifest({ sessionId, storage: snapshotOnly });
    eq(beforeUpgrade?.protocol, "snapshot");
    deq(
      beforeUpgrade?.assets.map((a) => [a.id, a.storageKey]),
      [["take-01", `${prefix}/first.mp4`]],
    );

    const afterReadWithList = await loadSessionManifest({ sessionId, storage: backing });
    eq(afterReadWithList?.protocol, "snapshot");
    deq(
      afterReadWithList?.assets.map((a) => a.id),
      ["take-01"],
    );

    await recordSessionAssets({ sessionId, storage: backing }, [
      { kind: "video", mediaType: "video/mp4", storageKey: `${prefix}/second.mp4` },
    ]);
    const afterWriteWithList = await loadSessionManifest({ sessionId, storage: backing });
    eq(afterWriteWithList?.protocol, "snapshot");
    deq(
      afterWriteWithList?.assets.map((a) => [a.id, a.storageKey]),
      [
        ["take-01", `${prefix}/first.mp4`],
        ["take-02", `${prefix}/second.mp4`],
      ],
    );
    eq(
      backing.keys().some((k) => k.startsWith(sessionManifestEntriesPrefix(sessionId))),
      false,
    );
    assert.ok(backing.keys().includes(sessionManifestKey(sessionId)));

    const legacySnapshotSid = "sess-upgrade-unmarked-snapshot";
    const legacyPrefix = sessionVideoPrefix(legacySnapshotSid);
    await backing.put({
      key: sessionManifestKey(legacySnapshotSid),
      data: enc(
        JSON.stringify({
          version: 1,
          sessionId: legacySnapshotSid,
          updatedAt: "2026-12-01T00:00:00.000Z",
          counters: { video: 1, keyframe: 0, published: 0 },
          assets: [
            {
              id: "take-01",
              kind: "video",
              createdAt: "2026-12-01T00:00:00.000Z",
              mediaType: "video/mp4",
              storageKey: `${legacyPrefix}/prior.mp4`,
            },
          ],
        }),
      ),
      mediaType: "application/octet-stream",
      filename: "index.bin",
      addRandomSuffix: false,
      signal: new AbortController().signal,
    });
    const loadedUnmarked = await loadSessionManifest({
      sessionId: legacySnapshotSid,
      storage: backing,
    });
    eq(loadedUnmarked?.protocol, "snapshot");
    deq(
      loadedUnmarked?.assets.map((a) => a.id),
      ["take-01"],
    );
    await recordSessionAssets({ sessionId: legacySnapshotSid, storage: backing }, [
      { kind: "video", mediaType: "video/mp4", storageKey: `${legacyPrefix}/next.mp4` },
    ]);
    const afterUnmarkedWrite = await loadSessionManifest({
      sessionId: legacySnapshotSid,
      storage: backing,
    });
    eq(afterUnmarkedWrite?.protocol, "snapshot");
    deq(
      afterUnmarkedWrite?.assets.map((a) => [a.id, a.storageKey]),
      [
        ["take-01", `${legacyPrefix}/prior.mp4`],
        ["take-02", `${legacyPrefix}/next.mp4`],
      ],
    );
    eq(
      backing.keys().some((k) => k.startsWith(sessionManifestEntriesPrefix(legacySnapshotSid))),
      false,
    );

    const migratedSid = "sess-upgrade-already-appended";
    const migratedPrefix = sessionVideoPrefix(migratedSid);
    await backing.put({
      key: sessionManifestKey(migratedSid),
      data: enc(
        JSON.stringify({
          version: 1,
          sessionId: migratedSid,
          updatedAt: "2026-12-01T00:00:00.000Z",
          counters: { video: 1, keyframe: 0, published: 0 },
          assets: [
            {
              id: "take-01",
              kind: "video",
              createdAt: "2026-12-01T00:00:00.000Z",
              mediaType: "video/mp4",
              storageKey: `${migratedPrefix}/old-snapshot.mp4`,
            },
          ],
        }),
      ),
      mediaType: "application/octet-stream",
      filename: "index.bin",
      addRandomSuffix: false,
      signal: new AbortController().signal,
    });
    await backing.put({
      key: `${sessionManifestEntriesPrefix(migratedSid)}0001764633600000-000002-aaaa.bin`,
      data: enc(
        JSON.stringify({
          version: 1,
          sessionId: migratedSid,
          updatedAt: "2026-12-02T00:00:00.000Z",
          counters: { video: 2, keyframe: 0, published: 0 },
          assets: [
            {
              id: "take-02",
              kind: "video",
              createdAt: "2026-12-02T00:00:00.000Z",
              mediaType: "video/mp4",
              storageKey: `${migratedPrefix}/new-append.mp4`,
            },
          ],
        }),
      ),
      mediaType: "application/octet-stream",
      filename: "entry.bin",
      addRandomSuffix: false,
      signal: new AbortController().signal,
    });
    const loadedMigrated = await loadSessionManifest({ sessionId: migratedSid, storage: backing });
    eq(loadedMigrated?.protocol, "append");
    deq(
      loadedMigrated?.assets.map((a) => [a.id, a.storageKey]),
      [
        ["take-01", `${migratedPrefix}/old-snapshot.mp4`],
        ["take-02", `${migratedPrefix}/new-append.mp4`],
      ],
    );
    await recordSessionAssets({ sessionId: migratedSid, storage: backing }, [
      { kind: "video", mediaType: "video/mp4", storageKey: `${migratedPrefix}/third-append.mp4` },
    ]);
    const afterMigratedWrite = await loadSessionManifest({
      sessionId: migratedSid,
      storage: backing,
    });
    eq(afterMigratedWrite?.protocol, "append");
    deq(
      afterMigratedWrite?.assets.map((a) => a.id),
      ["take-01", "take-02", "take-03"],
    );

    const freshAppendSid = "sess-fresh-append";
    await recordSessionAssets({ sessionId: freshAppendSid, storage: backing }, [
      {
        kind: "video",
        mediaType: "video/mp4",
        storageKey: `${sessionVideoPrefix(freshAppendSid)}/a.mp4`,
      },
    ]);
    const loadedAppend = await loadSessionManifest({ sessionId: freshAppendSid, storage: backing });
    eq(loadedAppend?.protocol, "append");
    eq(backing.keys().includes(sessionManifestKey(freshAppendSid)), false);
  });

  test("encrypts storage manifests under _manifests/ without cleartext leaks, rejects tampering, and migrates legacy manifest.json", async () => {
    const storage = inMemory({ baseUrl: "https://cdn.test" });
    const sig = new AbortController().signal;
    const sessionId = "sess-confidential-99";
    const videoPrefix = sessionVideoPrefix(sessionId);
    const manifestKey = sessionManifestKey(sessionId);
    const entriesPrefix = sessionManifestEntriesPrefix(sessionId);
    assert.ok(manifestKey.startsWith("_manifests/") && manifestKey.endsWith("/index.bin"));
    assert.ok(entriesPrefix.startsWith("_manifests/") && entriesPrefix.endsWith("/entries/"));
    eq(manifestKey.startsWith(videoPrefix), false);
    eq(entriesPrefix.startsWith(videoPrefix), false);
    eq(manifestKey.includes(videoPrefix.slice("videos/".length)), false);

    await recordSessionAssets({ sessionId, storage }, [
      {
        kind: "video",
        mediaType: "video/mp4",
        storageKey: `${videoPrefix}/draft-secret.mp4`,
        url: "https://cdn.test/sibling-draft-url-secret.mp4",
        prompt: "confidential storyboard prompt text",
      },
    ]);

    const entryKeys = storage.keys().filter((k) => k.startsWith(entriesPrefix));
    eq(entryKeys.length, 1);
    const raw = (await storage.get({ key: entryKeys[0], signal: sig }))!.data;
    eq(Buffer.from(raw.subarray(0, 4)).toString("ascii"), "EVM1");
    const rawText = Buffer.from(raw).toString("latin1");
    eq(rawText.includes(sessionId), false);
    eq(rawText.includes("confidential storyboard prompt text"), false);
    eq(rawText.includes("sibling-draft-url-secret.mp4"), false);
    eq(rawText.includes("draft-secret.mp4"), false);

    const tampered = Uint8Array.from(raw);
    tampered[tampered.byteLength - 1] ^= 0xff;
    await storage.put({
      key: entryKeys[0],
      data: tampered,
      mediaType: "application/octet-stream",
      filename: "tampered.bin",
      signal: sig,
    });
    eq(await loadSessionManifest({ sessionId, storage }), null);

    const migrateSid = "sess-legacy-migrate";
    const legacyKey = `${sessionVideoPrefix(migrateSid)}/manifest.json`;
    await storage.put({
      key: legacyKey,
      data: enc(
        JSON.stringify({
          version: 1,
          sessionId: migrateSid,
          updatedAt: "2026-12-01T00:00:00.000Z",
          counters: { video: 1, keyframe: 0, published: 0 },
          assets: [
            {
              id: "take-01",
              kind: "video",
              createdAt: "2026-12-01T00:00:00.000Z",
              mediaType: "video/mp4",
              storageKey: `${sessionVideoPrefix(migrateSid)}/old.mp4`,
            },
          ],
        }),
      ),
      mediaType: "application/json",
      filename: "manifest.json",
      signal: sig,
    });
    const migrated = await loadSessionManifest({ sessionId: migrateSid, storage });
    eq(migrated?.assets[0].id, "take-01");
    await recordSessionAssets({ sessionId: migrateSid, storage }, [
      {
        kind: "video",
        mediaType: "video/mp4",
        storageKey: `${sessionVideoPrefix(migrateSid)}/new.mp4`,
      },
    ]);
    const afterMigrate = await loadSessionManifest({ sessionId: migrateSid, storage });
    deq(
      afterMigrate?.assets.map((a) => a.id),
      ["take-01", "take-02"],
    );
  });

  test("prunes oldest immutable entries above MAX_MANIFEST_ASSETS, preserves non-list history on get failure, and reads sandbox manifests boundedly", async () => {
    const storage = inMemory();
    const pruneSid = "sess-prune";
    const entriesPrefix = sessionManifestEntriesPrefix(pruneSid);
    for (let i = 0; i < MAX_MANIFEST_ASSETS + 5; i += 1) {
      await recordSessionAssets({ sessionId: pruneSid, storage }, [
        {
          kind: "video",
          mediaType: "video/mp4",
          storageKey: `${sessionVideoPrefix(pruneSid)}/clip-${i}.mp4`,
        },
      ]);
    }
    const remainingKeys = storage.keys().filter((k) => k.startsWith(entriesPrefix));
    eq(remainingKeys.length, MAX_MANIFEST_ASSETS);
    const prunedLoaded = await loadSessionManifest({ sessionId: pruneSid, storage });
    eq(prunedLoaded?.assets.length, MAX_MANIFEST_ASSETS);
    eq(prunedLoaded?.counters.video, MAX_MANIFEST_ASSETS + 5);
    eq(prunedLoaded?.assets[prunedLoaded.assets.length - 1].id, `take-${MAX_MANIFEST_ASSETS + 5}`);

    const map = new Map<string, Uint8Array>();
    let failGet = false;
    let putCalls = 0;
    const flakyNoList: VideoStorage = {
      async put(input) {
        putCalls += 1;
        map.set(input.key, Uint8Array.from(input.data));
        return { key: input.key, mediaType: input.mediaType, bytes: input.data.byteLength };
      },
      async get(input) {
        if (failGet) throw new Error("transient read outage");
        const data = map.get(input.key);
        return data
          ? { key: input.key, data, mediaType: "application/octet-stream", bytes: data.byteLength }
          : null;
      },
    };
    const flakyOpts = { sessionId: "sess-flaky", storage: flakyNoList };
    await recordSessionAssets(flakyOpts, [
      { kind: "video", mediaType: "video/mp4", storageKey: "k1.mp4" },
    ]);
    eq(putCalls, 1);
    failGet = true;
    await recordSessionAssetsBestEffort(flakyOpts, [
      { kind: "video", mediaType: "video/mp4", storageKey: "k2.mp4" },
    ]);
    eq(putCalls, 1);
    await rej(
      () =>
        recordSessionAssets(
          flakyOpts,
          [{ kind: "video", mediaType: "video/mp4", storageKey: "k3.mp4" }],
          { strict: true },
        ),
      /transient read outage/,
    );
    eq(putCalls, 1);
    failGet = false;
    const intact = await loadSessionManifest(flakyOpts);
    deq(
      intact?.assets.map((a) => a.storageKey),
      ["k1.mp4"],
    );

    let readBinaryCalled = false;
    const baseSb = H.createFakeSandbox();
    await recordSessionAssets({ sessionId: "sess-sb-bounded", sandbox: baseSb }, [
      { kind: "video", mediaType: "video/mp4", path: "ok.mp4" },
    ]);
    const guardedSb = {
      ...baseSb,
      readBinaryFile: async () => {
        readBinaryCalled = true;
        throw new Error("readBinaryFile must not be called");
      },
    };
    eq(
      (await loadSessionManifest({ sessionId: "sess-sb-bounded", sandbox: guardedSb }))?.assets[0]
        .path,
      "ok.mp4",
    );
    eq(readBinaryCalled, false);

    let pulledChunks = 0;
    const oversizedSb = {
      ...baseSb,
      readFile: async () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulledChunks += 1;
            controller.enqueue(new Uint8Array(256 * 1024));
          },
        }),
    };
    eq(await loadSessionManifest({ sessionId: "sess-sb-bounded", sandbox: oversizedSb }), null);
    assert.ok(pulledChunks <= 12);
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

describe("bounded sandbox streaming I/O via spawn", () => {
  const mkStream = (chunks: readonly Uint8Array[]) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) c.enqueue(ch);
        c.close();
      },
    });

  test("readSandboxBounded strips login preamble with split nonce, maps exit 43/44, and kills process on overflow", async () => {
    const sig = new AbortController().signal;
    const allBytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const wrappedB64 = Buffer.from(allBytes)
      .toString("base64")
      .replace(/(.{76})/g, "$1\n");
    const normalSb = H.createFakeSandbox(undefined, {
      onSpawn(command) {
        const m = /'(__EVE_READ_[a-f0-9]+__)'/.exec(command);
        assert.ok(m);
        const nonce = m[1];
        const half = Math.floor(nonce.length / 2);
        return {
          stdout: mkStream([
            enc(`Welcome to bash!\n${nonce.slice(0, half)}`),
            enc(`${nonce.slice(half)}${wrappedB64}`),
          ]),
          stderr: mkStream([]),
          wait: async () => ({ exitCode: 0 }),
          kill: async () => undefined,
        };
      },
    });
    deq(await readSandboxBounded(normalSb, "frame.png", 1024, sig), allBytes);

    const missingSb = H.createFakeSandbox(undefined, {
      onSpawn() {
        return {
          stdout: mkStream([enc("Welcome!\n")]),
          stderr: mkStream([]),
          wait: async () => ({ exitCode: 43 }),
          kill: async () => undefined,
        };
      },
    });
    eq(await readSandboxBounded(missingSb, "missing.png", 1024, sig), null);

    const nonFileSb = H.createFakeSandbox(undefined, {
      onSpawn() {
        return {
          stdout: mkStream([]),
          stderr: mkStream([]),
          wait: async () => ({ exitCode: 44 }),
          kill: async () => undefined,
        };
      },
    });
    await rej(() => readSandboxBounded(nonFileSb, "/dev/zero", 1024, sig), /not a regular file/);

    let killed = false;
    let pulled = 0;
    const overflowSb = H.createFakeSandbox(undefined, {
      onSpawn(command) {
        const nonce = /'(__EVE_READ_[a-f0-9]+__)'/.exec(command)![1];
        let sentNonce = false;
        return {
          stdout: new ReadableStream<Uint8Array>({
            pull(c) {
              if (!sentNonce) {
                sentNonce = true;
                c.enqueue(enc(nonce));
                return;
              }
              pulled += 1;
              c.enqueue(enc("A".repeat(1024)));
            },
          }),
          stderr: mkStream([]),
          wait: async () => ({ exitCode: 137 }),
          kill: async () => {
            killed = true;
          },
        };
      },
    });
    await rej(
      () => readSandboxBounded(overflowSb, "huge.mp4", 2048, sig),
      (err) => err instanceof StreamLimitExceededError,
    );
    eq(killed, true);
    assert.ok(pulled <= 4);

    let preambleKilled = false;
    const noisyPreambleSb = H.createFakeSandbox(undefined, {
      onSpawn() {
        return {
          stdout: new ReadableStream<Uint8Array>({
            pull(c) {
              c.enqueue(new Uint8Array(16 * 1024));
            },
          }),
          stderr: mkStream([]),
          wait: async () => ({ exitCode: 137 }),
          kill: async () => {
            preambleKilled = true;
          },
        };
      },
    });
    await rej(
      () => readSandboxBounded(noisyPreambleSb, "small.txt", 1024, sig),
      (err) => err instanceof StreamLimitExceededError,
    );
    eq(preambleKilled, true);
  });

  test("runBoundedSandboxCommand strips preamble before marker and kills process on shared stdout+stderr overflow", async () => {
    const sig = new AbortController().signal;
    const marker = "__EVE_MARK_1234__";
    const okSb = H.createFakeSandbox(undefined, {
      onSpawn() {
        return {
          stdout: mkStream([enc(`login motd\n${marker}{"ok":`), enc("true}")]),
          stderr: mkStream([enc("warn")]),
          wait: async () => ({ exitCode: 0 }),
          kill: async () => undefined,
        };
      },
    });
    deq(await runBoundedSandboxCommand(okSb, { command: "probe", signal: sig, marker }), {
      exitCode: 0,
      stdout: '{"ok":true}',
      stderr: "warn",
    });

    let sharedKilled = false;
    const sharedOverflowSb = H.createFakeSandbox(undefined, {
      onSpawn() {
        return {
          stdout: mkStream([new Uint8Array(600)]),
          stderr: mkStream([new Uint8Array(600)]),
          wait: async () => ({ exitCode: 137 }),
          kill: async () => {
            sharedKilled = true;
          },
        };
      },
    });
    await rej(
      () =>
        runBoundedSandboxCommand(sharedOverflowSb, {
          command: "spam",
          signal: sig,
          maxBytes: 1024,
        }),
      (err) => err instanceof StreamLimitExceededError,
    );
    eq(sharedKilled, true);

    let infKilled = false;
    let infPulls = 0;
    const infSb = H.createFakeSandbox(undefined, {
      onSpawn() {
        return {
          stdout: new ReadableStream<Uint8Array>({
            pull(c) {
              infPulls += 1;
              c.enqueue(new Uint8Array(1024));
            },
          }),
          stderr: mkStream([]),
          wait: async () => ({ exitCode: 137 }),
          kill: async () => {
            infKilled = true;
          },
        };
      },
    });
    await rej(
      () =>
        runBoundedSandboxCommand(infSb, {
          command: "yes",
          signal: sig,
          maxBytes: 2048,
        }),
      (err) => err instanceof StreamLimitExceededError,
    );
    eq(infKilled, true);
    assert.ok(infPulls <= 4);
  });
});
