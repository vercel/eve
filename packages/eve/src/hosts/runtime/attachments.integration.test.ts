import { sessionTables } from "#protocol/session-projection/session-view.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { createFetchHandler } from "#hosts/runtime/fetch-handler.js";
import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import { storage as kvStorage } from "#hosts/runtime/fenced-strategy.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import type { PlatformBlobStore } from "#hosts/storage/blobs.js";
import { bytesToBase64 } from "#shared/bytes.js";
import { createScriptedModel } from "#testing/scripted-model.js";

const dirs: string[] = [];
const runtimes: ReturnType<typeof createAgent>[] = [];
const mktemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

function trackRuntime(runtime: ReturnType<typeof createAgent>): void {
  runtimes.push(runtime);
}

function readPersistedRows(
  dbPath: string,
): { readonly key: string; readonly len: number; readonly value: string }[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT key, length(value) AS len, value FROM eve_kv WHERE key LIKE 'session:%' OR key LIKE 'chunk:%'",
      )
      .all() as { readonly key: string; readonly len: number; readonly value: string }[];
  } finally {
    db.close();
  }
}

afterEach(async () => {
  for (const runtime of runtimes.splice(0).reverse()) {
    await runtime.close().catch(() => undefined);
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function createSpyBlobStore() {
  const map = new Map<string, Uint8Array>();
  let putCalls = 0;
  let getCalls = 0;
  let seq = 0;
  const store: PlatformBlobStore = {
    async get(ref) {
      getCalls += 1;
      const bytes = map.get(ref.id);
      if (bytes === undefined) throw new Error(`Missing blob ${ref.id}`);
      return new Uint8Array(bytes);
    },
    async put(bytes) {
      putCalls += 1;
      const id = `eve-blob-test${++seq}`;
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
      const sha256 = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
      map.set(id, new Uint8Array(bytes));
      return { bytes: bytes.byteLength, id, sha256 };
    },
  };
  return {
    get getCalls() {
      return getCalls;
    },
    get putCalls() {
      return putCalls;
    },
    store,
  };
}

async function waitForSettled(
  runtime: ReturnType<typeof createAgent>,
  sessionId: string,
  afterTurnId?: string,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const snap = await runtime.session(sessionId).snapshot();
    const latest = sessionTables(snap.view).session.latestTurnId;
    if (
      latest !== undefined &&
      latest !== afterTurnId &&
      sessionTables(snap.view).turns[latest]?.status === "settled"
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for session "${sessionId}" to settle.`);
}

describe("binary attachments, PlatformBlobStore spill, and IDOR-gated blob reads", () => {
  it("handles multipart/form-data upload, spills >64KB payload to PlatformBlobStore, rehydrates for model, and gates GET /blobs/:blobId", async () => {
    const payload = new Uint8Array(96 * 1024);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;

    const dbPath = join(mktemp("eve-p3-sqlite-blobs-"), "sessions.db");
    const spyBlobs = createSpyBlobStore();
    const scripted = createScriptedModel(["Received your image attachment."]);

    const rt = createAgent(
      {
        instructions: "Inspect uploaded attachments.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
      },
      { storage: kvStorage(createSqliteStorage(dbPath), { blobs: spyBlobs.store }) },
    );
    trackRuntime(rt);

    const handler = createFetchHandler(rt, {
      authorize: (req) => {
        const auth = req.headers.get("authorization");
        if (auth === "Bearer alice") return { id: "alice" };
        if (auth === "Bearer bob") return { id: "bob" };
        return null;
      },
      canAccessSession: (sessionId, caller) => sessionId.startsWith(`${caller.id}-`),
    });

    const form = new FormData();
    form.set("text", "Describe this uploaded diagram");
    form.set("file", new File([payload], "diagram.png", { type: "image/png" }));

    const uploadRes = await handler(
      new Request("https://app.test/eve/v1/session/alice-s1", {
        body: form,
        headers: { authorization: "Bearer alice" },
        method: "POST",
      }),
    );
    expect(uploadRes.status).toBe(202);
    const uploadBody = (await uploadRes.json()) as {
      readonly blobs?: readonly {
        readonly blobId: string;
        readonly bytes: number;
        readonly url: string;
      }[];
      readonly ok: boolean;
    };
    expect(uploadBody.ok).toBe(true);
    expect(uploadBody.blobs).toHaveLength(1);
    expect(uploadBody.blobs![0]!.bytes).toBe(payload.byteLength);
    expect(spyBlobs.putCalls).toBe(1);

    await waitForSettled(rt, "alice-s1");
    expect(spyBlobs.getCalls).toBeGreaterThanOrEqual(1);

    const modelPrompt = scripted.calls[0]?.prompt ?? [];
    const userMsg = modelPrompt.find((m) => m.role === "user");
    expect(userMsg).toBeDefined();
    const parts = Array.isArray(userMsg?.content) ? userMsg.content : [];
    const filePart = parts.find((part) => part.type === "file");
    expect(filePart).toBeDefined();
    expect(filePart?.mediaType).toBe("image/png");
    expect(filePart?.data.type).toBe("data");
    const fileData =
      filePart?.data.type === "data" && filePart.data.data instanceof Uint8Array
        ? filePart.data.data
        : undefined;
    expect(fileData).toBeInstanceOf(Uint8Array);
    expect(fileData?.byteLength).toBe(payload.byteLength);
    expect(fileData?.[0]).toBe(payload[0]);
    expect(fileData?.[payload.length - 1]).toBe(payload[payload.length - 1]);

    const blobPath = uploadBody.blobs![0]!.url;

    const unauthRes = await handler(new Request(`https://app.test${blobPath}`, { method: "GET" }));
    expect(unauthRes.status).toBe(401);

    const forbiddenRes = await handler(
      new Request(`https://app.test${blobPath}`, {
        headers: { authorization: "Bearer bob" },
        method: "GET",
      }),
    );
    expect(forbiddenRes.status).toBe(403);

    const crossSessionRes = await handler(
      new Request(
        `https://app.test/eve/v1/session/alice-other/blobs/${uploadBody.blobs![0]!.blobId}`,
        {
          headers: { authorization: "Bearer alice" },
          method: "GET",
        },
      ),
    );
    expect(crossSessionRes.status).toBe(404);

    const ownerRes = await handler(
      new Request(`https://app.test${blobPath}`, {
        headers: { authorization: "Bearer alice" },
        method: "GET",
      }),
    );
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.headers.get("content-type")).toBe("image/png");
    expect(ownerRes.headers.get("x-content-type-options")).toBe("nosniff");
    const downloaded = new Uint8Array(await ownerRes.arrayBuffer());
    expect(downloaded).toEqual(payload);

    const rows = readPersistedRows(dbPath);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.len).toBeLessThan(8 * 1024);
    }

    const persistedMessages = rows
      .filter((row) => row.key.startsWith("chunk:"))
      .flatMap(
        (row) =>
          JSON.parse(row.value) as readonly {
            readonly content?: unknown;
            readonly role?: unknown;
          }[],
      );
    const persistedFilePart = persistedMessages
      .filter((message) => message.role === "user" && Array.isArray(message.content))
      .flatMap((message) => message.content as readonly Record<string, unknown>[])
      .find((part) => part.type === "file");
    expect(persistedFilePart?.source).toEqual({
      kind: "blob",
      ref: expect.stringMatching(/^eve-blob:\/\/attachment\/alice-s1\//),
    });

    const turn1Id = sessionTables((await rt.session("alice-s1").snapshot()).view).session
      .latestTurnId;
    await rt.close();

    const reloadedScripted = createScriptedModel(["Still have your diagram."]);
    const reloadedRt = createAgent(
      {
        instructions: "Inspect uploaded attachments.",
        model: reloadedScripted.model,
        modelContextWindowTokens: 128_000,
      },
      { storage: kvStorage(createSqliteStorage(dbPath), { blobs: spyBlobs.store }) },
    );
    trackRuntime(reloadedRt);
    const reloadedHandler = createFetchHandler(reloadedRt, { public: true });
    const turn2Res = await reloadedHandler(
      new Request("https://app.test/eve/v1/session/alice-s1", {
        body: JSON.stringify({ message: "Confirm you can still read the diagram." }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(turn2Res.status).toBe(202);
    await waitForSettled(reloadedRt, "alice-s1", turn1Id);

    const reloadedUserMsg = (reloadedScripted.calls[0]?.prompt ?? []).find(
      (m) => m.role === "user",
    );
    const reloadedFilePart = (
      Array.isArray(reloadedUserMsg?.content) ? reloadedUserMsg.content : []
    ).find((part) => part.type === "file");
    const reloadedData =
      reloadedFilePart?.data.type === "data" && reloadedFilePart.data.data instanceof Uint8Array
        ? reloadedFilePart.data.data
        : undefined;
    expect(reloadedData).toEqual(payload);
  });

  it("spills >64KB JSON image/file parts on vercel({ dataDir }) via worldStreamBlobs and rejects oversized uploads with 413", async () => {
    const dataDir = mktemp("eve-p3-world-blobs-");
    const bigPdf = new Uint8Array(80 * 1024);
    bigPdf.fill(0x25);
    const scripted = createScriptedModel(["Summarized your PDF."]);

    const rt = createAgent(
      {
        instructions: "Summarize uploaded PDFs.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
      },
      { storage: vercel({ dataDir }) },
    );
    trackRuntime(rt);

    const handler = createFetchHandler(rt, {
      attachments: {
        maxFileBytes: 100 * 1024,
        maxTotalBytes: 120 * 1024,
        spillThresholdBytes: 64 * 1024,
      },
      public: true,
    });

    const res = await handler(
      new Request("https://app.test/eve/v1/session/w-blob-1", {
        body: JSON.stringify({
          message: [
            { text: "Read this PDF", type: "text" },
            {
              data: `data:application/pdf;base64,${bytesToBase64(bigPdf)}`,
              filename: "report.pdf",
              mediaType: "application/pdf",
              type: "file",
            },
          ],
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      readonly blobs?: readonly { readonly blobId: string; readonly url: string }[];
    };
    expect(body.blobs).toHaveLength(1);

    await waitForSettled(rt, "w-blob-1");
    const userMsg = scripted.calls[0]?.prompt.find((m) => m.role === "user");
    const filePart = (Array.isArray(userMsg?.content) ? userMsg.content : []).find(
      (part) => part.type === "file",
    );
    expect(filePart?.mediaType).toBe("application/pdf");
    expect(filePart?.data.type).toBe("data");
    const pdfData =
      filePart?.data.type === "data" && filePart.data.data instanceof Uint8Array
        ? filePart.data.data
        : undefined;
    expect(pdfData).toBeInstanceOf(Uint8Array);
    expect(pdfData?.byteLength).toBe(bigPdf.byteLength);

    const blobGet = await handler(
      new Request(`https://app.test${body.blobs![0]!.url}`, { method: "GET" }),
    );
    expect(blobGet.status).toBe(200);
    expect(new Uint8Array(await blobGet.arrayBuffer())).toEqual(bigPdf);

    const oversized = new Uint8Array(110 * 1024);
    const tooBigJson = await handler(
      new Request("https://app.test/eve/v1/session/w-blob-1", {
        body: JSON.stringify({
          message: [
            {
              image: `data:image/png;base64,${bytesToBase64(oversized)}`,
              type: "image",
            },
          ],
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(tooBigJson.status).toBe(413);

    const oversizedForm = new FormData();
    oversizedForm.set(
      "file",
      new File([oversized], "huge.bin", { type: "application/octet-stream" }),
    );
    const tooBigForm = await handler(
      new Request("https://app.test/eve/v1/session/w-blob-1", {
        body: oversizedForm,
        method: "POST",
      }),
    );
    expect(tooBigForm.status).toBe(413);

    const forgedInternalUri = await handler(
      new Request("https://app.test/eve/v1/session/w-blob-1", {
        body: JSON.stringify({
          message: [
            {
              data: "eve-blob://other-session/eve-blob-abc?bytes=10&sha256=deadbeef",
              mediaType: "text/plain",
              type: "file",
            },
          ],
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(forgedInternalUri.status).toBe(400);
  });

  it("sandboxes active HTML/SVG blob responses as attachments to prevent stored XSS", async () => {
    const rt = createAgent(
      {
        model: createScriptedModel(["Got SVG."]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: kvStorage(createSqliteStorage(":memory:")) },
    );
    trackRuntime(rt);
    const handler = createFetchHandler(rt, { public: true });

    const svgBytes = new TextEncoder().encode("<svg onload=alert(1)></svg>");
    const form = new FormData();
    form.set("file", new File([svgBytes], "icon.svg", { type: "image/svg+xml" }));
    const res = await handler(
      new Request("https://app.test/eve/v1/session/s-svg", { body: form, method: "POST" }),
    );
    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      readonly blobs?: readonly { readonly url: string }[];
    };
    const blobRes = await handler(
      new Request(`https://app.test${body.blobs![0]!.url}`, { method: "GET" }),
    );
    expect(blobRes.status).toBe(200);
    expect(blobRes.headers.get("content-security-policy")).toBe("sandbox");
    expect(blobRes.headers.get("content-disposition")).toContain("attachment");
    expect(blobRes.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("rejects remote URL attachments on createFetchHandler so attachment byte limits cannot be bypassed", async () => {
    const rt = createAgent(
      {
        instructions: "Receive files.",
        model: createScriptedModel(["Never called."]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: kvStorage(createSqliteStorage(":memory:")) },
    );
    trackRuntime(rt);
    const handler = createFetchHandler(rt, {
      attachments: { maxFileBytes: 128, maxTotalBytes: 256 },
      public: true,
    });
    const res = await handler(
      new Request("https://app.test/eve/v1/session/s-url-reject", {
        body: JSON.stringify({
          message: [
            { text: "Inspect remote file", type: "text" },
            {
              data: "https://example.com/huge.bin",
              mediaType: "application/octet-stream",
              type: "file",
            },
          ],
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(res.status).toBe(400);
  });
});
