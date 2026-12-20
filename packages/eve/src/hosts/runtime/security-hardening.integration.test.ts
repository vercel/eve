import { DEFAULT_SLEEP } from "#tools/core-default-tools.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { ContextContainer } from "#context/container.js";
import { NOOP_ATTACHMENTS } from "#context/core-host.js";
import { renderDefaultAttachment } from "#execution/attachments/harness.js";
import { createRuntimeAttachmentStager } from "#hosts/runtime/attachments.js";
import { createChannelHandler } from "#hosts/runtime/channel-route.js";
import { memory } from "#hosts/runtime/fenced-strategy.js";
import { createFetchHandler } from "#hosts/runtime/fetch-handler.js";
import { getRuntimeBackend } from "#hosts/runtime/internal.js";
import { postgres, sqlite } from "#hosts/runtime/node-strategies.js";
import { createQueueHandler } from "#hosts/runtime/queue-handler.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import { sha256Hex, type BlobRef, type PlatformBlobStore } from "#hosts/storage/blobs.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { defineChannel, POST } from "#public/channels/index.js";
import {
  ConnectionAuthorizationRequiredError,
  defineInteractiveAuthorization,
  defineOpenAPIConnection,
} from "#public/connections/index.js";
import { createScriptedModel } from "#testing/scripted-model.js";

const dirs: string[] = [];
const mktemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { force: true, recursive: true });
  }
});

function createSpyBlobStore(): {
  readonly raw: Map<string, Uint8Array>;
  readonly store: PlatformBlobStore;
} {
  const raw = new Map<string, Uint8Array>();
  let seq = 0;
  return {
    raw,
    store: {
      async delete(id) {
        raw.delete(id);
      },
      async get(ref) {
        const bytes = raw.get(ref.id);
        if (bytes === undefined) throw new Error("missing");
        return bytes;
      },
      async put(bytes) {
        seq += 1;
        const id = `eve-blob-spy${seq}`;
        const copy = new Uint8Array(bytes);
        raw.set(id, copy);
        const ref: BlobRef = { bytes: copy.byteLength, id, sha256: await sha256Hex(copy) };
        return ref;
      },
    },
  };
}

function createChunkedStreamRequest(
  url: string,
  chunkSize: number,
  chunkCount: number,
  headers: Record<string, string> = {},
): { readonly pulls: () => number; readonly request: Request } {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled >= chunkCount) {
          controller.close();
          return;
        }
        pulled += 1;
        controller.enqueue(new Uint8Array(chunkSize).fill(0x61));
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request(url, {
    body,
    duplex: "half",
    headers,
    method: "POST",
  } as RequestInit);
  return { pulls: () => pulled, request };
}

const trackedRuntimes: ReturnType<typeof createAgent>[] = [];
function trackAgent(...args: Parameters<typeof createAgent>): ReturnType<typeof createAgent> {
  const rt = createAgent(...args);
  trackedRuntimes.push(rt);
  return rt;
}
afterEach(async () => {
  for (const rt of trackedRuntimes.splice(0).reverse()) {
    await rt.close().catch(() => undefined);
  }
});

describe("embedded runtime security and correctness hardening", () => {
  it("blocks cross-session blob IDOR on both KV and vercel() strategies even when ref is forged", async () => {
    const dataDir = mktemp("eve-sec-blob-idor-");
    for (const [label, sessions] of [
      ["memory", memory()],
      ["vercel", vercel({ dataDir })],
    ] as const) {
      const rt = trackAgent(
        {
          model: createScriptedModel(["ok"]).model,
          modelContextWindowTokens: 128_000,
        },
        { storage: sessions },
      );
      const backend = getRuntimeBackend(rt);
      const record = await backend.blobs!.put({
        bytes: new TextEncoder().encode(`victim-secret-${label}`),
        filename: "secret.txt",
        mediaType: "text/plain",
        sessionId: "session-victim",
      });
      const ref: BlobRef = {
        bytes: record.bytes,
        id: record.blobId,
        sha256: record.sha256,
      };

      const crossSession = await backend.blobs!.get({
        blobId: record.blobId,
        ref,
        sessionId: "session-attacker",
      });
      expect(crossSession, label).toBeUndefined();

      const tampered = await backend.blobs!.get({
        blobId: record.blobId,
        ref: { ...ref, sha256: "0".repeat(64) },
        sessionId: "session-victim",
      });
      expect(tampered, label).toBeUndefined();

      const handler = createFetchHandler(rt, { public: true });
      const httpCross = await handler(
        new Request(
          `https://eve.test/eve/v1/session/session-attacker/blobs/${encodeURIComponent(record.blobId)}`,
        ),
      );
      expect(httpCross.status, label).toBe(404);

      const stager = createRuntimeAttachmentStager(NOOP_ATTACHMENTS, () => backend.blobs);
      const [staged] = await stager.hydrateSandboxAttachments(
        [
          {
            content: [
              {
                data: `eve-blob://attachment/session-victim/${record.blobId}?bytes=${record.bytes}&sha256=${record.sha256}`,
                filename: "secret.txt",
                mediaType: "text/plain",
                type: "file",
              },
            ],
            role: "user",
          },
        ],
        new ContextContainer(),
        renderDefaultAttachment,
      );
      expect(JSON.stringify(staged)).toContain("not accessible");
      expect(JSON.stringify(staged)).not.toContain(`victim-secret-${label}`);
      await rt.close();
    }
  });

  it("blocks all internal URI schemes on createFetchHandler", async () => {
    const rt = trackAgent(
      {
        model: createScriptedModel(["ok"]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    const fetchHandler = createFetchHandler(rt, { public: true });

    const forbiddenUris = [
      "eve-blob://attachment/s1/eve-blob-1?bytes=4&sha256=aaaa",
      "eve-url:https://internal.local/secret",
      "eve-sandbox://workspace/secret.txt",
      "eve-chat-sdk-file://att-1",
    ];

    for (const uri of forbiddenUris) {
      const r1 = await fetchHandler(
        new Request("https://eve.test/eve/v1/session/s1", {
          body: JSON.stringify({
            message: [{ data: uri, mediaType: "text/plain", type: "file" }],
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(r1.status, uri).toBe(400);
    }

    await rt.close();
  });

  it("enforces strict inline allowlist + CSP sandbox on blob responses (blocking XML/HTML/SVG XSS)", async () => {
    const rt = trackAgent(
      {
        model: createScriptedModel(["ok", "ok", "ok"]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    const backend = getRuntimeBackend(rt);
    const handler = createFetchHandler(rt, { public: true });

    const xml = await backend.blobs!.put({
      bytes: new TextEncoder().encode(
        "<script xmlns='http://www.w3.org/1999/xhtml'>alert(1)</script>",
      ),
      filename: "evil.xml",
      mediaType: "application/xml",
      sessionId: "xss-1",
    });
    const xmlRes = await handler(
      new Request(`https://eve.test/eve/v1/session/xss-1/blobs/${xml.blobId}`),
    );
    expect(xmlRes.status).toBe(200);
    expect(xmlRes.headers.get("content-security-policy")).toBe("sandbox");
    expect(xmlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(xmlRes.headers.get("content-disposition")).toContain("attachment;");

    const png = await backend.blobs!.put({
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      filename: "ok.png",
      mediaType: "image/png",
      sessionId: "xss-1",
    });
    const pngRes = await handler(
      new Request(`https://eve.test/eve/v1/session/xss-1/blobs/${png.blobId}`),
    );
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-security-policy")).toBe("sandbox");
    expect(pngRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pngRes.headers.get("content-disposition")).toContain("inline;");

    await rt.close();
  });

  it("prevents unauthenticated OAuth callbackBaseUrl poisoning and cross-tenant latching", async () => {
    const callbackUrls: string[] = [];
    const conn = defineOpenAPIConnection({
      auth: defineInteractiveAuthorization({
        async completeAuthorization() {
          return { token: "ok" };
        },
        async getToken() {
          throw new ConnectionAuthorizationRequiredError("demo");
        },
        async startAuthorization({ callbackUrl }) {
          callbackUrls.push(callbackUrl);
          return {
            challenge: {
              kind: "oauth",
              url: `https://idp.example.test/authorize?redirect_uri=${encodeURIComponent(callbackUrl)}`,
            },
          };
        },
      }),
      baseUrl: "https://api.example.test",
      description: "Demo API",
      spec: {
        info: { title: "Demo", version: "1.0.0" },
        openapi: "3.1.0",
        paths: {
          "/ping": {
            get: {
              operationId: "ping",
              responses: { "200": { description: "ok" } },
            },
          },
        },
      },
    });
    const rt = trackAgent(
      {
        connections: { demo: conn },
        model: createScriptedModel([
          { toolCall: { id: "c-a", input: { input: {}, name: "demo__ping" }, name: "eve__tool" } },
          { toolCall: { id: "c-b", input: { input: {}, name: "demo__ping" }, name: "eve__tool" } },
        ]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    const handler = createFetchHandler(rt, {
      authorize(req) {
        const token = req.headers.get("authorization");
        if (token === "Bearer legit-a") return { id: "user-a" };
        if (token === "Bearer legit-b") return { id: "user-b" };
        return null;
      },
      canAccessSession: "any",
    });

    const poison = await handler(
      new Request("https://evil.attacker.test/api/agent/eve/v1/session", {
        body: JSON.stringify({ message: "hi", sessionId: "s-legit-a" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(poison.status).toBe(401);

    const aRes = await handler(
      new Request("https://tenant-a.example/api/agent/eve/v1/session", {
        body: JSON.stringify({ message: "hi", sessionId: "s-legit-a" }),
        headers: {
          authorization: "Bearer legit-a",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );
    expect(aRes.status).toBe(202);
    for (let i = 0; i < 40; i += 1) {
      if ((await rt.session("s-legit-a").snapshot()).pending.length > 0) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const snapA = await rt.session("s-legit-a").snapshot();
    const signInA = snapA.pending.find((item) => item.request.kind === "sign-in");
    expect(signInA?.request.signIn?.url).toContain(
      encodeURIComponent("https://tenant-a.example/api/agent/eve/v1/connections/demo/callback/"),
    );

    const bRes = await handler(
      new Request("https://tenant-b.example/api/agent/eve/v1/session", {
        body: JSON.stringify({ message: "hi", sessionId: "s-legit-b" }),
        headers: {
          authorization: "Bearer legit-b",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );
    expect(bRes.status).toBe(202);
    for (let i = 0; i < 40; i += 1) {
      if ((await rt.session("s-legit-b").snapshot()).pending.length > 0) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const snapB = await rt.session("s-legit-b").snapshot();
    const signInB = snapB.pending.find((item) => item.request.kind === "sign-in");
    expect(signInB?.request.signIn?.url).toContain(
      encodeURIComponent("https://tenant-b.example/api/agent/eve/v1/connections/demo/callback/"),
    );
    expect(callbackUrls.every((u) => !u.includes("evil.attacker.test"))).toBe(true);

    await rt.close();
  });

  it("enforces fail-closed queue wake webhooks, chunked 413 caps, auth-before-body, and single authorize()", async () => {
    const pglite = await PGlite.create();
    const closedRt = trackAgent(
      {
        model: createScriptedModel(["ok"]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: postgres(pglite, { listen: false, table: "eve_wake_closed" }) },
    );
    const closedQueue = createQueueHandler(closedRt);
    const deniedNoSecret = await closedQueue(
      new Request("https://eve.test/wake", { method: "POST" }),
    );
    expect(deniedNoSecret.status).toBe(503);
    await closedRt.close();

    const secretRt = trackAgent(
      {
        model: createScriptedModel(["ok"]).model,
        modelContextWindowTokens: 128_000,
      },
      {
        storage: postgres(pglite, {
          listen: false,
          table: "eve_wake_secret",
          wakeSecret: "s3cr3t-wake",
        }),
      },
    );
    const secretQueue = createQueueHandler(secretRt);
    expect(
      (await secretQueue(new Request("https://eve.test/wake", { method: "POST" }))).status,
    ).toBe(401);
    const oversizedWake = createChunkedStreamRequest("https://eve.test/wake", 20 * 1024, 10, {
      authorization: "Bearer s3cr3t-wake",
    });
    expect((await secretQueue(oversizedWake.request)).status).toBe(413);
    expect(oversizedWake.pulls()).toBeLessThan(10);
    expect(
      (
        await secretQueue(
          new Request("https://eve.test/wake", {
            headers: { authorization: "Bearer s3cr3t-wake" },
            method: "POST",
          }),
        )
      ).status,
    ).toBe(200);
    await secretRt.close();
    await pglite.close();

    let authCalls = 0;
    const rt = trackAgent(
      {
        model: createScriptedModel(["ok"]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    const handler = createFetchHandler(rt, {
      attachments: { maxFiles: 1, maxTotalBytes: 64 },
      authorize(req) {
        authCalls += 1;
        return req.headers.get("authorization") === "Bearer ok" ? { id: "u1" } : null;
      },
      canAccessSession: "any",
    });

    const unauthStream = createChunkedStreamRequest("https://eve.test/eve/v1/session", 1024, 100, {
      "content-type": "application/json",
    });
    const unauthRes = await handler(unauthStream.request);
    expect(unauthRes.status).toBe(401);
    expect(unauthStream.pulls()).toBe(0);

    const chunkedTooBig = createChunkedStreamRequest(
      "https://eve.test/eve/v1/session/s1",
      32 * 1024,
      10,
      {
        authorization: "Bearer ok",
        "content-type": "application/json",
      },
    );
    expect((await handler(chunkedTooBig.request)).status).toBe(413);

    authCalls = 0;
    const form = new FormData();
    form.set(
      "message",
      JSON.stringify([
        { data: "data:text/plain;base64,QUFB", mediaType: "text/plain", type: "file" },
      ]),
    );
    form.append("file", new File(["BBB"], "b.txt", { type: "text/plain" }));
    const multiRes = await handler(
      new Request("https://eve.test/eve/v1/session", {
        body: form,
        headers: { authorization: "Bearer ok" },
        method: "POST",
      }),
    );
    expect(multiRes.status).toBe(400);
    expect(authCalls).toBe(1);

    await rt.close();
  });

  it("encrypts custom PlatformBlobStore attachments and KV spills when encryption: { key } is set", async () => {
    const key = crypto.getRandomValues(new Uint8Array(32));
    const spy = createSpyBlobStore();
    const pglite = await PGlite.create();

    const rt = trackAgent(
      {
        model: createScriptedModel(["ok"]).model,
        modelContextWindowTokens: 128_000,
      },
      {
        storage: postgres(pglite, {
          blobs: spy.store,
          encryption: { key },
          listen: false,
          spillThresholdBytes: 256,
          table: "eve_enc_custom_blobs",
        }),
      },
    );

    const backend = getRuntimeBackend(rt);
    const marker = "TOP-SECRET-UPLOAD-CONTENT";
    const rec = await backend.blobs!.put({
      bytes: new TextEncoder().encode(marker),
      filename: "note.txt",
      mediaType: "text/plain",
      sessionId: "enc-s1",
    });

    const rawUpload = spy.raw.get(rec.blobId)!;
    expect(new TextDecoder().decode(rawUpload.subarray(0, 4))).toBe("encb");
    expect(new TextDecoder().decode(rawUpload)).not.toContain(marker);

    const loaded = await backend.blobs!.get({ blobId: rec.blobId, sessionId: "enc-s1" });
    expect(new TextDecoder().decode(loaded!.bytes)).toBe(marker);

    const spillMarker = `SPILL-SECRET-${"Z".repeat(512)}`;
    const delivery = await rt.session("enc-s1").send(spillMarker);
    await delivery.result();

    expect(spy.raw.size).toBeGreaterThanOrEqual(2);
    for (const storedBytes of spy.raw.values()) {
      expect(new TextDecoder().decode(storedBytes.subarray(0, 4))).toBe("encb");
      expect(new TextDecoder().decode(storedBytes)).not.toContain("SPILL-SECRET-");
    }

    await rt.close();
    await pglite.close();
  });

  it("sweeps due alarms after cold start when using resolveAgent", async () => {
    const dbPath = join(mktemp("eve-sec-sweep-"), "sessions.db");
    let clock = 10_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const rt1 = trackAgent(
        () => ({
          model: createScriptedModel([
            { toolCall: { id: "c-nap", input: { seconds: 5 }, name: "sleep" } },
            "Awake!",
          ]).model,
          modelContextWindowTokens: 128_000,
          tools: { sleep: DEFAULT_SLEEP },
        }),
        { storage: sqlite(dbPath) },
      );

      const d1 = await rt1.session("cold-sleep-1").send("nap for 5s");
      for (let i = 0; i < 40; i += 1) {
        const snap = await rt1.session("cold-sleep-1").snapshot();
        if (
          Object.values(sessionTables(snap.view).calls).some((c) => c.capability.name === "sleep")
        )
          break;
        await new Promise((r) => setTimeout(r, 10));
      }
      await rt1.close();

      clock += 10_000;
      const rt2 = trackAgent(
        () => ({
          model: createScriptedModel(["Awake!"]).model,
          modelContextWindowTokens: 128_000,
          tools: { sleep: DEFAULT_SLEEP },
        }),
        { storage: sqlite(dbPath) },
      );
      const woken = await rt2.wakeDueSessions();
      expect(woken).toEqual(["cold-sleep-1"]);
      const finalSnap = await rt2.session("cold-sleep-1").snapshot();
      expect(sessionTables(finalSnap.view).session.status).not.toBe("ended");
      expect(d1.sessionId).toBe("cold-sleep-1");
      await rt2.close();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("fails closed in runtime.run() when Standard Schema validation rejects output", async () => {
    const schema = z
      .object({ count: z.number().int() })
      .refine((v) => v.count % 2 === 0, { message: "count must be even" });
    const rt = trackAgent(
      {
        model: createScriptedModel([
          { toolCall: { id: "c-out", input: { count: 3 }, name: REPLY_TOOL_NAME } },
        ]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );

    const result = await rt.run("produce count", { outputSchema: schema });
    expect(result.status).toBe("failed");
    expect(result.data).toBeUndefined();
    if (result.status === "failed") {
      expect(result.error.code).toBe("invalid_structured_output");
      expect(result.error.message).toContain("count must be even");
    }
    await rt.close();
  });

  it("walks continuation generations across cold restarts and 3 consecutive resets in createChannelRoute", async () => {
    const dbPath = join(mktemp("eve-sec-ch-reset-"), "channels.db");
    const makeChannel = () =>
      defineChannel({
        routes: [
          POST("/webhook", async (req, { from }) => {
            const payload = (await req.json()) as {
              readonly action: "reset" | "send";
              readonly thread: string;
              readonly text?: string;
            };
            if (payload.action === "reset") {
              await from(payload.thread).end();
              return Response.json({ reset: true });
            }
            const sent = await from(payload.thread).send(payload.text ?? "hi", { auth: null });
            return Response.json({ sessionId: sent.sessionId });
          }),
        ],
      });

    const post = (route: ReturnType<typeof createChannelHandler>, body: unknown) =>
      route(
        new Request("https://eve.test/webhook", {
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      ).then((r) => r.json() as Promise<{ readonly sessionId?: string; readonly reset?: boolean }>);

    const rt1 = trackAgent(
      {
        model: createScriptedModel(["r0", "r1", "r2"]).model,
        modelContextWindowTokens: 128_000,
      },
      { channels: { chat: makeChannel() }, storage: sqlite(dbPath) },
    );
    const ch1 = createChannelHandler(rt1, "chat");
    const s0 = (await post(ch1, { action: "send", text: "m0", thread: "t1" })).sessionId!;
    await post(ch1, { action: "reset", thread: "t1" });
    const s1 = (await post(ch1, { action: "send", text: "m1", thread: "t1" })).sessionId!;
    await post(ch1, { action: "reset", thread: "t1" });
    const s2 = (await post(ch1, { action: "send", text: "m2", thread: "t1" })).sessionId!;
    await post(ch1, { action: "reset", thread: "t1" });
    expect(new Set([s0, s1, s2]).size).toBe(3);
    await rt1.close();

    const rt2 = trackAgent(
      {
        model: createScriptedModel(["r3"]).model,
        modelContextWindowTokens: 128_000,
      },
      { channels: { chat: makeChannel() }, storage: sqlite(dbPath) },
    );
    const ch2 = createChannelHandler(rt2, "chat");
    const s3 = (await post(ch2, { action: "send", text: "m3", thread: "t1" })).sessionId!;
    expect([s0, s1, s2]).not.toContain(s3);
    expect(s3.endsWith("_3")).toBe(true);
    await rt2.close();
  });
});
