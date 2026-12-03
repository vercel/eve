import assert, { deepEqual as deq, equal as eq } from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import {
  assertModelAllowedByFilter,
  clearModelCatalogCache,
  DEFAULT_CATALOG_URL,
  listCatalogModels,
  matchesModelFilter,
  MAX_CATALOG_BYTES,
  resolveCatalogUrl,
  summarizeModelFilter,
} from "../../extension/lib/catalog.ts";
import type { CatalogModelInfo, VideoExtensionConfig } from "../../extension/lib/types.ts";
import { createAsyncVideoModel, createImageModel } from "../helpers.ts";

const SAMPLE_GATEWAY_PAYLOAD = {
  object: "list",
  data: [
    {
      id: "openai/gpt-5",
      name: "GPT-5",
      type: "language",
      owned_by: "openai",
      zdr: "all",
    },
    {
      id: "spacexai/grok-imagine-video",
      name: "Grok Imagine Video",
      description: "Fast video generation, editing, and extension with audio.",
      type: "video",
      owned_by: "xai",
      zdr: "all",
      no_training: "all",
      video_capabilities: {
        supported_operations: [
          "text-to-video",
          "image-to-video",
          "reference-to-video",
          "video-editing",
          "extend-video",
        ],
        supported_resolutions: ["480p", "720p"],
        supported_aspect_ratios: ["16:9", "9:16", "1:1"],
        supported_durations_seconds: [5, 10, 15],
        generate_audio: true,
        supported_fps: [24],
      },
      pricing: {
        input: "0",
        output: "0",
        input_cache_read: "0",
        video_duration_pricing: { "480p": "0.05", "720p": "0.07" },
      },
    },
    {
      id: "bytedance/seedance-2.5",
      name: "Seedance 2.5",
      description: "High-craft 1080p multi-reference video model.",
      type: "video",
      owned_by: "bytedance",
      zdr: "none",
      no_training: "some",
      video_capabilities: {
        supported_operations: [
          "text-to-video",
          "image-to-video",
          "first-last-frame",
          "reference-to-video",
          "video-editing",
          "extend-video",
        ],
        supported_resolutions: ["480p", "720p", "1080p"],
        supported_aspect_ratios: ["16:9", "9:16", "1:1"],
        supported_durations_seconds: [4, 8, 12, 30],
        generate_audio: true,
        supported_fps: [24, 30],
      },
      pricing: {
        input: "0",
        output: "0",
        video_duration_pricing: { "1080p": "0.14" },
      },
    },
    {
      id: "google/veo-3.1-generate-001",
      name: "Veo 3.1",
      description: "Google Veo 3.1 cinematic video generation and extension.",
      type: "video",
      owned_by: "google",
      zdr: "all",
      no_training: "all",
      video_capabilities: {
        supported_operations: [
          "text-to-video",
          "image-to-video",
          "first-last-frame",
          "extend-video",
        ],
        supported_resolutions: ["720p", "1080p", "4k"],
        supported_aspect_ratios: ["16:9", "9:16"],
        supported_durations_seconds: [4, 6, 8],
        generate_audio: true,
        supported_fps: [24],
      },
      pricing: {
        input: "0",
        output: "0",
        video_duration_pricing: { "720p": "0.20", "4k": "0.40" },
      },
    },
    {
      id: "klingai/kling-v3.0-i2v",
      name: "Kling v3.0 I2V",
      description: "Silent image-to-video animation model.",
      type: "video",
      owned_by: "klingai",
      zdr: "some",
      no_training: "none",
      video_capabilities: {
        supported_operations: ["image-to-video"],
        supported_resolutions: ["720p", "1080p"],
        generate_audio: false,
      },
      pricing: {
        input: "0",
        output: "0",
      },
    },
    {
      id: "spacexai/grok-imagine-image-2.0",
      name: "Grok Imagine Image 2.0",
      description: "Fast ZDR keyframe image model.",
      type: "image",
      owned_by: "xai",
      zdr: "all",
      no_training: "all",
      pricing: {
        input: "0",
        output: "0",
        image: "0.02",
      },
    },
    {
      id: "bytedance/seedream-4",
      name: "Seedream 4",
      description: "High-detail storyboard image model.",
      type: "image",
      owned_by: "bytedance",
      zdr: "none",
      no_training: "some",
      pricing: {
        input: "0",
        output: "0",
        image_dimension_quality_pricing: { "1024x1024": "0.04" },
      },
    },
  ],
};

function createJsonFetch(payload: unknown = SAMPLE_GATEWAY_PAYLOAD) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetchFn, calls };
}

afterEach(() => {
  clearModelCatalogCache();
});

describe("@eve/video model catalog and filtering", () => {
  test("resolveCatalogUrl derives /models URLs from gateway baseURL variants", () => {
    eq(resolveCatalogUrl(), DEFAULT_CATALOG_URL);
    eq(resolveCatalogUrl(""), DEFAULT_CATALOG_URL);
    eq(resolveCatalogUrl("   "), DEFAULT_CATALOG_URL);
    eq(
      resolveCatalogUrl("https://ai-gateway.vercel.sh/v1/ai"),
      "https://ai-gateway.vercel.sh/v1/models",
    );
    eq(
      resolveCatalogUrl("https://ai-gateway.vercel.sh/v1/ai/"),
      "https://ai-gateway.vercel.sh/v1/models",
    );
    eq(resolveCatalogUrl("https://proxy.example.com/ai"), "https://proxy.example.com/models");
    eq(
      resolveCatalogUrl("https://proxy.example.com/v1/models"),
      "https://proxy.example.com/v1/models",
    );
    eq(
      resolveCatalogUrl("https://proxy.example.com/v1/models/"),
      "https://proxy.example.com/v1/models",
    );
    eq(resolveCatalogUrl("https://proxy.example.com/v1"), "https://proxy.example.com/v1/models");
  });

  test("parses Gateway /v1/models payload, merges custom instances, attaches aliases/defaults/guidance, and caches/deduplicates requests", async () => {
    const { fetchFn, calls } = createJsonFetch();
    const customVideo = createAsyncVideoModel({
      modelId: "acme/custom-render",
      provider: "acme.video",
    }).model;
    const customImage = createImageModel({
      modelId: "acme/custom-still",
      provider: "acme.image",
    }).model;

    const config: VideoExtensionConfig = {
      model: "spacexai/grok-imagine-video",
      models: {
        hero: "google/veo-3.1-generate-001",
        local: customVideo,
      },
      imageModel: customImage,
      gateway: {
        apiKey: "gw-secret-key",
        baseURL: "https://gw.example.com/v1/ai",
        headers: { "x-team": "media" },
      },
    };

    const res = await listCatalogModels(config, { type: "all" }, { fetch: fetchFn });
    eq(calls.length, 1);
    eq(calls[0].url, "https://gw.example.com/v1/models");
    eq(calls[0].init?.redirect, "error");
    const hdrs = calls[0].init?.headers as Record<string, string>;
    eq(hdrs.authorization, "Bearer gw-secret-key");
    eq(hdrs["x-team"], "media");

    eq(res.defaultVideoModel, "spacexai/grok-imagine-video");
    eq(res.defaultImageModel, "acme/custom-still");
    deq(res.presets, [
      { alias: "hero", modelId: "google/veo-3.1-generate-001" },
      { alias: "local", modelId: "acme/custom-render" },
    ]);
    eq(res.total, 8);
    eq(
      res.models.some((m) => m.id === "openai/gpt-5"),
      false,
    );

    deq(
      res.models.map((m) => m.id),
      [
        "spacexai/grok-imagine-video",
        "acme/custom-render",
        "google/veo-3.1-generate-001",
        "acme/custom-still",
        "bytedance/seedance-2.5",
        "bytedance/seedream-4",
        "klingai/kling-v3.0-i2v",
        "spacexai/grok-imagine-image-2.0",
      ],
    );

    const grok = res.models[0];
    eq(grok.isDefault, true);
    eq(grok.provider, "xai");
    eq(grok.zdr, "all");
    eq(grok.noTraining, "all");
    deq(grok.resolutions, ["480p", "720p"]);
    deq(grok.aspectRatios, ["16:9", "9:16", "1:1"]);
    deq(grok.durationsSeconds, [5, 10, 15]);
    eq(grok.generateAudio, true);
    deq(grok.fps, [24]);
    deq(grok.pricing, { video_duration_pricing: { "480p": "0.05", "720p": "0.07" } });
    assert.match(grok.guidance ?? "", /480p or 720p only/);

    const veo = res.models.find((m) => m.id === "google/veo-3.1-generate-001")!;
    deq(veo.aliases, ["hero"]);
    assert.match(veo.guidance ?? "", /does not support `video` edit or extend/);

    const customVidEntry = res.models.find((m) => m.id === "acme/custom-render")!;
    eq(customVidEntry.provider, "acme");
    deq(customVidEntry.aliases, ["local"]);

    const customImgEntry = res.models.find((m) => m.id === "acme/custom-still")!;
    eq(customImgEntry.type, "image");
    eq(customImgEntry.isDefault, true);
    eq(customImgEntry.provider, "acme");

    const kling = res.models.find((m) => m.id === "klingai/kling-v3.0-i2v")!;
    eq(kling.pricing, undefined);
    eq(kling.generateAudio, false);

    const grokImg = res.models.find((m) => m.id === "spacexai/grok-imagine-image-2.0")!;
    deq(grokImg.pricing, { image: "0.02" });

    const seedream = res.models.find((m) => m.id === "bytedance/seedream-4")!;
    deq(seedream.pricing, { image_dimension_quality_pricing: { "1024x1024": "0.04" } });

    await listCatalogModels(config, { type: "video" }, { fetch: fetchFn });
    eq(calls.length, 1);

    await listCatalogModels(
      { ...config, gateway: { ...config.gateway, apiKey: "gw-other-key" } },
      {},
      { fetch: fetchFn },
    );
    eq(calls.length, 2);

    clearModelCatalogCache();
    let release!: () => void;
    let inFlightCount = 0;
    const slowFetch: typeof fetch = async () => {
      inFlightCount += 1;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return new Response(JSON.stringify(SAMPLE_GATEWAY_PAYLOAD), { status: 200 });
    };
    const [p1, p2] = [
      listCatalogModels({}, {}, { fetch: slowFetch }),
      listCatalogModels({}, {}, { fetch: slowFetch }),
    ];
    await Promise.resolve();
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    eq(inFlightCount, 1);
    eq(r1.total, r2.total);
  });

  test("enforces SSRF checks, bounded response size, and HTTP/JSON error handling", async () => {
    for (const badUrl of [
      "http://127.0.0.1:8080/v1",
      "https://localhost/v1",
      "https://169.254.169.254/v1",
      "https://user:pass@ai-gateway.vercel.sh/v1",
    ]) {
      await assert.rejects(() => listCatalogModels({ gateway: { baseURL: badUrl } }), /Refusing/);
    }

    const oversizedHeaderFetch: typeof fetch = async () =>
      new Response("{}", {
        status: 200,
        headers: { "content-length": String(MAX_CATALOG_BYTES + 1) },
      });
    await assert.rejects(
      () => listCatalogModels({}, {}, { fetch: oversizedHeaderFetch }),
      /exceeds maximum allowed size/,
    );

    const oversizedStreamFetch: typeof fetch = async () => {
      const chunk = new Uint8Array(1024 * 1024);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 5; i += 1) controller.enqueue(chunk);
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    };
    await assert.rejects(
      () => listCatalogModels({}, {}, { fetch: oversizedStreamFetch }),
      /exceeds maximum allowed size/,
    );

    const errFetch: typeof fetch = async () => new Response("unavailable", { status: 503 });
    await assert.rejects(
      () => listCatalogModels({}, {}, { fetch: errFetch }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /HTTP 503/);
        eq(Reflect.get(err, "statusCode"), 503);
        return true;
      },
    );

    const badJsonFetch: typeof fetch = async () => new Response("not-json", { status: 200 });
    await assert.rejects(() => listCatalogModels({}, {}, { fetch: badJsonFetch }), /invalid JSON/);

    const missingDataFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 });
    await assert.rejects(
      () => listCatalogModels({}, {}, { fetch: missingDataFetch }),
      /missing a "data" array/,
    );
  });

  test("matchesModelFilter, summarizeModelFilter, and listCatalogModels cover ZDR, noTraining, providers, custom filters, and query options", async () => {
    const sampleAll: CatalogModelInfo = {
      id: "spacexai/grok-imagine-video",
      name: "Grok Imagine Video",
      type: "video",
      provider: "xai",
      zdr: "all",
      noTraining: "all",
    };
    const sampleSome: CatalogModelInfo = {
      id: "klingai/kling-v3.0-i2v",
      name: "Kling",
      type: "video",
      provider: "klingai",
      zdr: "some",
      noTraining: "none",
    };
    const sampleNone: CatalogModelInfo = {
      id: "bytedance/seedance-2.5",
      name: "Seedance",
      type: "video",
      provider: "bytedance",
      zdr: "none",
      noTraining: "some",
    };

    eq(matchesModelFilter(sampleNone, undefined), true);
    eq(matchesModelFilter(sampleNone, { zdr: false, noTraining: false }), true);
    eq(matchesModelFilter(sampleAll, { zdr: true }), true);
    eq(matchesModelFilter(sampleSome, { zdr: true }), false);
    eq(matchesModelFilter(sampleSome, { zdr: "all" }), false);
    eq(matchesModelFilter(sampleSome, { zdr: "some" }), true);
    eq(matchesModelFilter(sampleNone, { zdr: "some" }), false);
    eq(matchesModelFilter(sampleAll, { noTraining: true }), true);
    eq(matchesModelFilter(sampleNone, { noTraining: "all" }), false);
    eq(matchesModelFilter(sampleNone, { noTraining: "some" }), true);
    eq(matchesModelFilter(sampleSome, { noTraining: "some" }), false);
    eq(matchesModelFilter(sampleAll, { providers: ["SpaceXAI"] }), true);
    eq(matchesModelFilter(sampleAll, { providers: ["XAI"] }), true);
    eq(matchesModelFilter(sampleAll, { providers: ["google"] }), false);
    eq(matchesModelFilter(sampleAll, { excludeProviders: ["xai"] }), false);
    eq(matchesModelFilter(sampleAll, { excludeProviders: ["spacexai"] }), false);
    eq(matchesModelFilter(sampleAll, { excludeProviders: ["bytedance"] }), true);
    eq(
      matchesModelFilter(sampleAll, (m) => m.id.includes("grok")),
      true,
    );
    eq(
      matchesModelFilter(sampleNone, (m) => m.id.includes("grok")),
      false,
    );
    eq(matchesModelFilter(sampleAll, { zdr: true, filter: (m) => m.provider === "google" }), false);

    eq(summarizeModelFilter(undefined), undefined);
    eq(summarizeModelFilter({ zdr: false, noTraining: false }), undefined);
    deq(summarizeModelFilter({ zdr: true }), { zdr: "all" });
    deq(
      summarizeModelFilter({
        zdr: "some",
        noTraining: true,
        providers: ["google"],
        excludeProviders: ["bytedance"],
        filter: () => true,
      }),
      {
        zdr: "some",
        noTraining: "all",
        providers: ["google"],
        excludeProviders: ["bytedance"],
        customFilter: true,
      },
    );
    deq(
      summarizeModelFilter(() => true),
      { customFilter: true },
    );

    const { fetchFn } = createJsonFetch();
    const zdrConfig: VideoExtensionConfig = {
      models: {
        hero: "bytedance/seedance-2.5",
        veo: "google/veo-3.1-generate-001",
      },
      modelFilter: { zdr: true },
    };

    const zdrVideos = await listCatalogModels(zdrConfig, {}, { fetch: fetchFn });
    deq(zdrVideos.filteredBy, { zdr: "all" });
    deq(zdrVideos.presets, [{ alias: "veo", modelId: "google/veo-3.1-generate-001" }]);
    deq(
      zdrVideos.models.map((m) => m.id),
      ["spacexai/grok-imagine-video", "google/veo-3.1-generate-001"],
    );

    const zdrImages = await listCatalogModels(zdrConfig, { type: "image" }, { fetch: fetchFn });
    deq(
      zdrImages.models.map((m) => m.id),
      ["spacexai/grok-imagine-image-2.0"],
    );

    const noImgRes = await listCatalogModels(
      { imageModel: false },
      { type: "all" },
      { fetch: fetchFn },
    );
    eq(noImgRes.defaultImageModel, undefined);
    eq(
      noImgRes.models.some((m) => m.type === "image"),
      false,
    );

    const emptyImgRes = await listCatalogModels(
      { imageModel: false },
      { type: "image" },
      { fetch: fetchFn },
    );
    eq(emptyImgRes.total, 0);

    const editModels = await listCatalogModels(
      {},
      { operation: "video-editing" },
      { fetch: fetchFn },
    );
    deq(
      editModels.models.map((m) => m.id),
      ["spacexai/grok-imagine-video", "bytedance/seedance-2.5"],
    );

    const res4k = await listCatalogModels({}, { resolution: "2160p" }, { fetch: fetchFn });
    deq(
      res4k.models.map((m) => m.id),
      ["google/veo-3.1-generate-001"],
    );

    const silentModels = await listCatalogModels({}, { audio: false }, { fetch: fetchFn });
    deq(
      silentModels.models.map((m) => m.id),
      ["klingai/kling-v3.0-i2v"],
    );

    const googleOnly = await listCatalogModels({}, { provider: "GOOGLE" }, { fetch: fetchFn });
    deq(
      googleOnly.models.map((m) => m.id),
      ["google/veo-3.1-generate-001"],
    );

    const queryMatch = await listCatalogModels(
      { models: { cinema: "google/veo-3.1-generate-001" } },
      { query: "cinema cinematic" },
      { fetch: fetchFn },
    );
    deq(
      queryMatch.models.map((m) => m.id),
      ["google/veo-3.1-generate-001"],
    );
  });

  test("assertModelAllowedByFilter is a no-op without active filter and enforces policy pre-flight when active", async () => {
    const { fetchFn, calls } = createJsonFetch();

    await assertModelAllowedByFilter(
      {},
      { kind: "video", modelId: "bytedance/seedance-2.5", isCustomInstance: false },
      { fetch: fetchFn },
    );
    await assertModelAllowedByFilter(
      { modelFilter: { zdr: false } },
      { kind: "video", modelId: "bytedance/seedance-2.5", isCustomInstance: false },
      { fetch: fetchFn },
    );
    eq(calls.length, 0);

    const zdrConfig: VideoExtensionConfig = { modelFilter: { zdr: true } };
    await assertModelAllowedByFilter(
      zdrConfig,
      { kind: "video", modelId: "google/veo-3.1-generate-001", isCustomInstance: false },
      { fetch: fetchFn },
    );
    await assertModelAllowedByFilter(
      zdrConfig,
      { kind: "image", modelId: "spacexai/grok-imagine-image-2.0", isCustomInstance: false },
      { fetch: fetchFn },
    );

    await assert.rejects(
      () =>
        assertModelAllowedByFilter(
          zdrConfig,
          { kind: "video", modelId: "bytedance/seedance-2.5", isCustomInstance: false },
          { fetch: fetchFn },
        ),
      /Model "bytedance\/seedance-2\.5" is excluded by modelFilter \(zdr: "none"\)\. Call the models tool to see permitted models\./,
    );

    await assert.rejects(
      () =>
        assertModelAllowedByFilter(
          zdrConfig,
          { kind: "image", modelId: "bytedance/seedream-4", isCustomInstance: false },
          { fetch: fetchFn },
        ),
      /Model "bytedance\/seedream-4" is excluded by modelFilter \(zdr: "none"\)/,
    );

    await assert.rejects(
      () =>
        assertModelAllowedByFilter(
          zdrConfig,
          { kind: "video", modelId: "unknown/unlisted-video", isCustomInstance: false },
          { fetch: fetchFn },
        ),
      /Model "unknown\/unlisted-video" is not in the permitted model catalog for the configured modelFilter\. Call the models tool to see permitted models\./,
    );

    await assertModelAllowedByFilter(
      { modelFilter: { providers: ["acme"] } },
      { kind: "video", modelId: "acme/local-video", isCustomInstance: true },
      { fetch: fetchFn },
    );

    await assert.rejects(
      () =>
        assertModelAllowedByFilter(
          zdrConfig,
          { kind: "video", modelId: "acme/local-video", isCustomInstance: true },
          { fetch: fetchFn },
        ),
      /Model "acme\/local-video" is excluded by modelFilter \(zdr: "unknown"\)/,
    );
  });
});
