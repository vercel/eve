import assert, { deepEqual as deq, equal as eq } from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, describe, test } from "node:test";

import type { JsonValue } from "eve/events";
import { always, type ApprovalConfiguration } from "eve/tools/approval";
import { FatalError, type WorkflowWebhookRequest } from "eve/workflow";

import extension from "../../extension/extension.ts";
import { clearModelCatalogCache, listCatalogModels } from "../../extension/lib/catalog.ts";
import {
  createIdempotencyKey,
  isTransientProviderError,
  sessionVideoPrefix,
} from "../../extension/lib/engine.ts";
import { loadSessionManifest, recordSessionAssets } from "../../extension/lib/manifest.ts";
import { downloadVideoBytes } from "../../extension/lib/media.ts";
import { slackVideoRenderer } from "../../extension/lib/slack.ts";
import { inMemory } from "../../extension/lib/storage/in-memory.ts";
import type { VideoStorage } from "../../extension/lib/storage/types.ts";
import * as T from "../../extension/lib/tools.ts";
import type * as Types from "../../extension/lib/types.ts";
import * as R from "../../extension/lib/workflow-runner.ts";
import * as S from "../../extension/lib/workflow-steps.ts";
import * as H from "../helpers.ts";

const {
  createAsyncVideoModel: mkAsync,
  createSyncVideoModel: mkSync,
  createFakeSandbox: mkSb,
  createFakeStepContext: mkCtx,
} = H;
const SIG = new AbortController().signal;
const C = "https://cdn.example.com";
const SRC = `${C}/clip.mp4`;
const OWN = sessionVideoPrefix("session-1");
const GROK = "spacexai/grok-imagine-video";
const WH_URL = "https://agent.example.com/.well-known/workflow/v1/webhook/tok";
const signHdr = (sec: string, body: string, ts: number) =>
  `t=${ts},v1=${createHmac("sha256", sec).update(`${ts}.${body}`, "utf8").digest("hex")}`;
const putFile = (
  s: VideoStorage,
  key: string,
  data: Uint8Array = H.MP4_BYTES,
  mediaType = "video/mp4",
) => s.put({ key, data, mediaType, filename: key.split("/").pop()!, signal: SIG });
const sub = (inp: Types.GenerateVideoToolInput, ctx?: Parameters<typeof mkCtx>[0], wh?: string) =>
  S.submitVideoStep(inp, mkCtx(ctx), wh);
const ref = (url: string, mediaType: string) => ({ type: "url", url, mediaType });
const xaiOpts = (extra: Record<string, unknown>) => ({
  xai: { style: "cinematic", ...extra },
  other: { trace: "yes" },
});

async function failStep(fn: () => Promise<unknown>, re: RegExp, fatal = true) {
  await assert.rejects(fn, (err: unknown) => {
    eq(err instanceof FatalError, fatal);
    assert.ok(err instanceof Error);
    assert.match(err.message, re);
    return true;
  });
}

function fakeReq(
  body: string | ReadableStream<Uint8Array>,
  headers?: Record<string, string>,
  err?: Error,
) {
  const responses: Response[] = [];
  const init: RequestInit & { duplex?: "half" } = { method: "POST", body };
  if (headers) init.headers = headers;
  if (typeof body !== "string") init.duplex = "half";
  const req: WorkflowWebhookRequest = Object.assign(new Request(WH_URL, init), {
    async respondWith(res: Response) {
      responses.push(res);
      if (err) throw err;
    },
  });
  return { req, responses };
}

type Token = { id: string; valid: boolean };
const outOf = (jobId = "j1", warnings?: readonly string[]): Types.GenerateVideoToolOutput => ({
  status: "completed",
  model: "bytedance/seedance-2.5-flash",
  videos: [
    {
      url: "https://media.test/c.mp4",
      storageKey: "v/c.mp4",
      mediaType: "video/mp4",
      bytes: H.MP4_BYTES.byteLength,
    },
  ],
  jobId,
  ...(warnings && { warnings }),
});
const pendingRes = (warnings: string[] = [], progress?: number): S.CheckAndPersistStepResult => ({
  status: "pending",
  warnings,
  ...(progress !== undefined && { progress }),
});
const doneRes = (id = "j1", w?: string[]): S.CheckAndPersistStepResult => ({
  status: "completed",
  output: outOf(id, w),
});

function createHarness(
  o: Partial<{
    metadataUrl: string;
    staged: readonly string[];
    useWebhook: boolean;
    webhookDisabled: boolean | (() => boolean | Promise<boolean>);
    intervalMs: number;
    timeoutMs: number;
    submitResult: S.SubmitVideoStepResult;
    submitError: Error;
    autoSleep: boolean;
    check: (i: number) => Promise<S.CheckAndPersistStepResult>;
    onCancel: (h: Types.VideoJobHandle) => Promise<void>;
  }> = {},
) {
  const events: string[] = [];
  const cleaned: (readonly string[])[] = [];
  const cancelled: Types.VideoJobHandle[] = [];
  const sleeps: (string | number | Date)[] = [];
  const queue: Token[] = [];
  const sleepRes: ((() => void) | undefined)[] = [];
  const waiters: { get: () => number; n: number; r: () => void }[] = [];
  let pending: ((r: IteratorResult<Token>) => void) | undefined;
  let [closed, disposed, reads, whCalls, checks] = [false, 0, 0, 0, 0];
  const flush = () => {
    for (let i = waiters.length - 1; i >= 0; i -= 1)
      if (waiters[i].get() >= waiters[i].n) waiters.splice(i, 1)[0].r();
  };
  const wait = (get: () => number, n: number) =>
    get() >= n ? Promise.resolve() : new Promise<void>((r) => void waiters.push({ get, n, r }));
  const deliver = (res: IteratorResult<Token>) => {
    if (!pending) return false;
    const r = pending;
    pending = undefined;
    r(res);
    return true;
  };
  const webhook: R.VideoWebhookHandle<Token> = {
    url: WH_URL,
    async getConflict() {
      events.push("getConflict:start");
      await Promise.resolve();
      events.push("getConflict:done");
      return null;
    },
    dispose() {
      disposed += 1;
      closed = true;
      deliver({ done: true, value: undefined });
    },
    [Symbol.asyncIterator]: () => ({
      next() {
        reads += 1;
        flush();
        if (queue.length) return Promise.resolve({ done: false, value: queue.shift()! });
        if (closed) return Promise.resolve({ done: true, value: undefined });
        return new Promise((r) => void (pending = r));
      },
    }),
  };
  const handle: Types.VideoJobHandle = {
    modelId: "bytedance/seedance-2.5-flash",
    operation: { id: "op_1" },
    jobId: "j1",
    webhookSigningSecret: "whsec_1",
    warnings: [],
    ...(o.staged && { stagedInputKeys: o.staged }),
  };
  const deps: R.VideoWorkflowTaskDeps<Token> = {
    async submit(this: unknown) {
      eq(this, undefined);
      events.push("submit");
      if (o.submitError) throw o.submitError;
      return (
        o.submitResult ?? {
          kind: "async",
          handle,
          useWebhook: o.useWebhook ?? true,
          intervalMs: o.intervalMs ?? 5_000,
          timeoutMs: o.timeoutMs ?? 600_000,
        }
      );
    },
    async checkAndPersist(this: unknown) {
      eq(this, undefined);
      return o.check ? o.check(checks++) : (checks++, doneRes());
    },
    async verifyAndRespondWebhook(this: unknown, req: Token) {
      eq(this, undefined);
      return req.valid;
    },
    async cleanup(this: unknown, keys: readonly string[]) {
      eq(this, undefined);
      cleaned.push(keys);
    },
    ...(o.onCancel && {
      async cancel(this: unknown, h: Types.VideoJobHandle) {
        eq(this, undefined);
        cancelled.push(h);
        await o.onCancel!(h);
      },
    }),
    ...(o.webhookDisabled !== undefined && { webhookDisabled: o.webhookDisabled }),
    createWebhook: () => (whCalls++, events.push("createWebhook"), webhook),
    getWorkflowMetadata: () => ({ url: o.metadataUrl ?? "https://agent.example.com" }),
    sleep(d) {
      sleeps.push(d);
      if (o.autoSleep) return (sleepRes.push(undefined), flush(), Promise.resolve());
      const p = new Promise<void>((r) => void sleepRes.push(r));
      flush();
      return p;
    },
  };
  return {
    deps,
    events,
    cleaned,
    cancelled,
    sleeps,
    disposed: () => disposed,
    whCalls: () => whCalls,
    checks: () => checks,
    push: (t: Token) => void (deliver({ done: false, value: t }) || queue.push(t)),
    waitRead: (n: number) => wait(() => reads, n),
    waitSleep: (n: number) => wait(() => sleeps.length, n),
    wakeSleep: (i: number) => (
      assert.ok(sleepRes[i]),
      sleepRes[i]!(),
      void (sleepRes[i] = undefined)
    ),
  };
}

async function runTask(deps: R.VideoWorkflowTaskDeps<Token>, ctx = H.createFakeStepContext()) {
  const gen = R.runVideoWorkflowTask(deps, { prompt: "Run" }, ctx);
  const progress: Types.GenerateVideoToolProgress[] = [];
  for (;;) {
    const s = await gen.next();
    if (s.done) return { progress, output: s.value };
    progress.push(s.value);
  }
}

afterEach(() => {
  extension({});
  clearModelCatalogCache();
});

describe("pre-flight gating before paid submission", () => {
  test("blocks invalid inputs, missing destination/sandbox, limits, and non-HTTP schemes with zero doStart calls", async () => {
    const storage = inMemory();
    const sb = mkSb({
      "in/frame.png": H.PNG_BYTES,
      "in/logo.svg": new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      "in/raw-svg.bin": new TextEncoder().encode('<svg viewBox="0 0 10 10"/>'),
      "in/empty.png": new Uint8Array(0),
      "in/big.png": new Uint8Array(64).fill(0x89),
      "in/text.bin": new TextEncoder().encode("not media"),
    });
    type Row = [
      Partial<Types.GenerateVideoToolInput>,
      Partial<Types.VideoExtensionConfig>,
      RegExp,
      H.FakeSandbox?,
    ];
    const rows: Row[] = [
      [{}, { storage: false }, /No video output destination/],
      [{ path: "o.mp4" }, { storage: false }, /requires an agent sandbox/],
      [{ start: "in/frame.png" }, {}, /requires an agent sandbox/],
      [{ extend: true }, {}, /requires "video"/],
      [{ video: SRC, start: "https://a.test/f.png" }, {}, /cannot be combined/],
      [{ references: ["https://eve.dev/logo.svg"] }, {}, /SVG images are not supported/],
      [{ start: "in/logo.svg" }, {}, /SVG images are not supported/, sb],
      [{ start: "in/raw-svg.bin" }, {}, /SVG images are not supported/, sb],
      [{ start: "in/empty.png" }, {}, /Media file is empty/, sb],
      [{ start: "in/big.png" }, { limits: { maxInputBytes: 16 } }, /exceeds maximum/, sb],
      [{ start: "in/text.bin" }, {}, /unrecognized media/, sb],
      [{ video: "in/frame.png" }, {}, /Unsupported media type/, sb],
      [{ n: 3 }, { limits: { maxVideosPerCall: 2 } }, /maximum of 2 videos/],
      [{ duration: 12 }, { limits: { maxDurationSeconds: 8 } }, /maximum of 8s/],
      [
        { references: Array.from({ length: 17 }, (_, i) => `${C}/r${i}.png`) },
        {},
        /At most 16 reference items/,
      ],
      [
        { references: ["in/frame.png", "in/frame.png", "in/frame.png"] },
        { limits: { maxInputBytes: 25 } },
        /exceeds maximum allowed/,
        sb,
      ],
    ];
    eq(
      T.generateVideoInputSchema.safeParse({
        prompt: "p",
        references: Array.from({ length: 17 }, () => `${C}/a.png`),
      }).success,
      false,
    );
    for (const [inp, cfg, re, sandbox] of rows) {
      const f = mkAsync();
      extension({ model: f.model, storage, ...cfg });
      await failStep(() => sub({ prompt: "p", ...inp }, { sandbox }), re);
      eq(f.startCalls.length, 0);
    }

    for (const cap of [1, async () => 1] as const) {
      const staged = inMemory({ baseUrl: "https://cdn.test/m" });
      const f = mkAsync({ maxVideosPerCall: cap });
      extension({ model: f.model, storage: staged });
      const bigSb = mkSb({ "in/big.png": H.createLargePng() });
      await failStep(
        () => sub({ prompt: "Cap", n: 2, start: "in/big.png" }, { sandbox: bigSb }),
        /allows at most 1 video\(s\)/,
      );
      deq([f.startCalls.length, staged.keys()], [0, []]);
    }

    const badSchemes: Partial<Types.GenerateVideoToolInput>[] = [
      { video: "ftp://a.test/a.mp4" },
      { start: "file:///etc/passwd" },
      { references: ["data:image/png;base64,AA=="] },
    ];
    for (const inp of badSchemes) {
      let sbCalls = 0;
      const f = mkAsync();
      extension({ model: f.model, storage });
      const getSandbox = async () => (sbCalls++, mkSb());
      await failStep(() => sub({ prompt: "p", ...inp }, { getSandbox }), /Refusing non-HTTPS URL/);
      deq([sbCalls, f.startCalls.length], [0, 0]);
    }

    let chunksPulled = 0;
    const hugeStreamSandbox: H.FakeSandbox = {
      ...mkSb(),
      readFile: async ({ path }) =>
        path === "in/huge.png"
          ? new ReadableStream<Uint8Array>({
              pull(c) {
                chunksPulled += 1;
                c.enqueue(new Uint8Array(64));
              },
            })
          : null,
    };
    const fStream = mkAsync();
    extension({ model: fStream.model, storage, limits: { maxInputBytes: 100 } });
    await failStep(
      () => sub({ prompt: "Huge", start: "in/huge.png" }, { sandbox: hugeStreamSandbox }),
      /exceeds maximum allowed input size/,
    );
    assert.ok(chunksPulled <= 3);
    eq(fStream.startCalls.length, 0);
  });

  test("resolves per-call model aliases and arbitrary IDs, blocks Grok 1.5 and Veo video edits, and rejects HEIC/AVIF inputs pre-flight", async () => {
    const storage = inMemory({ baseUrl: "https://cdn.test/m" });
    const defModel = mkAsync({ modelId: "p/default" });
    const heroModel = mkAsync({ modelId: "p/hero" });
    const altModel = mkAsync({ modelId: "p/alt" });
    const arbitraryModel = mkAsync({ modelId: "other/model" });
    extension({
      model: defModel.model,
      models: { hero: heroModel.model, alt: altModel.model },
      storage,
    });

    await sub({ prompt: "Alias", model: "hero" });
    await sub({ prompt: "Explicit", model: "p/alt" });
    deq(
      [defModel.startCalls.length, heroModel.startCalls.length, altModel.startCalls.length],
      [0, 1, 1],
    );

    const providerKey = "AI_SDK_DEFAULT_PROVIDER";
    const prevProvider = Reflect.get(globalThis, providerKey);
    const requestedIds: string[] = [];
    try {
      Reflect.set(globalThis, providerKey, {
        videoModel: (id: string) => {
          requestedIds.push(id);
          return arbitraryModel.model;
        },
      });
      await sub({ prompt: "Arbitrary", model: "other/model" });
    } finally {
      if (prevProvider === undefined) Reflect.deleteProperty(globalThis, providerKey);
      else Reflect.set(globalThis, providerKey, prevProvider);
    }
    deq(requestedIds, ["other/model"]);
    eq(arbitraryModel.startCalls.length, 1);

    const clipSb = mkSb({ "clips/in.mp4": H.MP4_BYTES });
    for (const [modelId, provider] of [
      ["spacexai/grok-imagine-video-1.5", "gateway"],
      ["google/veo-3.1-lite", "gateway"],
      ["google/veo-3.1-generate-001", "gateway"],
      ["veo-3.1-generate-001", "google.video"],
    ] as const) {
      const staged = inMemory({ baseUrl: "https://cdn.test/no-edit" });
      const f = mkAsync({ modelId, provider });
      extension({ model: f.model, storage: staged });
      for (const extend of [undefined, true] as const) {
        await failStep(
          () => sub({ prompt: "Edit", video: "clips/in.mp4", extend }, { sandbox: clipSb }),
          /does not support video editing or extension via "video"/,
        );
      }
      deq([f.startCalls.length, staged.keys()], [0, []]);
    }

    const origFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "google/veo-3.1-generate-001",
              name: "Veo 3.1",
              type: "video",
              owned_by: "google",
              zdr: "all",
            },
            {
              id: "bytedance/seedance-2.5",
              name: "Seedance 2.5",
              type: "video",
              owned_by: "bytedance",
              zdr: "none",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    try {
      const policyStorage = inMemory({ baseUrl: "https://cdn.test/zdr" });
      const blockedModel = mkAsync({ modelId: "bytedance/seedance-2.5", provider: "gateway" });
      const allowedModel = mkAsync({ modelId: "google/veo-3.1-generate-001", provider: "gateway" });
      extension({
        model: blockedModel.model,
        models: { hero: allowedModel.model },
        storage: policyStorage,
        modelFilter: { zdr: true },
      });
      await failStep(
        () => sub({ prompt: "Blocked by ZDR", video: "clips/in.mp4" }, { sandbox: clipSb }),
        /Model "bytedance\/seedance-2\.5" is excluded by modelFilter \(zdr: "none"\)/,
      );
      deq([blockedModel.startCalls.length, policyStorage.keys()], [0, []]);

      const allowedRes = await sub({ prompt: "Allowed ZDR", model: "hero" });
      eq(allowedRes.kind, "async");
      eq(allowedModel.startCalls.length, 1);
    } finally {
      globalThis.fetch = origFetch;
      clearModelCatalogCache();
    }

    const imgSb = mkSb({
      "in/photo.heic": H.HEIC_BYTES,
      "in/photo.avif": H.AVIF_BYTES,
      "in/magic-only.bin": H.AVIF_BYTES,
    });
    const fImg = mkAsync();
    extension({ model: fImg.model, storage });
    for (const inp of [
      { start: "in/photo.heic" },
      { start: "in/photo.avif" },
      { references: ["in/magic-only.bin"] },
      { references: ["https://cdn.test/shot.heic"] },
    ]) {
      await failStep(
        () => sub({ prompt: "BadImg", ...inp }, { sandbox: imgSb }),
        /HEIC\/AVIF images are not supported.*convert to PNG or JPEG first/,
      );
    }
    eq(fImg.startCalls.length, 0);
  });

  test("engine video edit/extend capability checks follow live catalog metadata instead of hardcoded regexes", async () => {
    const storage = inMemory({ baseUrl: "https://cdn.test/caps" });
    const clipSb = mkSb({ "clips/in.mp4": H.MP4_BYTES });
    const veo = mkAsync({ modelId: "google/veo-3.1-generate-001", provider: "gateway" });
    const happywan = mkAsync({ modelId: "alibaba/happywan", provider: "gateway" });
    const t2vOnly = mkAsync({ modelId: "acme/t2v-only", provider: "gateway" });
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "google/veo-3.1-generate-001",
              name: "Veo 3.1",
              type: "video",
              owned_by: "google",
              video_capabilities: {
                supported_operations: [
                  "text-to-video",
                  "image-to-video",
                  "first-last-frame",
                  "extend-video",
                ],
              },
            },
            {
              id: "alibaba/happywan",
              name: "HappyWan",
              type: "video",
              owned_by: "alibaba",
              video_capabilities: {
                supported_operations: [
                  "text-to-video",
                  "image-to-video",
                  "first-last-frame",
                  "reference-to-video",
                ],
              },
            },
            {
              id: "acme/t2v-only",
              name: "Acme T2V Only",
              type: "video",
              owned_by: "acme",
              video_capabilities: {
                supported_operations: ["text-to-video"],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    try {
      const cfg: Types.VideoExtensionConfig = {
        model: veo.model,
        models: { happywan: happywan.model, t2v: t2vOnly.model },
        storage,
      };
      extension(cfg);
      const listed = await listCatalogModels(cfg);
      const listedVeo = listed.models.find((m) => m.id === "google/veo-3.1-generate-001");
      assert.ok(listedVeo?.operations?.includes("extend-video"));
      eq(listedVeo?.operations?.includes("video-editing"), false);

      const extended = await sub(
        { prompt: "Continue shot", video: "clips/in.mp4", extend: true },
        { sandbox: clipSb },
      );
      eq(extended.kind, "async");
      eq(veo.startCalls.length, 1);

      const editedHappywan = await sub(
        { prompt: "Edit with reference video", model: "happywan", video: "clips/in.mp4" },
        { sandbox: clipSb },
      );
      eq(editedHappywan.kind, "async");
      eq(happywan.startCalls.length, 1);

      await failStep(
        () => sub({ prompt: "Edit shot", video: "clips/in.mp4" }, { sandbox: clipSb }),
        /does not support video editing via "video" \(only extension with "extend": true\)/,
      );
      eq(veo.startCalls.length, 1);

      for (const extend of [undefined, true] as const) {
        await failStep(
          () =>
            sub(
              { prompt: "Blocked", model: "t2v", video: "clips/in.mp4", extend },
              { sandbox: clipSb },
            ),
          /does not support video editing or extension via "video"/,
        );
      }
      eq(t2vOnly.startCalls.length, 0);
    } finally {
      globalThis.fetch = origFetch;
      clearModelCatalogCache();
    }
  });
});

describe("video iteration routing across Grok, Seedance, and FLUX 3", () => {
  test("Grok edit/extend routes providerOptions.xai, stages local/storageKey MP4s, and blocks non-public storage", async () => {
    const storage = inMemory({ baseUrl: "https://cdn.test/grok" });
    const sandbox = mkSb({ "clips/local.mp4": H.MP4_BYTES });
    const f = mkAsync({ modelId: GROK, provider: "gateway" });
    const defaults = { duration: 6, aspectRatio: "16:9", resolution: "720p" };
    extension({ model: f.model, storage, defaults, providerOptions: xaiOpts({}) });

    await sub({ prompt: "Edit", video: SRC });
    const editIn = {
      prompt: "Edit2",
      video: SRC,
      duration: 8,
      aspectRatio: "9:16",
      resolution: "1080p",
    };
    await sub(editIn);
    for (const c of f.startCalls) {
      deq(
        [c.inputReferences, c.duration, c.aspectRatio, c.resolution],
        [undefined, undefined, undefined, undefined],
      );
      deq(c.providerOptions, xaiOpts({ videoUrl: SRC }));
    }

    await sub({ prompt: "Ext", video: SRC, extend: true, duration: 5 });
    const c2 = f.startCalls[2];
    deq([c2.duration, c2.aspectRatio, c2.resolution], [5, "16:9", "1280x720"]);
    deq(c2.providerOptions, xaiOpts({ videoUrl: SRC, mode: "extend-video" }));

    const fromSb = await sub({ prompt: "Sb", video: "clips/local.mp4" }, { sandbox });
    if (fromSb.kind !== "async") assert.fail();
    const k1 = fromSb.handle.stagedInputKeys![0];
    assert.match(k1, /^inputs\/.*\/video\.mp4$/);
    deq(f.startCalls[3].providerOptions, xaiOpts({ videoUrl: `https://cdn.test/grok/${k1}` }));

    await putFile(storage, `${OWN}/prior.mp4`);
    const fromKey = await sub({
      prompt: "Key",
      video: `${OWN}/prior.mp4`,
      extend: true,
      duration: 4,
    });
    if (fromKey.kind !== "async") assert.fail();
    const k2 = fromKey.handle.stagedInputKeys![0];
    deq(
      f.startCalls[4].providerOptions,
      xaiOpts({ videoUrl: `https://cdn.test/grok/${k2}`, mode: "extend-video" }),
    );

    const bads = [
      inMemory({ baseUrl: "https://cdn.test/p", visibility: "private" }),
      inMemory({ baseUrl: "http://cdn.test/h" }),
      inMemory(),
    ];
    for (const bad of bads) {
      const blocked = mkAsync({ modelId: GROK });
      extension({ model: blocked.model, storage: bad });
      await failStep(
        () => sub({ prompt: "Blocked", video: "clips/local.mp4" }, { sandbox }),
        /requires public HTTPS storage/,
      );
      deq([blocked.startCalls.length, bad.keys()], [0, []]);
    }

    const privBacking = inMemory({ visibility: "private" });
    await putFile(privBacking, `${OWN}/priv.mp4`);
    const signedStorage: VideoStorage = {
      put: (i) => privBacking.put(i),
      get: (i) => privBacking.get(i),
      delete: (i) => privBacking.delete(i),
      getSignedUrl: async ({ key }) => `https://signed.example.com/${key}?sig=ok`,
    };
    const privGrok = mkAsync({ modelId: GROK, provider: "gateway" });
    extension({ model: privGrok.model, storage: signedStorage });
    const privFromKey = await sub({ prompt: "PrivEdit", video: `${OWN}/priv.mp4` });
    if (privFromKey.kind !== "async") assert.fail();
    eq(privFromKey.handle.stagedInputKeys, undefined);
    deq(privGrok.startCalls[0].providerOptions, {
      xai: { videoUrl: `https://signed.example.com/${OWN}/priv.mp4?sig=ok` },
    });
    const privFromSb = await sub(
      { prompt: "PrivSb", video: "clips/local.mp4", extend: true, duration: 5 },
      { sandbox },
    );
    if (privFromSb.kind !== "async") assert.fail();
    const pk = privFromSb.handle.stagedInputKeys![0];
    assert.match(pk, /^inputs\/.*\/video\.mp4$/);
    deq(privGrok.startCalls[1].providerOptions, {
      xai: { videoUrl: `https://signed.example.com/${pk}?sig=ok`, mode: "extend-video" },
    });
  });

  test("Seedance and FLUX 3 prepend video to inputReferences, omit extend aspectRatio, stage >180 KiB MP4s, and resolve storageKey", async () => {
    const storage = inMemory({ baseUrl: "https://cdn.test/m" });
    const seed = mkAsync({ modelId: "bytedance/seedance-2.5", provider: "gateway" });
    const defaults = { aspectRatio: "16:9", resolution: "720p", duration: 5 };
    extension({ model: seed.model, storage, defaults });

    await sub({
      prompt: "Edit",
      video: SRC,
      duration: 4,
      aspectRatio: "16:9",
      references: [`${C}/ref.png`],
    });
    deq(seed.startCalls[0].inputReferences, [
      ref(SRC, "video/mp4"),
      ref(`${C}/ref.png`, "image/png"),
    ]);
    deq(
      [seed.startCalls[0].duration, seed.startCalls[0].aspectRatio, seed.startCalls[0].resolution],
      [undefined, undefined, "1280x720"],
    );

    await sub({ prompt: "Ext", video: SRC, extend: true });
    deq(
      [seed.startCalls[1].duration, seed.startCalls[1].aspectRatio, seed.startCalls[1].resolution],
      [5, undefined, "1280x720"],
    );

    const flux = mkAsync({ modelId: "bfl/flux-3-video", provider: "gateway" });
    extension({ model: flux.model, storage });
    await sub({ prompt: "NoExt", video: `${C}/no-ext`, extend: true });
    deq(flux.startCalls[0].inputReferences, [ref(`${C}/no-ext`, "video/mp4")]);

    const bigSb = mkSb({ "clips/big.mp4": H.createLargeMp4() });
    const staged = await sub({ prompt: "Big", video: "clips/big.mp4" }, { sandbox: bigSb });
    if (staged.kind !== "async") assert.fail();
    const k = staged.handle.stagedInputKeys![0];
    deq(flux.startCalls[1].inputReferences, [ref(`https://cdn.test/m/${k}`, "video/mp4")]);

    await putFile(storage, `${OWN}/stored.mp4`);
    await sub({ prompt: "NoSb", video: `${OWN}/stored.mp4` });
    await sub({ prompt: "EmptySb", video: `${OWN}/stored.mp4` }, { sandbox: mkSb() });
    const inlineFile = [{ type: "file", data: H.MP4_BYTES, mediaType: "video/mp4" }];
    for (const i of [2, 3]) deq(flux.startCalls[i].inputReferences, inlineFile);

    await failStep(
      () => sub({ prompt: "Miss", video: "videos/missing.mp4" }),
      /not found in storage/,
    );
    const foreign = `${sessionVideoPrefix("session-2")}/theirs.mp4`;
    await putFile(storage, foreign);
    await failStep(() => sub({ prompt: "Foreign", video: foreign }), /not found in storage/);
    eq(flux.startCalls.length, 4);

    const midPng = H.createSizedPng(120 * 1024);
    const gw = mkAsync({ modelId: "bytedance/seedance-2.5-flash", provider: "gateway" });
    extension({ model: gw.model, storage });
    const midRes = await sub(
      { prompt: "MidStart", start: "in/mid.png" },
      { sandbox: mkSb({ "in/mid.png": midPng }) },
    );
    if (midRes.kind !== "async") assert.fail();
    const mk = midRes.handle.stagedInputKeys![0];
    deq(gw.startCalls[0].image, { type: "url", url: `https://cdn.test/m/${mk}` });

    const directGoogle = mkAsync({
      modelId: "veo-3.1-fast-generate-001",
      provider: "google.video",
    });
    extension({ model: directGoogle.model, storage });
    const directRes = await sub(
      { prompt: "DirectGoogle", start: "in/big.png" },
      { sandbox: mkSb({ "in/big.png": H.createLargePng() }) },
    );
    if (directRes.kind !== "async") assert.fail();
    eq(directRes.handle.stagedInputKeys, undefined);
    eq((directGoogle.startCalls[0].image as { type: string }).type, "file");
  });

  test("resolves manifest IDs, signs private storageKeys without download, allows oversized owned clips, and uses portrait start orientation", async () => {
    const storage = inMemory({ baseUrl: "https://cdn.test/m" });
    const portraitPng = H.createPngWithDimensions(720, 1280);
    await putFile(storage, `${OWN}/keyframes/hero.png`, portraitPng, "image/png");
    await putFile(storage, `${OWN}/take-one.mp4`, H.MP4_BYTES, "video/mp4");
    await recordSessionAssets({ sessionId: "session-1", storage }, [
      {
        kind: "keyframe",
        mediaType: "image/png",
        storageKey: `${OWN}/keyframes/hero.png`,
        url: `https://cdn.test/m/${OWN}/keyframes/hero.png`,
        width: 720,
        height: 1280,
        bytes: portraitPng.byteLength,
      },
      {
        kind: "video",
        mediaType: "video/mp4",
        storageKey: `${OWN}/take-one.mp4`,
        url: `https://cdn.test/m/${OWN}/take-one.mp4`,
        bytes: H.MP4_BYTES.byteLength,
      },
    ]);

    const seed = mkAsync({ modelId: "bytedance/seedance-2.5", provider: "gateway" });
    extension({ model: seed.model, storage });
    await sub({
      prompt: "Portrait from kf",
      start: "kf-01",
      aspectRatio: "auto",
      resolution: "720p",
    });
    deq(seed.startCalls[0].image, {
      type: "url",
      url: `https://cdn.test/m/${OWN}/keyframes/hero.png`,
    });
    eq(seed.startCalls[0].resolution, "720x1280");

    const sbPortrait = mkSb({ "frames/vert.png": portraitPng });
    await sub(
      {
        prompt: "Portrait from sb",
        start: "frames/vert.png",
        aspectRatio: "auto",
        resolution: "720p",
      },
      { sandbox: sbPortrait },
    );
    eq(seed.startCalls[1].resolution, "720x1280");

    const editFromTake = await sub({ prompt: "Edit take", video: "take-01" });
    if (editFromTake.kind !== "async") assert.fail();
    deq(seed.startCalls[2].inputReferences, [
      ref(`https://cdn.test/m/${OWN}/take-one.mp4`, "video/mp4"),
    ]);
    const doneEdit = await S.checkAndPersistStep(
      { prompt: "Edit take", video: "take-01" },
      mkCtx(),
      editFromTake.handle,
    );
    if (doneEdit.status !== "completed") assert.fail();
    eq(doneEdit.output.videos[0].id, "take-02");
    const manifest = await loadSessionManifest({ sessionId: "session-1", storage });
    eq(manifest?.assets.find((a) => a.id === "take-02")?.sourceId, "take-01");

    const privBacking = inMemory({ visibility: "private" });
    await putFile(privBacking, `${OWN}/priv-clip.mp4`, H.MP4_BYTES, "video/mp4");
    let getCalls = 0;
    const signOnlyStorage: VideoStorage = {
      put: (i) => privBacking.put(i),
      get: async (i) => (getCalls++, privBacking.get(i)),
      delete: (i) => privBacking.delete(i),
      getSignedUrl: async ({ key }) => `https://signed.example.com/${key}?sig=direct`,
    };

    const privGrok = mkAsync({ modelId: GROK, provider: "gateway" });
    extension({ model: privGrok.model, storage: signOnlyStorage });
    const gRes = await sub({ prompt: "GrokSign", video: `${OWN}/priv-clip.mp4` });
    if (gRes.kind !== "async") assert.fail();
    eq(getCalls, 0);
    eq(gRes.handle.stagedInputKeys, undefined);
    deq(privGrok.startCalls[0].providerOptions, {
      xai: { videoUrl: `https://signed.example.com/${OWN}/priv-clip.mp4?sig=direct` },
    });

    const privSeed = mkAsync({ modelId: "bytedance/seedance-2.5", provider: "gateway" });
    extension({ model: privSeed.model, storage: signOnlyStorage });
    const sRes = await sub({ prompt: "SeedSign", video: `${OWN}/priv-clip.mp4` });
    if (sRes.kind !== "async") assert.fail();
    eq(getCalls, 0);
    eq(sRes.handle.stagedInputKeys, undefined);
    deq(privSeed.startCalls[0].inputReferences, [
      ref(`https://signed.example.com/${OWN}/priv-clip.mp4?sig=direct`, "video/mp4"),
    ]);

    const bigClip = new Uint8Array(128);
    bigClip.set(H.MP4_BYTES);
    const ownedStorage = inMemory({ visibility: "private" });
    await putFile(ownedStorage, `${OWN}/big-owned.mp4`, bigClip, "video/mp4");
    const smallLimitModel = mkAsync({ modelId: "bfl/flux-3-video", provider: "gateway" });
    extension({
      model: smallLimitModel.model,
      storage: ownedStorage,
      limits: { maxInputBytes: 32, maxOutputBytes: 1024 },
    });
    const ownedOk = await sub({ prompt: "EditBigOwned", video: `${OWN}/big-owned.mp4` });
    eq(ownedOk.kind, "async");
    eq(smallLimitModel.startCalls.length, 1);
    await failStep(
      () =>
        sub(
          { prompt: "EditBigSb", video: "clips/big.mp4" },
          { sandbox: mkSb({ "clips/big.mp4": bigClip }) },
        ),
      /exceeds maximum allowed input size of 32/,
    );
    eq(smallLimitModel.startCalls.length, 1);
  });
});

describe("persistence, staging cleanup, labels, and approval", () => {
  test("persists batches to storage + sandbox, rolls back on failure, completes sync models, and cleans staged inputs on failure", async () => {
    eq(createIdempotencyKey("s1", "c1"), createIdempotencyKey("s1", "c1"));
    assert.notEqual(createIdempotencyKey("s1", "c1"), createIdempotencyKey("s1", "c2"));
    const prog = { status: "generating" as const, model: "m", elapsedSeconds: 12, attempt: 2 };
    eq(T.formatGenerateProgressLabel(prog), "Generating video (12s)");
    eq(
      T.formatGenerateProgressLabel({ ...prog, progress: 0.45, elapsedSeconds: 10 }),
      "Generating video (45%, 10s)",
    );
    eq(
      T.formatGenerateProgressLabel({ ...prog, progress: 1.5, elapsedSeconds: 0 }),
      "Generating video (100%)",
    );
    const twoVids = [
      { mediaType: "video/mp4", bytes: 1 },
      { mediaType: "video/mp4", bytes: 1 },
    ];
    eq(
      T.formatGenerateCompleteLabel({ status: "completed", model: "m", videos: twoVids }),
      "Generated 2 videos",
    );

    const storage = inMemory({ baseUrl: "https://media.test/b" });
    const sandbox = mkSb();
    const batch = mkAsync({
      modelId: "test/batch",
      statuses: [
        {
          status: "completed",
          videos: [
            { type: "binary", data: H.MP4_BYTES, mediaType: "video/mp4" },
            { type: "binary", data: H.WEBM_BYTES, mediaType: "video/webm" },
          ],
          warnings: [
            { type: "other", message: "Start warn" },
            { type: "unsupported", feature: "fps", details: "fixed at 24" },
          ],
        },
      ],
    });
    extension({ model: batch.model, storage });
    const inp = { prompt: "Batch", path: "v/clip.mp4" };
    const res = await sub(inp, { sandbox, sessionId: "s-i", callId: "c-i" });
    if (res.kind !== "async") assert.fail();
    const idem = (batch.startCalls[0].headers as Record<string, string>)["idempotency-key"];
    eq(idem, createIdempotencyKey("s-i", "c-i"));

    const h = { ...res.handle, warnings: ["Start warn"] };
    const chk = await S.checkAndPersistStep(inp, mkCtx({ sandbox }), h);
    if (chk.status !== "completed") assert.fail();
    deq(
      chk.output.videos.map((v) => v.path),
      ["v/clip.mp4", "v/clip-1.mp4"],
    );
    deq(sandbox.files.get("v/clip.mp4"), H.MP4_BYTES);
    deq(sandbox.files.get("v/clip-1.mp4"), H.WEBM_BYTES);
    deq(chk.output.warnings, ["Start warn", "Unsupported fps: fixed at 24"]);

    const backing = inMemory();
    const deleted: string[] = [];
    let puts = 0;
    const flaky: VideoStorage = {
      put: async (i) =>
        ++puts === 2 ? Promise.reject(new Error("quota exceeded")) : backing.put(i),
      get: (i) => backing.get(i),
      delete: async (i) => (deleted.push(i.key), backing.delete(i)),
    };
    extension({ model: batch.model, storage: flaky });
    await failStep(
      () => S.checkAndPersistStep({ prompt: "RB" }, mkCtx(), res.handle),
      /quota exceeded/,
    );
    deq([deleted.length, backing.keys()], [1, []]);

    const syncStorage = inMemory({ baseUrl: "https://media.test/sync" });
    extension({ model: mkSync({ modelId: "test/sync" }).model, storage: syncStorage });
    const syncRes = await sub({ prompt: "Sync" });
    if (syncRes.kind !== "completed") assert.fail();
    const syncKey = syncRes.output.videos[0].storageKey!;
    deq((await syncStorage.get({ key: syncKey, signal: SIG }))?.data, H.MP4_BYTES);

    const failStage = inMemory({ baseUrl: "https://media.test/clean" });
    const badSync = mkSync({
      modelId: GROK,
      onGenerate: () => Promise.reject(new Error("sync failure")),
    });
    extension({ model: badSync.model, storage: failStage });
    const clipSb = mkSb({ "clips/a.mp4": H.MP4_BYTES });
    await failStep(
      () => sub({ prompt: "Fail", video: "clips/a.mp4" }, { sandbox: clipSb }),
      /sync failure/,
    );
    deq(failStage.keys(), []);
  });

  test("slugifies name/path, probes container metadata, sanitizes providerMetadata, records manifest, and classifies moderation blocks", async () => {
    const storage = inMemory({ baseUrl: "https://media.test/meta" });
    const richMp4 = H.createRichMp4({
      width: 1280,
      height: 720,
      durationSeconds: 6.5,
      hasAudio: true,
    });
    const metaModel = mkSync({
      modelId: "bytedance/seedance-2.5",
      videos: [{ type: "binary", data: richMp4, mediaType: "video/mp4" }],
      providerMetadata: {
        gateway: {
          cost: 0.42,
          usage: { seconds: 6.5, apiKey: "sk-hidden" },
          seed: 77,
          lastFrameUrl: "https://cdn.test/frames/last.png",
          webhookSigningSecret: "whsec_hidden",
          authorization: "Bearer hidden",
          nested: {
            token: "tok_hidden",
            traceId: "tr-1",
            inlineData: "data:image/png;base64,AA==",
          },
        },
      },
    });
    extension({ model: metaModel.model, storage });
    const namedRes = await sub({
      prompt: "Ocean waves",
      name: "Scene 1: Hero Shot",
      publish: false,
    });
    if (namedRes.kind !== "completed") assert.fail();
    const out = namedRes.output;
    const item = out.videos[0];
    eq(out.title, "Scene 1: Hero Shot");
    eq(out.publish, false);
    eq(out.cost, 0.42);
    deq(out.usage, { seconds: 6.5 });
    deq(out.providerMetadata, {
      gateway: {
        cost: 0.42,
        usage: { seconds: 6.5 },
        seed: 77,
        lastFrameUrl: "https://cdn.test/frames/last.png",
        nested: { traceId: "tr-1" },
      },
    });
    assert.match(item.storageKey!, /\/scene-1-hero-shot-vid_[a-f0-9]+\.mp4$/);
    deq(
      [
        item.id,
        item.name,
        item.width,
        item.height,
        item.durationSeconds,
        item.hasAudio,
        item.seed,
        item.lastFrameUrl,
      ],
      [
        "take-01",
        "scene-1-hero-shot",
        1280,
        720,
        6.5,
        true,
        77,
        "https://cdn.test/frames/last.png",
      ],
    );

    const manifest = await loadSessionManifest({ sessionId: "session-1", storage });
    eq(manifest?.assets.length, 1);
    eq(manifest?.assets[0].id, "take-01");
    eq(manifest?.assets[0].name, "scene-1-hero-shot");
    eq(manifest?.assets[0].title, "Scene 1: Hero Shot");
    eq(manifest?.assets[0].durationSeconds, 6.5);

    const pathSb = mkSb();
    const pathRes = await sub(
      { prompt: "Closing", path: "out/Closing Shot.mp4" },
      { sandbox: pathSb },
    );
    if (pathRes.kind !== "completed") assert.fail();
    eq(pathRes.output.videos[0].name, "closing-shot");
    eq(pathRes.output.title, "closing-shot");
    assert.match(pathRes.output.videos[0].storageKey!, /\/closing-shot-vid_[a-f0-9]+\.mp4$/);

    const modAsync = mkAsync({
      modelId: "test/mod",
      statuses: [
        { status: "error", error: "Blocked by safety filter" },
        {
          status: "error",
          error: "Request failed",
          providerMetadata: { xai: { respectModeration: false } },
        },
        {
          status: "completed",
          videos: [],
          providerMetadata: { google: { raiMediaFilteredCount: 1 } },
        },
        {
          status: "completed",
          videos: [],
          providerMetadata: { gateway: { moderationBlocked: true } },
        },
      ],
      repeatLastStatus: false,
    });
    extension({ model: modAsync.model, storage });
    const jh: Types.VideoJobHandle = { modelId: "test/mod", operation: { id: "op" }, warnings: [] };
    for (let i = 0; i < 4; i += 1) {
      await failStep(
        () => S.checkAndPersistStep({ prompt: "x" }, mkCtx(), jh),
        /blocked by content moderation/i,
        true,
      );
    }
  });

  test("createGenerateApproval handles unset, always(), Generate/Edit/Extend prompts, and custom ApprovalConfiguration", async () => {
    const input: Types.GenerateVideoToolInput = {
      prompt: "Lighthouse",
      duration: 6,
      aspectRatio: "16:9",
      resolution: "1080p",
      audio: true,
      n: 2,
      path: "v/lh.mp4",
    };
    let cfg: Types.VideoExtensionConfig = { model: "bytedance/seedance-2.5-flash" };
    const approval = T.createGenerateApproval(() => cfg);
    const promptFor = (inp: Types.GenerateVideoToolInput) =>
      approval.prompt?.({ callId: "c1", input: inp, toolName: "video__generate" }) ?? "";

    deq(
      [await approval.request(H.createFakeApprovalContext(input)), approval.response],
      ["not-applicable", undefined],
    );
    cfg = { ...cfg, approval: always() };
    deq(
      [await approval.request(H.createFakeApprovalContext(input)), approval.response],
      ["user-approval", undefined],
    );
    eq(
      promptFor(input),
      'Generate video with bytedance/seedance-2.5-flash (6s, 16:9, 1080p, audio, 2 videos, path: v/lh.mp4): "Lighthouse"',
    );
    assert.match(
      promptFor({ prompt: "Twilight", video: "v/a.mp4" }),
      /^Edit video with .* \(video: v\/a\.mp4\): "Twilight"$/,
    );
    assert.match(
      promptFor({ prompt: "More", video: SRC, extend: true, duration: 5 }),
      /^Extend video with .* \(video: https:\/\/cdn\.example\.com\/clip\.mp4, 5s\): "More"$/,
    );
    cfg = { ...cfg, models: { hero: "bytedance/seedance-2.5" } };
    eq(
      promptFor({ prompt: "Hero cut", model: "hero", name: "Opening Shot" }),
      'Generate video with bytedance/seedance-2.5 (name: Opening Shot): "Hero cut"',
    );

    const custom: ApprovalConfiguration<Types.GenerateVideoToolInput> = {
      request: () => "user-approval",
      prompt: (c) => `Custom: ${c.input.prompt}`,
      response: () => ({ status: "allowed" }),
    };
    cfg = { ...cfg, approval: custom };
    deq([promptFor(input), approval.response], ["Custom: Lighthouse", custom.response]);
  });
});

describe("workflow steps and runVideoWorkflowTask state machine", () => {
  test("verifyAndRespondWebhookStep, step error classification (including download 503), webhook mode, and cleanupStagedInputsStep", async () => {
    const [sec, body, now] = [
      "whsec_step",
      '{"event":"video.completed"}',
      Math.floor(Date.now() / 1000),
    ];
    const validSig = signHdr(sec, body, now);
    const runWh = async (
      b: string | ReadableStream<Uint8Array>,
      hdr?: Record<string, string>,
      err?: Error,
    ) => {
      const r = fakeReq(b, hdr, err);
      return [await S.verifyAndRespondWebhookStep(r.req, sec), r.responses[0].status] as const;
    };

    deq(await runWh(body, { "x-ai-gateway-signature": validSig }), [true, 204]);
    let [reads, cancelled] = [0, false];
    const missStream = new ReadableStream({
      pull: (c) => (reads++, c.enqueue(new TextEncoder().encode(body)), c.close()),
      cancel: () => void (cancelled = true),
    });
    deq([...(await runWh(missStream)), reads, cancelled], [false, 401, 0, true]);
    deq(await runWh(body, { "x-ai-gateway-signature": signHdr("wrong", body, now) }), [false, 401]);

    let bigChunks = 0;
    const overStream = new ReadableStream({
      pull: (c) => void (c.enqueue(new Uint8Array(20 * 1024)), ++bigChunks >= 10 && c.close()),
    });
    deq(await runWh(overStream, { "x-ai-gateway-signature": validSig }), [false, 413]);
    assert.ok(bigChunks <= 4);
    deq(await runWh(body, { "x-ai-gateway-signature": validSig }, new Error("closed")), [
      true,
      204,
    ]);

    const storage = inMemory();
    const retryables = [
      H.createHttpError(503, "503 down"),
      H.createHttpError(429, "429 limit"),
      Object.assign(new Error("conn reset"), { code: "ECONNRESET" }),
      Object.assign(new Error("AI retry exhausted"), {
        lastError: H.createHttpError(503, "upstream 503"),
      }),
      new DOMException("Timed out", "TimeoutError"),
    ];
    for (const err of retryables) {
      extension({ model: mkAsync({ onStart: () => Promise.reject(err) }).model, storage });
      await failStep(() => sub({ prompt: "Retry" }), new RegExp(err.message), false);
    }

    const dl503 = await downloadVideoBytes("https://93.184.216.34/c.mp4", {
      maxBytes: 1024,
      signal: SIG,
      fetch: async () => new Response("down", { status: 503 }),
    }).catch((e: unknown) => e);
    eq(isTransientProviderError(dl503), true);

    const stModel = mkAsync({
      modelId: "test/st",
      statuses: [
        { status: "error", error: "Safety rejected" },
        () => Promise.reject(H.createHttpError(400, "Unknown op")),
        () => Promise.reject(dl503),
      ],
      repeatLastStatus: false,
    });
    extension({ model: stModel.model, storage });
    const jh: Types.VideoJobHandle = { modelId: "test/st", operation: { id: "op" }, warnings: [] };
    const cp = () => S.checkAndPersistStep({ prompt: "x" }, mkCtx(), jh);
    await failStep(cp, /Safety rejected/, true);
    await failStep(cp, /Unknown op/, true);
    await failStep(cp, /HTTP 503/, false);

    const whModel = mkAsync({
      handleWebhookOption: true,
      jobId: "j1",
      webhookSigningSecret: "whsec_live",
    });
    extension({ model: whModel.model, storage, webhook: "auto" });
    const whRes = await sub({ prompt: "WH" }, undefined, WH_URL);
    eq(whRes.kind === "async" && whRes.useWebhook, true);

    const [prevEnv, prevProd] = [process.env.VERCEL_ENV, process.env.VERCEL_PROJECT_PRODUCTION_URL];
    try {
      process.env.VERCEL_ENV = "production";
      process.env.VERCEL_PROJECT_PRODUCTION_URL = "prod-agent.vercel.app";
      await sub(
        { prompt: "ProdWH" },
        undefined,
        "https://prod-agent-abc123-team.vercel.app/.well-known/workflow/v1/webhook/tok1?x=1",
      );
      eq(
        whModel.startCalls[1].webhookUrl,
        "https://prod-agent.vercel.app/.well-known/workflow/v1/webhook/tok1?x=1",
      );
    } finally {
      if (prevEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = prevEnv;
      if (prevProd === undefined) delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
      else process.env.VERCEL_PROJECT_PRODUCTION_URL = prevProd;
    }

    extension({ model: whModel.model, storage, webhook: "never" });
    eq(await S.isWebhookDisabledStep(), true);
    const noWh = await sub({ prompt: "NoWH" }, undefined, WH_URL);
    eq(noWh.kind === "async" && noWh.useWebhook, false);
    eq(whModel.startCalls[2].webhookUrl, undefined);

    const progCancelModel = mkAsync({
      modelId: "test/prog-cancel",
      hasCancel: true,
      statuses: [
        { status: "pending", providerMetadata: { gateway: { progress: 45 } } },
        { status: "pending", providerMetadata: { provider: { percentComplete: "80%" } } },
      ],
      repeatLastStatus: false,
    });
    extension({ model: progCancelModel.model, storage, webhook: "auto" });
    eq(await S.isWebhookDisabledStep(), false);
    const pcHandle: Types.VideoJobHandle = {
      modelId: "test/prog-cancel",
      operation: { id: "op_cancel" },
      warnings: [],
    };
    const p1 = await S.checkAndPersistStep({ prompt: "p" }, mkCtx(), pcHandle);
    const p2 = await S.checkAndPersistStep({ prompt: "p" }, mkCtx(), pcHandle);
    eq(p1.status === "pending" ? p1.progress : undefined, 0.45);
    eq(p2.status === "pending" ? p2.progress : undefined, 0.8);
    await S.cancelJobStep(pcHandle);
    eq(progCancelModel.cancelCalls.length, 1);
    deq(progCancelModel.cancelCalls[0].operation, { id: "op_cancel" });

    const failingCancel = mkAsync({
      modelId: "test/cancel-err",
      onCancel: () => Promise.reject(new Error("already finished")),
    });
    extension({ model: failingCancel.model, storage });
    await S.cancelJobStep({ modelId: "test/cancel-err", operation: { id: "op_x" }, warnings: [] });
    eq(failingCancel.cancelCalls.length, 1);

    await putFile(storage, "inputs/s1.png", H.PNG_BYTES, "image/png");
    await putFile(storage, "videos/keep.mp4");
    await S.cleanupStagedInputsStep(["inputs/s1.png"]);
    deq(storage.keys(), ["videos/keep.mp4"]);
  });

  test("runVideoWorkflowTask covers all 8 webhook, fallback, local polling, sync, timeout, abort, and cleanup scenarios", async () => {
    const h1 = createHarness({ staged: ["inputs/a.png"] });
    const p1 = runTask(h1.deps);
    await h1.waitSleep(1);
    deq(h1.events, ["createWebhook", "getConflict:start", "getConflict:done", "submit"]);
    deq(h1.sleeps, [R.WEBHOOK_FALLBACK_POLL_MS]);
    h1.push({ id: "ok", valid: true });
    deq([(await p1).progress.length, h1.disposed(), h1.cleaned], [1, 1, [["inputs/a.png"]]]);

    const h2 = createHarness();
    const p2 = runTask(h2.deps);
    await h2.waitSleep(1);
    h2.push({ id: "bad", valid: false });
    await h2.waitRead(2);
    deq([h2.checks(), h2.sleeps], [0, [R.WEBHOOK_FALLBACK_POLL_MS]]);
    h2.push({ id: "ok", valid: true });
    const r2 = await p2;
    deq([r2.progress.length, r2.progress[0].attempt], [1, 1]);

    const hSpam = createHarness();
    const pSpam = runTask(hSpam.deps);
    await hSpam.waitSleep(1);
    for (let i = 0; i < R.MAX_INVALID_WEBHOOK_DELIVERIES; i += 1)
      hSpam.push({ id: `f${i}`, valid: false });
    await hSpam.waitSleep(2);
    deq([hSpam.disposed(), hSpam.sleeps], [1, [R.WEBHOOK_FALLBACK_POLL_MS, 5_000]]);
    hSpam.wakeSleep(1);
    eq((await pSpam).output.jobId, "j1");

    const checkEv = async (i: number) =>
      i === 0 ? pendingRes(["Replicating"]) : doneRes("j1", ["Done"]);
    const hEv = createHarness({ staged: ["inputs/ev.png"], check: checkEv });
    const pEv = runTask(hEv.deps);
    await hEv.waitSleep(1);
    hEv.push({ id: "early", valid: true });
    await hEv.waitSleep(2);
    eq(hEv.disposed(), 1);
    hEv.wakeSleep(1);
    deq((await pEv).output.warnings, ["Done", "Replicating"]);

    const checkFb = async (i: number) => (i === 0 ? pendingRes(["Queued"]) : doneRes());
    const hFb = createHarness({ staged: ["inputs/fb.png"], timeoutMs: 300_000, check: checkFb });
    const pFb = runTask(hFb.deps);
    await hFb.waitSleep(1);
    hFb.wakeSleep(0);
    await hFb.waitSleep(2);
    hFb.wakeSleep(1);
    deq([(await pFb).progress[1].elapsedSeconds, hFb.disposed()], [20, 1]);

    const localOpts = { metadataUrl: "http://127.0.0.1:3000", useWebhook: false, autoSleep: true };
    const local = createHarness({
      ...localOpts,
      staged: ["inputs/l.png"],
      check: async (i) => (i < 2 ? pendingRes(["Rendering"]) : doneRes()),
    });
    deq((await runTask(local.deps)).output.warnings, ["Rendering"]);
    deq([local.whCalls(), local.sleeps], [0, [5_000, 5_000, 5_000]]);

    const syncH = createHarness({ submitResult: { kind: "completed", output: outOf("j_sync") } });
    deq([(await runTask(syncH.deps)).progress, syncH.disposed(), syncH.checks()], [[], 1, 0]);

    const edge = createHarness({
      ...localOpts,
      staged: ["inputs/t.png"],
      intervalMs: 10_000,
      timeoutMs: 4_000,
      check: async () => pendingRes(),
    });
    await failStep(() => runTask(edge.deps), /timed out after 4000ms/);
    assert.ok(edge.checks() >= 1);
    deq(edge.cleaned, [["inputs/t.png"]]);

    const ac = new AbortController();
    const abH = createHarness({
      staged: ["inputs/ab.png"],
      check: async () => pendingRes(),
      onCancel: () => Promise.reject(new Error("cancel failed best-effort")),
    });
    const abP = runTask(abH.deps, mkCtx({ signal: ac.signal }));
    await abH.waitSleep(1);
    ac.abort(new Error("user cancelled"));
    await assert.rejects(() => abP, /user cancelled/);
    deq([abH.disposed(), abH.cleaned, abH.cancelled.length], [1, [["inputs/ab.png"]], 1]);
    eq(abH.cancelled[0].jobId, "j1");

    const disabledWh = createHarness({
      metadataUrl: "https://agent.example.com",
      webhookDisabled: true,
      useWebhook: false,
      autoSleep: true,
      check: async (i) => (i === 0 ? pendingRes([], 0.45) : doneRes()),
    });
    const disabledRes = await runTask(disabledWh.deps);
    eq(disabledWh.whCalls(), 0);
    deq(
      disabledRes.progress.map((p) => [p.elapsedSeconds, p.progress]),
      [
        [0, undefined],
        [5, 0.45],
      ],
    );
    eq(T.formatGenerateProgressLabel(disabledRes.progress[1]), "Generating video (45%, 5s)");

    const subErr = createHarness({ submitError: new FatalError("submit failed") });
    await failStep(() => runTask(subErr.deps), /submit failed/);
    deq([subErr.disposed(), subErr.cleaned], [1, []]);

    const chkErr = createHarness({
      staged: ["inputs/ce.png"],
      check: () => Promise.reject(new FatalError("provider rejected")),
    });
    const chkP = runTask(chkErr.deps);
    await chkErr.waitSleep(1);
    chkErr.push({ id: "d1", valid: true });
    await failStep(() => chkP, /provider rejected/);
    deq([chkErr.disposed(), chkErr.cleaned], [1, [["inputs/ce.png"]]]);
  });
});

describe("slackVideoRenderer", () => {
  const buildView = H.buildSettledCallView;
  const mkSlackCtx = (
    view: ReturnType<typeof H.buildSettledCallView>["view"],
    state: Record<string, unknown>,
    onUpload: (
      files: readonly { data: unknown; filename: string }[],
      opts?: { readonly initialComment?: string },
    ) => Promise<void>,
  ) => H.createFakeSlackCtx(view, state, { uploadFiles: onUpload });

  const replyFact = {
    sessionId: "s1",
    timestamp: "2026-11-26T00:00:01.000Z",
    type: "content.completed" as const,
    position: { seq: 3 },
    data: { kind: "text" as const, phase: "reply" as const, partId: "p1", value: "Here it is" },
  };

  test("uploads completed videos after reply, deduplicates replays, handles immediate/custom mount, and guards limits/errors", async () => {
    assert.throws(() => slackVideoRenderer({ maxBytes: 0 }), RangeError);
    const storage = inMemory();
    await putFile(storage, "videos/2026-11-26/clip.mp4", H.MP4_BYTES, "video/mp4");
    await putFile(storage, "videos/2026-11-26/big.mp4", new Uint8Array(64).fill(1), "video/mp4");

    const order: string[] = [];
    const uploaded: { filename: string; bytes: number }[] = [];
    const state: Record<string, unknown> = {};
    const renderer = slackVideoRenderer({ storage });
    const ev = renderer.events!;
    const out1 = {
      status: "completed",
      model: "bytedance/seedance-2.5-flash",
      videos: [
        {
          storageKey: "videos/2026-11-26/clip.mp4",
          mediaType: "video/mp4",
          bytes: H.MP4_BYTES.byteLength,
        },
      ],
    };
    const { view: v1, settled: s1 } = buildView("c1", "video__generate", "completed", out1);
    const ctx1 = mkSlackCtx(v1, state, async (files) => {
      order.push("upload");
      for (const f of files)
        uploaded.push({ filename: f.filename, bytes: (f.data as Uint8Array).byteLength });
    });

    await ev["call.settled"]!(s1, ctx1, async () => void order.push("settled:next"));
    eq(uploaded.length, 0);
    await ev["content.completed"]!(replyFact, ctx1, async () => void order.push("reply:next"));
    deq(order, ["settled:next", "reply:next", "upload"]);
    deq(uploaded, [{ filename: "clip.mp4", bytes: H.MP4_BYTES.byteLength }]);

    await ev["call.settled"]!(s1, ctx1, async () => undefined);
    await ev["content.completed"]!(replyFact, ctx1, async () => undefined);
    eq(uploaded.length, 1);

    const turnState: Record<string, unknown> = {};
    const turnUploads: string[] = [];
    const { view: v2, settled: s2 } = buildView("c2", "video__generate", "completed", out1);
    const ctx2 = mkSlackCtx(v2, turnState, async (files) => {
      for (const f of files) turnUploads.push(f.filename);
    });
    await ev["call.settled"]!(s2, ctx2, async () => undefined);
    eq(turnUploads.length, 0);
    const turnFact = {
      sessionId: "s1",
      timestamp: "2026-11-26T00:00:02.000Z",
      type: "turn.settled" as const,
      position: { seq: 4 },
      data: { turnId: "t1", outcome: "completed" as const },
    };
    await ev["turn.settled"]!(turnFact, ctx2, async () => undefined);
    deq(turnUploads, ["clip.mp4"]);

    const errs: string[] = [];
    const immUploads: string[] = [];
    const imm = slackVideoRenderer({
      storage,
      mount: "clip",
      timing: "immediate",
      maxBytes: 32,
      onError: (e, c) => void errs.push(`${c.callId}:${c.storageKey}:${String(e)}`),
    });
    const { view: v3, settled: s3 } = buildView("c3", "clip__generate", "completed", {
      videos: [
        { storageKey: "videos/2026-11-26/big.mp4", mediaType: "video/mp4", bytes: 64 },
        { storageKey: "videos/2026-11-26/clip.mp4", mediaType: "video/mp4" },
      ],
    });
    const ctx3 = mkSlackCtx(v3, {}, async (files) => {
      for (const f of files) immUploads.push(f.filename);
      throw new Error("missing_scope");
    });
    await imm.events!["call.settled"]!(s3, ctx3, async () => undefined);
    deq(immUploads, ["clip.mp4"]);
    eq(errs.length, 2);
    assert.match(errs[0], /c3:videos\/2026-11-26\/big\.mp4:Error:.*exceeds maxBytes \(32\)/);
    assert.match(errs[1], /c3:videos\/2026-11-26\/clip\.mp4:Error: missing_scope/);

    const { view: vSkip, settled: sSkip } = buildView("c4", "video__generate", "failed");
    const skipUploads: string[] = [];
    await imm.events!["call.settled"]!(
      sSkip,
      mkSlackCtx(vSkip, {}, async (files) => void skipUploads.push(files[0].filename)),
      async () => undefined,
    );
    eq(skipUploads.length, 0);

    const preOrder: string[] = [];
    const reqCalls: [string, unknown][] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const len = init?.body instanceof Uint8Array ? init.body.byteLength : 0;
      preOrder.push(`post:${String(url)}:${len}`);
      return new Response("OK", { status: 200 });
    };
    try {
      const typedPreCtx = H.createFakeSlackCtx(
        v1,
        {},
        {
          channelId: "C123",
          threadTs: "1700.1",
          codeChannel: false,
          request: async (op: string, body: unknown) => {
            reqCalls.push([op, body]);
            preOrder.push(`req:${op}`);
            return op === "files.getUploadURLExternal"
              ? {
                  ok: true,
                  upload_url: "https://files.slack.com/upload/v1/abc",
                  file_id: "F_PRE_1",
                }
              : { ok: true };
          },
          uploadFiles: async () => assert.fail("should not fall back to uploadFiles"),
        },
      );
      const preEv = slackVideoRenderer({ storage }).events!;
      await preEv["call.settled"]!(s1, typedPreCtx, async () => void preOrder.push("settled:next"));
      deq(preOrder, [
        "settled:next",
        "req:files.getUploadURLExternal",
        `post:https://files.slack.com/upload/v1/abc:${H.MP4_BYTES.byteLength}`,
      ]);
      await preEv["content.completed"]!(
        replyFact,
        typedPreCtx,
        async () => void preOrder.push("reply:next"),
      );
      deq(preOrder, [
        "settled:next",
        "req:files.getUploadURLExternal",
        `post:https://files.slack.com/upload/v1/abc:${H.MP4_BYTES.byteLength}`,
        "reply:next",
        "req:files.completeUploadExternal",
      ]);
      deq(reqCalls[1], [
        "files.completeUploadExternal",
        {
          channel_id: "C123",
          files: [{ id: "F_PRE_1", title: "clip.mp4" }],
          thread_ts: "1700.1",
        },
      ]);

      const fallbackUploads: string[] = [];
      const typedBadCtx = H.createFakeSlackCtx(
        v1,
        {},
        {
          channelId: "C123",
          threadTs: "1700.1",
          codeChannel: false,
          request: async () => ({
            ok: true,
            upload_url: "https://evil.example.com/upload",
            file_id: "F_BAD",
          }),
          uploadFiles: async (files: readonly { filename: string }[]) =>
            void fallbackUploads.push(files[0].filename),
        },
      );
      await preEv["call.settled"]!(s1, typedBadCtx, async () => undefined);
      await preEv["content.completed"]!(replyFact, typedBadCtx, async () => undefined);
      deq(fallbackUploads, ["clip.mp4"]);

      const codeUploads: string[] = [];
      const typedCodeCtx = H.createFakeSlackCtx(
        v1,
        {},
        {
          channelId: "C123",
          threadTs: "",
          codeChannel: true,
          request: async () => assert.fail("code channels must not pre-upload"),
          uploadFiles: async (files: readonly { filename: string }[]) =>
            void codeUploads.push(files[0].filename),
        },
      );
      await preEv["call.settled"]!(s1, typedCodeCtx, async () => undefined);
      await preEv["content.completed"]!(replyFact, typedCodeCtx, async () => undefined);
      deq(codeUploads, ["clip.mp4"]);
    } finally {
      globalThis.fetch = origFetch;
    }

    const otherStorage = inMemory();
    await putFile(otherStorage, "videos/2026-11-26/other.mp4", H.MP4_BYTES, "video/mp4");
    const sharedState: Record<string, unknown> = {};
    const sharedUploads: string[] = [];
    const { view: vA, settled: sA } = buildView("cA", "video__generate", "completed", out1);
    const { view: vB, settled: sB } = buildView("cB", "clip__generate", "completed", {
      videos: [{ storageKey: "videos/2026-11-26/other.mp4", mediaType: "video/mp4" }],
    });
    const onShared = async (files: readonly { filename: string }[]) =>
      void sharedUploads.push(files[0].filename);
    const evA = slackVideoRenderer({ storage }).events!;
    const evB = slackVideoRenderer({ storage: otherStorage, mount: "clip" }).events!;
    await evA["call.settled"]!(sA, mkSlackCtx(vA, sharedState, onShared), async () => undefined);
    await evB["call.settled"]!(sB, mkSlackCtx(vB, sharedState, onShared), async () => undefined);
    const sharedCtx = mkSlackCtx(vA, sharedState, onShared);
    await evA["content.completed"]!(replyFact, sharedCtx, async () => undefined);
    await evB["content.completed"]!(replyFact, sharedCtx, async () => undefined);
    deq(sharedUploads, ["clip.mp4", "other.mp4"]);
  });

  test("auto-shares extension storage, observes generate/publish/keyframe, respects publish:false and includeKeyframes, formats filenames/captions, and reports storage errors", async () => {
    const storage = inMemory();
    await putFile(storage, "videos/s1/v1.mp4", H.MP4_BYTES, "video/mp4");
    await putFile(storage, "videos/s1/v2.mp4", H.MP4_BYTES, "video/mp4");
    await putFile(storage, "videos/s1/kf1.png", H.PNG_BYTES, "image/png");
    await putFile(storage, "videos/s1/oversized.mp4", new Uint8Array(64).fill(2), "video/mp4");
    extension({ storage });

    const uploads: { filename: string; initialComment?: string }[] = [];
    const onUpload = async (
      files: readonly { data: unknown; filename: string }[],
      opts?: { readonly initialComment?: string },
    ) => {
      for (const f of files) {
        uploads.push({
          filename: f.filename,
          ...(opts?.initialComment && { initialComment: opts.initialComment }),
        });
      }
    };

    const autoEv = slackVideoRenderer({ timing: "immediate" }).events!;
    const calls: readonly [string, string, JsonValue][] = [
      [
        "c-draft",
        "video__generate",
        {
          status: "completed",
          publish: false,
          videos: [{ storageKey: "videos/s1/v1.mp4", mediaType: "video/mp4" }],
        },
      ],
      [
        "c-gen",
        "video__generate",
        {
          status: "completed",
          videos: [
            { storageKey: "videos/s1/v1.mp4", mediaType: "video/mp4", name: "Scene 1 Intro" },
          ],
        },
      ],
      [
        "c-kf",
        "video__keyframe",
        {
          status: "completed",
          publish: true,
          keyframes: [
            { storageKey: "videos/s1/kf1.png", mediaType: "image/png", name: "Hero Board" },
          ],
        },
      ],
      [
        "c-pub-single",
        "video__publish",
        {
          status: "published",
          publish: true,
          title: "Final Cut",
          caption: "Ready for review",
          videos: [{ storageKey: "videos/s1/v1.mp4", mediaType: "video/mp4" }],
        },
      ],
      [
        "c-pub-multi",
        "video__publish",
        {
          status: "published",
          publish: true,
          caption: "Two angles",
          videos: [
            { storageKey: "videos/s1/v1.mp4", mediaType: "video/mp4", name: "Angle A" },
            { storageKey: "videos/s1/v2.mp4", mediaType: "video/mp4", name: "Angle B" },
          ],
        },
      ],
    ];
    for (const [id, tool, output] of calls) {
      const { view, settled } = buildView(id, tool, "completed", output);
      await autoEv["call.settled"]!(settled, mkSlackCtx(view, {}, onUpload), async () => undefined);
    }
    deq(uploads, [
      { filename: "scene-1-intro.mp4" },
      { filename: "hero-board.png" },
      { filename: "final-cut.mp4", initialComment: "Ready for review" },
      { filename: "angle-a.mp4", initialComment: "Two angles" },
      { filename: "angle-b.mp4" },
    ]);

    const noKfUploads: string[] = [];
    const noKfEv = slackVideoRenderer({ timing: "immediate", includeKeyframes: false }).events!;
    for (const [id, tool, output] of [calls[2], calls[3]] as const) {
      const { view, settled } = buildView(id, tool, "completed", output);
      await noKfEv["call.settled"]!(
        settled,
        mkSlackCtx(view, {}, async (files) => void noKfUploads.push(files[0].filename)),
        async () => undefined,
      );
    }
    deq(noKfUploads, ["final-cut.mp4"]);

    const preReqCalls: [string, unknown][] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("OK", { status: 200 });
    try {
      const { view: vPub, settled: sPub } = buildView(
        "c-pre-cap",
        "video__publish",
        "completed",
        calls[3][2],
      );
      const preCtx = H.createFakeSlackCtx(
        vPub,
        {},
        {
          channelId: "C99",
          threadTs: "1700.9",
          codeChannel: false,
          request: async (op: string, body: unknown) => {
            preReqCalls.push([op, body]);
            return op === "files.getUploadURLExternal"
              ? {
                  ok: true,
                  upload_url: "https://files.slack.com/upload/v1/cap",
                  file_id: "F_CAP_1",
                }
              : { ok: true };
          },
          uploadFiles: async () => assert.fail("unexpected fallback"),
        },
      );
      const preEv = slackVideoRenderer().events!;
      await preEv["call.settled"]!(sPub, preCtx, async () => undefined);
      await preEv["content.completed"]!(replyFact, preCtx, async () => undefined);
      deq(preReqCalls[1], [
        "files.completeUploadExternal",
        {
          channel_id: "C99",
          files: [{ id: "F_CAP_1", title: "final-cut.mp4" }],
          thread_ts: "1700.9",
          initial_comment: "Ready for review",
        },
      ]);
    } finally {
      globalThis.fetch = origFetch;
    }

    const storageErrs: string[] = [];
    const errEv = slackVideoRenderer({
      timing: "immediate",
      maxBytes: 32,
      onError: (e, c) => void storageErrs.push(`${c.callId}:${c.storageKey}:${String(e)}`),
    }).events!;
    const { view: vErrs, settled: sErrs } = buildView("c-errs", "video__generate", "completed", {
      videos: [
        { storageKey: "videos/s1/missing.mp4", mediaType: "video/mp4" },
        { storageKey: "videos/s1/oversized.mp4", mediaType: "video/mp4" },
      ],
    });
    await errEv["call.settled"]!(
      sErrs,
      mkSlackCtx(vErrs, {}, async () => assert.fail("should not upload errored items")),
      async () => undefined,
    );
    eq(storageErrs.length, 2);
    assert.match(storageErrs[0], /c-errs:videos\/s1\/missing\.mp4:Error:.*not found in storage/);
    assert.match(
      storageErrs[1],
      /c-errs:videos\/s1\/oversized\.mp4:Error:.*exceeds maxBytes \(32\)/,
    );

    extension({ storage: false });
    const noStorageErrs: string[] = [];
    const noStorageEv = slackVideoRenderer({
      timing: "immediate",
      onError: (e, c) => void noStorageErrs.push(`${c.callId}:${c.storageKey}:${String(e)}`),
    }).events!;
    const { view: vNoSt, settled: sNoSt } = buildView("c-nost", "video__generate", "completed", {
      videos: [{ storageKey: "videos/s1/v1.mp4", mediaType: "video/mp4" }],
    });
    await noStorageEv["call.settled"]!(
      sNoSt,
      mkSlackCtx(vNoSt, {}, async () => assert.fail("should not upload without storage")),
      async () => undefined,
    );
    eq(noStorageErrs.length, 1);
    assert.match(
      noStorageErrs[0],
      /c-nost:videos\/s1\/v1\.mp4:Error: Configured video storage does not implement get\(\)\./,
    );
  });
});
