import assert, {
  deepEqual as deq,
  equal as eq,
  rejects as rej,
  throws as thr,
} from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, test } from "node:test";

import * as M from "../../extension/lib/media.ts";
import * as Mod from "../../extension/lib/model.ts";
import { resolveConfiguredStorage } from "../../extension/lib/storage/default.ts";
import { inMemory } from "../../extension/lib/storage/in-memory.ts";
import { normalizeStorageKey } from "../../extension/lib/storage/key.ts";
import { verifyGatewayWebhookSignature } from "../../extension/lib/webhook.ts";
import * as H from "../helpers.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const ftyp = (br: string, compat: readonly string[] = []) => {
  const size = 16 + compat.length * 4;
  const b = new Uint8Array(size);
  new DataView(b.buffer).setUint32(0, size, false);
  b.set(enc(`ftyp${br}`), 4);
  for (let i = 0; i < compat.length; i += 1) b.set(enc(compat[i]), 16 + i * 4);
  return b;
};
const sign = (sec: string, ts: number, body: string | Uint8Array) => {
  const h = createHmac("sha256", sec).update(`${ts}.`, "utf8");
  return (typeof body === "string" ? h.update(body, "utf8") : h.update(body)).digest("hex");
};
const pubDns: M.DnsLookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
const safe = (u: string, lookup = pubDns) => M.assertSafePublicUrl(u, { lookup });
const dl = (url: string, opts: Partial<Parameters<typeof M.downloadVideoBytes>[1]>) =>
  M.downloadVideoBytes(url, {
    maxBytes: 1024,
    signal: new AbortController().signal,
    lookup: pubDns,
    ...opts,
  });
const failDl = (u: string, o: Parameters<typeof dl>[1], re: RegExp | ((e: unknown) => boolean)) =>
  rej(() => dl(u, o), re);
const mockRes =
  (body: BodyInit | null, status = 200, headers?: Record<string, string>) =>
  async () =>
    new Response(body, { status, headers });

describe("media helpers and SSRF protection", () => {
  test("detectMediaType, MIME/path helpers, aspectRatio, resolution, videoPath, and isUrlLike", () => {
    const okMagic: [Uint8Array, string][] = [
      [H.PNG_BYTES, "image/png"],
      [H.JPEG_BYTES, "image/jpeg"],
      [H.WEBP_BYTES, "image/webp"],
      [H.GIF_BYTES, "image/gif"],
      [enc("GIF87a\x01\x00"), "image/gif"],
      [H.MP4_BYTES, "video/mp4"],
      [H.MOV_BYTES, "video/quicktime"],
      [H.WEBM_BYTES, "video/webm"],
      [H.MP3_BYTES, "audio/mpeg"],
      [new Uint8Array([0xff, 0xfb, 0x90, 0x00]), "audio/mpeg"],
      [H.WAV_BYTES, "audio/wav"],
      [enc("OggS\x00\x02\x00\x00"), "audio/ogg"],
      [enc("fLaC\x00\x00\x00\x22"), "audio/flac"],
      [ftyp("M4A "), "audio/mp4"],
      [ftyp("M4B "), "audio/mp4"],
      [ftyp("avif"), "image/avif"],
      [ftyp("avis"), "image/avif"],
      [ftyp("mif1", ["miaf", "avif"]), "image/avif"],
      [ftyp("heic"), "image/heic"],
      [ftyp("heix"), "image/heic"],
      [ftyp("mif1", ["heic"]), "image/heic"],
      [ftyp("mif1"), "image/heic"],
    ];
    for (const [b, exp] of okMagic) eq(M.detectMediaType(b), exp);
    for (const b of [new Uint8Array([]), enc("hi"), H.PNG_BYTES.slice(0, 4)])
      eq(M.detectMediaType(b), undefined);
    eq(M.mediaTypeForPath("a\\b\\clip.MP4"), "video/mp4");
    eq(M.mediaTypeForPath("dir/.hidden"), undefined);
    eq(M.mediaTypeForPath("photo.avif"), "image/avif");
    eq(M.mediaTypeForPath("photo.heic"), "image/heic");
    eq(M.mediaTypeForPath("photo.heif"), "image/heif");
    eq(M.mediaTypeForPath("track.aac"), "audio/aac");
    eq(M.mediaTypeFromUrl("https://a.test/clip.MP4?s=1"), "video/mp4");
    eq(M.mediaTypeFromUrl("https://a.test/no-ext"), undefined);
    eq(M.extensionForMediaType('VIDEO/WEBM; codecs="vp9"'), ".webm");
    eq(M.extensionForMediaType("video/x-matroska"), ".mp4");
    eq(M.extensionForMediaType("application/octet-stream"), ".bin");
    const kinds = ["image/png", "VIDEO/MP4; codecs=avc1", "audio/wav", "application/pdf"];
    deq(kinds.map(M.mediaKind), ["image", "video", "audio", "other"]);
    deq([" 9:16 ", "auto", "ADAPTIVE"].map(M.normalizeAspectRatio), [
      "9:16",
      "adaptive",
      "adaptive",
    ]);
    for (const bad of ["", "0:9", "16:0", "-16:9", "16/9", "wide"])
      thr(() => M.normalizeAspectRatio(bad), /Invalid aspectRatio/);
    const resRows =
      "480p|9:16||480x864 480p|16:9||864x480 720p|||1280x720 720p||portrait|720x1280 720p||square|720x720 720p|adaptive|landscape|1280x720 720p|adaptive|portrait|720x1280 720p|adaptive|square|720x720 720p|1:1||720x720 720p|4:3||960x720 720p|3:4||720x960 720p|21:9||1680x720 720p|3:2||1080x720 1080p|16:9||1920x1080 1080p|4:3||1440x1080 4K|9:16||2160x3840 2160p|1:1||2160x2160 1280X720|9:16|portrait|1280x720";
    for (const row of resRows.split(" ")) {
      const [v, r, o, exp] = row.split("|");
      const ratio = (r || undefined) as `${number}:${number}` | "adaptive" | undefined;
      const orient = (o || undefined) as "landscape" | "portrait" | "square" | undefined;
      eq(M.normalizeResolution(v, ratio, orient), exp, row);
    }
    for (const bad of ["", "0x720", "720", "hd"])
      thr(() => M.normalizeResolution(bad), /Invalid resolution/);
    eq(M.sanitizeMediaName("Scene 1: Intro Shot.mp4"), "scene-1-intro-shot");
    eq(M.sanitizeMediaName("  Café Opening #2.MOV "), "cafe-opening-2");
    eq(M.sanitizeMediaName("../evil\x00/clip.webm"), "evil-clip");
    eq(M.sanitizeMediaName("a".repeat(80)), "a".repeat(64));
    eq(M.sanitizeMediaName(`${"a".repeat(63)}-bb`), "a".repeat(63));
    for (const empty of ["", "   ", "...", "---", "\x00\x1f", ".mp4"])
      eq(M.sanitizeMediaName(empty), undefined);
    eq(M.orientationFromDimensions({ width: 1280, height: 720 }), "landscape");
    eq(M.orientationFromDimensions({ width: 720, height: 1280 }), "portrait");
    eq(M.orientationFromDimensions({ width: 720, height: 720 }), "square");
    eq(M.orientationFromDimensions(undefined), undefined);
    eq(M.orientationFromDimensions({ width: 0, height: 720 }), undefined);
    eq(M.videoPath("clip.mp4", 0), "clip.mp4");
    eq(M.videoPath("v/n.v1/clip.mp4", 2), "v/n.v1/clip-2.mp4");
    eq(M.videoPath("v/dir.name/clip", 1), "v/dir.name/clip-1");
    eq(M.videoPath("v\\.clip", 1), "v\\.clip-1");
    const urls =
      "https://a.test/x http://a.test/x ftp://a.test/x file:///a data:image/png;base64,AA==";
    for (const u of urls.split(" ")) eq(M.isUrlLike(u), true, u);
    for (const p of ["C:\\clip.png", "C:/clip.png", "frames/a.png", "/ws/a.png"])
      eq(M.isUrlLike(p), false, p);
  });

  test("assertSafePublicUrl blocks unsafe schemes, local hosts, private IPv4/IPv6 ranges, and private DNS", async () => {
    const blocked =
      "not-a-url http://a.test/v ftp://a.test/v https://u:p@a.test/v https://localhost/v https://a.localhost/v https://a.local/v https://metadata.google.internal/v https://127.0.0.1/v https://2130706433/v https://0x7f000001/v https://0177.0.0.1/v https://10.0.0.5/v https://100.64.0.1/v https://172.16.0.1/v https://192.168.1.10/v https://169.254.169.254/v https://[::1]/v https://[fc00::1]/v https://[fe80::1]/v https://[::ffff:127.0.0.1]/v https://[::ffff:a9fe:a9fe]/v https://[::ffff:0:127.0.0.1]/v https://[2001:db8::1]/v https://[2001::1]/v https://[2002:7f00:1::1]/v";
    for (const u of blocked.split(" ")) await rej(() => safe(u), u);
    const mixDns: M.DnsLookupFn = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.2", family: 4 },
    ];
    await rej(() => safe("https://a.test/v", mixDns), /private or reserved IP/);
    await rej(() => safe("https://a.test/v", async () => []), /Could not resolve/);
    const okUrls =
      "https://a.test/c.mp4 https://93.184.216.34/c.mp4 https://[2606:2800:220:1:248:1893:25c8:1946]/c.mp4 https://[::ffff:93.184.216.34]/c.mp4";
    for (const ok of okUrls.split(" ")) eq((await safe(ok)).pathname, "/c.mp4");
  });

  test("downloadVideoBytes validates redirects, size caps, HTTP statusCode, pinned DNS, and mid-stream aborts", async () => {
    const seen: string[] = [];
    const ok = await dl("https://a.test/s", {
      fetch: async (input, init) => {
        eq(init?.redirect, "manual");
        seen.push(String(input));
        return String(input).endsWith("/s")
          ? new Response(null, { status: 302, headers: { location: "/f.mp4" } })
          : new Response(H.MP4_BYTES, { headers: { "content-type": 'video/mp4; codecs="avc1"' } });
      },
    });
    deq(seen, ["https://a.test/s", "https://a.test/f.mp4"]);
    deq([ok.mediaType, ok.data], ["video/mp4", H.MP4_BYTES]);

    await failDl(
      "https://a.test/r",
      { fetch: mockRes(null, 302, { location: "https://[::1" }) },
      /Invalid redirect Location/,
    );
    let hops = 0;
    const loop = async () =>
      new Response(null, { status: 302, headers: { location: `https://a.test/h${++hops}` } });
    await failDl("https://a.test/h0", { fetch: loop }, /Too many redirects/);
    eq(hops, 6);

    await failDl(
      "https://a.test/b",
      { maxBytes: 100, fetch: mockRes(new Uint8Array(8), 200, { "content-length": "500" }) },
      /Content-Length: 500/,
    );
    let chunks = 0;
    const bigStream = async () =>
      new Response(
        new ReadableStream({
          pull: (c) => void (c.enqueue(new Uint8Array(40)), ++chunks >= 10 && c.close()),
        }),
      );
    await failDl(
      "https://a.test/s",
      { maxBytes: 100, fetch: bigStream },
      /exceeds maximum allowed size of 100/,
    );
    assert.ok(chunks < 10);

    await failDl(
      "https://a.test/e",
      { fetch: mockRes("down", 503) },
      (e) => e instanceof Error && Reflect.get(e, "statusCode") === 503,
    );

    let rebinds = 0;
    const rebind: M.DnsLookupFn = async () => (
      rebinds++,
      [{ address: "169.254.169.254", family: 4 }]
    );
    const noFetch = { maxBytes: 1024, signal: new AbortController().signal, lookup: rebind };
    await rej(
      () => M.downloadVideoBytes("https://rebind.test/c.mp4", noFetch),
      /private or reserved IP/,
    );
    eq(rebinds, 1);

    const ctrl = new AbortController();
    const stall = async () =>
      new Response(
        new ReadableStream({
          start(sc) {
            sc.enqueue(new Uint8Array([1, 2, 3, 4]));
            queueMicrotask(() => ctrl.abort(new DOMException("Timed out", "TimeoutError")));
          },
        }),
      );
    await failDl(
      "https://a.test/st",
      { signal: ctrl.signal, fetch: stall },
      (e) => e instanceof Error && e.name === "TimeoutError",
    );
  });
});

describe("model resolution, webhook verification, and in-memory storage", () => {
  test("default model, custom models, AI_SDK_DEFAULT_PROVIDER, gateway options, and resolveJobModel", () => {
    const rc = Mod.resolveConfiguredModel;
    const fast = H.createAsyncVideoModel({ modelId: "p/fast", specificationVersion: "v3" }).model;
    const cinema = H.createSyncVideoModel({ modelId: "p/cinema" }).model;
    deq([Mod.isVideoModelLike(fast), Mod.isVideoModelLike(cinema)], [true, true]);
    const badModels = [
      null,
      "s",
      {},
      { specificationVersion: "v2", provider: "p", modelId: "m", doGenerate: async () => ({}) },
      { specificationVersion: "v4", provider: "p", modelId: "m", doStart: async () => ({}) },
    ];
    for (const bad of badModels) eq(Mod.isVideoModelLike(bad), false);

    eq(Mod.DEFAULT_VIDEO_MODEL, "spacexai/grok-imagine-video");
    eq(rc({}).modelId, "spacexai/grok-imagine-video");
    assert.match(Mod.formatConfiguredModelGuidance({}), /480p or 720p only.*1–15s.*1–10s/);
    assert.match(
      Mod.formatConfiguredModelGuidance({
        model: "bytedance/seedance-2.5",
        defaults: { duration: 6, resolution: "1080p", aspectRatio: "16:9", audio: true },
        limits: { maxDurationSeconds: 12, maxVideosPerCall: 2 },
      }),
      /bytedance\/seedance-2\.5[\s\S]*480p, 720p, or 1080p[\s\S]*duration=6s, aspectRatio=16:9, resolution=1080p, audio=true[\s\S]*max duration 12s, max 2 video\(s\) per call/,
    );
    assert.match(
      Mod.formatConfiguredModelGuidance({ model: "google/veo-3.1-generate-001" }),
      /4, 6, or 8s only.*up to 3 JPG\/PNG image `references`/,
    );
    assert.match(
      Mod.formatConfiguredModelGuidance({ model: "acme/custom-video" }),
      /Active model: `acme\/custom-video`\./,
    );
    eq(rc({ model: fast }).model, fast);
    eq(Mod.resolveJobModel({ model: fast }, "p/fast").model, fast);
    thr(() => rc({ model: "   " }), /non-empty string/);
    thr(() => Mod.resolveJobModel({}, "   "), /non-empty string/);

    const k = "AI_SDK_DEFAULT_PROVIDER";
    const prev = Reflect.get(globalThis, k);
    const reqs: string[] = [];
    try {
      Reflect.set(globalThis, k, { videoModel: (id: string) => (reqs.push(id), fast) });
      eq(rc({ model: "acme/v1" }).model, fast);
      eq(Mod.resolveJobModel({}, "acme/job").model, fast);
      eq(Mod.resolveJobModel({ model: cinema }, "acme/inflight").model, fast);
      deq(reqs, ["acme/v1", "acme/job", "acme/inflight"]);
      const gwOpts = { apiKey: "k", baseURL: "https://gw.test/v1", headers: { "x-t": "1" } };
      const gw = rc({ model: "acme/v2", gateway: gwOpts });
      eq(gw.modelId, "acme/v2");
      assert.notEqual(gw.model, fast);
      Reflect.set(globalThis, k, { videoModel: () => ({ invalid: true }) });
      thr(() => rc({ model: "acme/bad" }), /invalid video model/);
    } finally {
      if (prev === undefined) Reflect.deleteProperty(globalThis, k);
      else Reflect.set(globalThis, k, prev);
    }
  });

  test("resolveVideoModelForCall, resolveJobModel with models, describeRequestedModel, and multi-model guidance", () => {
    const draft = H.createAsyncVideoModel({ modelId: "p/draft" }).model;
    const hero = H.createSyncVideoModel({ modelId: "p/hero" }).model;
    const polish = H.createAsyncVideoModel({ modelId: "p/polish" }).model;

    const arrayCfg = { model: draft, models: [hero, "bytedance/seedance-2.5"] };
    eq(Mod.resolveVideoModelForCall(arrayCfg).model, draft);
    eq(Mod.resolveVideoModelForCall(arrayCfg, "p/draft").model, draft);
    eq(Mod.resolveVideoModelForCall(arrayCfg, "p/hero").model, hero);
    eq(
      Mod.resolveVideoModelForCall(arrayCfg, "bytedance/seedance-2.5").modelId,
      "bytedance/seedance-2.5",
    );
    thr(() => Mod.resolveVideoModelForCall(arrayCfg, "   "), /non-empty string/);
    eq(
      Mod.resolveVideoModelForCall(arrayCfg, "google/veo-3.1-generate-001").modelId,
      "google/veo-3.1-generate-001",
    );

    const presetCfg = {
      model: draft,
      models: {
        draft,
        hero,
        upscale: "topaz/proteus",
      },
    };
    eq(Mod.resolveVideoModelForCall(presetCfg, "draft").model, draft);
    eq(Mod.resolveVideoModelForCall(presetCfg, "hero").model, hero);
    eq(Mod.resolveVideoModelForCall(presetCfg, "p/hero").model, hero);
    eq(Mod.resolveVideoModelForCall(presetCfg, "upscale").modelId, "topaz/proteus");
    eq(Mod.resolveVideoModelForCall(presetCfg, "topaz/proteus").modelId, "topaz/proteus");
    eq(Mod.resolveVideoModelForCall(presetCfg, "minimax/minimax-h3").modelId, "minimax/minimax-h3");

    eq(Mod.resolveJobModel(arrayCfg, "p/hero").model, hero);
    eq(Mod.resolveJobModel({ models: { hero, polish } }, "p/polish").model, polish);
    eq(Mod.resolveJobModel({ models: ["p/hero", hero] }, "p/hero").model, hero);

    eq(Mod.describeRequestedModel(presetCfg), "p/draft");
    eq(Mod.describeRequestedModel(presetCfg, "  "), "p/draft");
    eq(Mod.describeRequestedModel(presetCfg, "hero"), "p/hero");
    eq(Mod.describeRequestedModel(presetCfg, "upscale"), "topaz/proteus");
    eq(Mod.describeRequestedModel(presetCfg, "p/hero"), "p/hero");
    eq(Mod.describeRequestedModel(presetCfg, "other/model"), "other/model");

    const presetGuidance = Mod.formatConfiguredModelGuidance({
      model: "spacexai/grok-imagine-video-1.5-lite",
      models: {
        hero: "bytedance/seedance-2.5",
        edit: "spacexai/grok-imagine-video",
        upscale: "topaz/proteus",
      },
      imageModel: "google/imagen-4",
    });
    assert.match(presetGuidance, /Active model: `spacexai\/grok-imagine-video-1\.5-lite`\./);
    assert.match(presetGuidance, /Text-to-video and `start` image-to-video only/);
    assert.match(presetGuidance, /Available models \/ presets \(select with `model`\):/);
    assert.match(presetGuidance, /`hero` \(`bytedance\/seedance-2\.5`\):.*480p, 720p, or 1080p/);
    assert.match(presetGuidance, /`edit` \(`spacexai\/grok-imagine-video`\):/);
    assert.match(presetGuidance, /`upscale` \(`topaz\/proteus`\):.*upscaling/);
    assert.match(presetGuidance, /Active `keyframe` image model: `google\/imagen-4`\./);

    const dedupArrayGuidance = Mod.formatConfiguredModelGuidance({
      model: "spacexai/grok-imagine-video",
      models: ["spacexai/grok-imagine-video", "google/veo-3.1-lite"],
      imageModel: false,
    });
    assert.doesNotMatch(dedupArrayGuidance, /  - `spacexai\/grok-imagine-video`/);
    assert.match(dedupArrayGuidance, /  - `google\/veo-3\.1-lite`:.*Text-to-video only/);
    assert.match(
      dedupArrayGuidance,
      /Keyframe image generation \(`keyframe` tool\) is disabled \(`imageModel: false`\)\./,
    );

    const customImage = H.createImageModel({ modelId: "acme/studio-img" }).model;
    assert.match(
      Mod.formatConfiguredModelGuidance({ imageModel: customImage }),
      /Active `keyframe` image model: `acme\/studio-img`\.[\s\S]*Call `models` to discover additional video and keyframe image models/,
    );

    assert.match(
      Mod.formatConfiguredModelGuidance({ modelFilter: { zdr: true } }),
      /Active modelFilter: zdr=all \(call `models` to list permitted video and image models\)\./,
    );
    assert.match(
      Mod.formatConfiguredModelGuidance({
        modelFilter: { providers: ["google"], excludeProviders: ["bytedance"] },
      }),
      /Active modelFilter: providers=google, excludeProviders=bytedance/,
    );
    assert.match(
      Mod.formatConfiguredModelGuidance({ modelFilter: (m) => m.zdr === "all" }),
      /Active modelFilter: customFilter=true/,
    );
    assert.match(
      Mod.formatConfiguredModelGuidance({ model: "google/veo-3.1-generate-001" }),
      /extend: true.*veo-3\.1-generate-001/,
    );
  });

  test("verifyGatewayWebhookSignature covers valid/rotated signatures, replay window, tampering, and malformed headers", () => {
    const [sec, now, body] = ["whsec_k", 1_700_000_000, '{"event":"video.completed"}'];
    const [sig, old] = [sign(sec, now, body), sign("whsec_old", now, body)];
    const chk = (h: string, b: string | Uint8Array = body, s = sec, maxAge?: number) =>
      verifyGatewayWebhookSignature(h, b, s, {
        nowSeconds: now,
        ...(maxAge !== undefined && { maxAgeSeconds: maxAge }),
      });

    eq(chk(`t=${now},v1=${sig}`), true);
    eq(chk(`t=${now},v1=${sig.toUpperCase()}`, enc(body)), true);
    eq(chk(`t=${now},v1=${old},v1=${sig}`), true);
    eq(chk(`t=${now - 300},v1=${sign(sec, now - 300, body)}`), true);
    eq(chk(`t=${now},v1=${sig}`, `${body} `), false);
    eq(chk(`t=${now},v1=${sig}`, body, "wrong"), false);
    eq(chk(`t=${now},v1=${sig}`, body, ""), false);
    eq(chk(`t=${now - 301},v1=${sign(sec, now - 301, body)}`), false);
    eq(chk(`t=${now + 301},v1=${sign(sec, now + 301, body)}`), false);
    eq(chk(`t=${now - 31},v1=${sign(sec, now - 31, body)}`, body, sec, 30), false);
    const bads = ` v1=${sig} t=${now} t=${now},v1= t=x,v1=${sig} t=${now},t=${now},v1=${sig} t=${now},v1=${sig.slice(0, -2)} t=${now},v1=${"z".repeat(64)} t=${now},v2=${sig}`;
    for (const bad of bads.split(" ")) eq(chk(bad), false, bad);
  });

  test("inMemory isolation/guards and resolveConfiguredStorage env matrix", async () => {
    const badKeys = ["", ..."/a.mp4 a/ ../a.mp4 a/../b.mp4 a//b.mp4 a\\b.mp4 a\x00.mp4".split(" ")];
    for (const bad of badKeys) thr(() => normalizeStorageKey(bad), TypeError, bad);
    const s = inMemory({ baseUrl: "https://a.test/m///" });
    const sig = new AbortController().signal;
    const src = Uint8Array.from(H.MP4_BYTES);
    const put = (st: ReturnType<typeof inMemory>, key: string, data = src, signal = sig) =>
      st.put({ key, data, mediaType: "video/mp4", filename: "a.mp4", signal });
    const stored = await put(s, "videos/a.mp4");
    deq([stored.url, stored.visibility], ["https://a.test/m/videos/a.mp4", "public"]);
    src[0] = 0x99;
    const loaded = await s.get({ key: "videos/a.mp4", signal: sig });
    deq(loaded?.data, H.MP4_BYTES);
    loaded!.data[0] = 0xaa;
    deq((await s.get({ key: "videos/a.mp4", signal: sig }))?.data, H.MP4_BYTES);
    await s.delete({ key: "videos/a.mp4", signal: sig });
    eq(await s.get({ key: "videos/a.mp4", signal: sig }), null);
    await put(s, "videos/s1/c.mp4");
    await put(s, "videos/s1/a.mp4");
    await put(s, "videos/s1/b.mp4");
    await put(s, "videos/s2/z.mp4");
    const page1 = await s.list({ prefix: "videos/s1/", limit: 2, signal: sig });
    deq(
      page1.entries.map((e) => e.key),
      ["videos/s1/a.mp4", "videos/s1/b.mp4"],
    );
    eq(page1.entries[0].url, "https://a.test/m/videos/s1/a.mp4");
    eq(page1.entries[0].bytes, H.MP4_BYTES.byteLength);
    eq(page1.hasMore, true);
    assert.ok(page1.cursor);
    const page2 = await s.list({
      prefix: "videos/s1/",
      limit: 2,
      cursor: page1.cursor,
      signal: sig,
    });
    deq(
      page2.entries.map((e) => e.key),
      ["videos/s1/c.mp4"],
    );
    eq(page2.hasMore, false);
    eq(page2.cursor, undefined);
    await rej(() => s.list({ prefix: "../escape/", signal: sig }), TypeError);
    await rej(() => s.list({ limit: 0, signal: sig }), RangeError);
    const priv = inMemory({ baseUrl: "https://a.test/p", visibility: "private" });
    eq((await put(priv, "b.mp4", H.MP4_BYTES)).visibility, "private");
    thr(() => inMemory({ baseUrl: "   " }), TypeError);
    const ac = new AbortController();
    ac.abort(new Error("cancelled"));
    await rej(() => put(s, "c.mp4", H.MP4_BYTES, ac.signal), /cancelled/);
    await rej(() => s.get({ key: "c.mp4", signal: ac.signal }), /cancelled/);
    await rej(() => s.delete({ key: "c.mp4", signal: ac.signal }), /cancelled/);
    await rej(() => s.list({ signal: ac.signal }), /cancelled/);
    await H.withCleanStorageEnv(() => {
      eq(resolveConfiguredStorage(undefined), undefined);
      H.clearStorageEnv({ EVE_VIDEO_BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_s_k", EVE_DEV: "1" });
      eq(resolveConfiguredStorage(s), s);
      eq(resolveConfiguredStorage(false), undefined);
      const envs = [
        { EVE_VIDEO_BLOB_STORE_ID: "store_a" },
        { VERCEL: "1", BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_s_k" },
        { VERCEL: "1", BLOB_STORE_ID: "store_v" },
      ];
      for (const env of envs) {
        H.clearStorageEnv(env);
        eq(typeof resolveConfiguredStorage(undefined)?.put, "function");
      }
      H.clearStorageEnv({ BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_s_k" });
      eq(resolveConfiguredStorage(undefined), undefined);
    });
  });
});
