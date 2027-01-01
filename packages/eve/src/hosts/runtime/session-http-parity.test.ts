import { describe, expect, it } from "vitest";

import { hasInternalRefScheme } from "#attachments/url-refs.js";
import { parseSessionMessageBody } from "#eve-channel/request.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { storage as kvStorage } from "#hosts/runtime/fenced-strategy.js";
import { createFetchHandler } from "#hosts/runtime/fetch-handler.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import type { PlatformBlobStore } from "#hosts/storage/blobs.js";
import { emitNdjsonFrame } from "#protocol/session-http.js";
import { createScriptedModel } from "#testing/scripted-model.js";

describe("/eve/v1 HTTP parity between createFetchHandler and eveChannel", () => {
  const buildHandler = () => {
    const runtime = createAgent({
      defaultTools: false,
      instructions: "Parity test agent.",
      model: createScriptedModel(() => "ok").model,
      modelContextWindowTokens: 128_000,
    });
    return createFetchHandler(runtime, { public: true });
  };

  it.each([
    {
      body: { answers: [{ interactionId: "int_1", optionId: "approve" }], message: "hello" },
      name: "rejects simultaneous message and answers",
    },
    {
      body: { message: "hello", turnPolicy: "invalid-policy" },
      name: "rejects invalid turnPolicy",
    },
    {
      body: { message: "hello", turnPolicy: "reject" },
      name: "rejects unsupported 'reject' turnPolicy",
    },
    {
      body: { message: "hello", outputSchema: "not-an-object" },
      name: "rejects non-object outputSchema",
    },
  ])("$name with 400 on both createFetchHandler and eveChannel", async ({ body }) => {
    const handler = buildHandler();
    const fetchRes = await handler(
      new Request("https://example.test/api/eve/v1/session/s-parity", {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    const channelRes = parseSessionMessageBody(body);

    expect(fetchRes.status).toBe(400);
    expect(channelRes).toBeInstanceOf(Response);
    if (channelRes instanceof Response) {
      expect(channelRes.status).toBe(400);
      expect(await fetchRes.json()).toEqual(await channelRes.json());
    }
  });

  it.each([
    {
      body: { answers: [{ interactionId: "int_1", optionId: "approve" }], message: "" },
      name: "treats empty string message as absent alongside answers",
    },
    {
      body: { answers: [{ interactionId: "int_1", optionId: "approve" }], message: [] },
      name: "treats empty array message as absent alongside answers",
    },
  ])("$name on both createFetchHandler and eveChannel", async ({ body }) => {
    const handler = buildHandler();
    const fetchRes = await handler(
      new Request("https://example.test/api/eve/v1/session/s-empty-msg-answers", {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    const channelRes = parseSessionMessageBody(body);

    expect(fetchRes.status).toBe(202);
    expect(channelRes).not.toBeInstanceOf(Response);
  });

  it.each([
    {
      fields: {
        answers: JSON.stringify([{ decision: "approved", interactionId: "int_1" }]),
        message: "hello",
      },
      name: "rejects simultaneous message and answers in multipart session turn",
      url: "https://example.test/api/eve/v1/session/s-multipart",
    },
    {
      fields: { message: "hello", turnPolicy: "reject" },
      name: "rejects unsupported 'reject' turnPolicy in multipart session turn",
      url: "https://example.test/api/eve/v1/session/s-multipart",
    },
    {
      fields: { message: "hello", outputSchema: "[]" },
      name: "rejects array outputSchema in multipart session turn",
      url: "https://example.test/api/eve/v1/session/s-multipart",
    },
    {
      fields: { message: "hello", turnPolicy: "reject" },
      name: "rejects unsupported 'reject' turnPolicy in multipart create-session",
      url: "https://example.test/api/eve/v1/session",
    },
    {
      fields: { message: "hello", outputSchema: "[]" },
      name: "rejects array outputSchema in multipart create-session",
      url: "https://example.test/api/eve/v1/session",
    },
  ])("$name with 400", async ({ fields, url }) => {
    const handler = buildHandler();
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    const res = await handler(new Request(url, { body: form, method: "POST" }));
    expect(res.status).toBe(400);
  });

  it("does not reflect client-supplied inbox as a server-issued receipt on createFetchHandler", async () => {
    const handler = buildHandler();
    const body = { inbox: "client-supplied-inbox", message: "hello" };
    const fetchRes = await handler(
      new Request("https://example.test/api/eve/v1/session/s-inbox", {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(fetchRes.status).toBe(202);
    const json = (await fetchRes.json()) as {
      readonly deliveryId?: string;
      readonly inbox?: string;
      readonly ok: boolean;
      readonly sessionId?: string;
    };
    expect(json.ok).toBe(true);
    expect(json.sessionId).toBe("s-inbox");
    expect(typeof json.deliveryId).toBe("string");
    expect(json.inbox).toBeUndefined();
  });

  it("does not persist uploaded blobs when multipart turn fields fail validation", async () => {
    let putCalls = 0;
    const blobs: PlatformBlobStore = {
      async get() {
        throw new Error("unused");
      },
      async put(bytes) {
        putCalls += 1;
        return { bytes: bytes.byteLength, id: `blob_${putCalls}`, sha256: "0".repeat(64) };
      },
    };
    const runtime = createAgent(
      {
        defaultTools: false,
        instructions: "Parity test agent.",
        model: createScriptedModel(() => "ok").model,
        modelContextWindowTokens: 128_000,
      },
      { storage: kvStorage(createMemoryStorage(), { blobs }) },
    );
    const handler = createFetchHandler(runtime, { public: true });

    const cases: readonly { readonly fields: Record<string, string>; readonly url: string }[] = [
      {
        fields: { turnPolicy: "reject" },
        url: "https://example.test/api/eve/v1/session/s-orphan",
      },
      {
        fields: { outputSchema: "[]" },
        url: "https://example.test/api/eve/v1/session/s-orphan",
      },
      {
        fields: { answers: JSON.stringify([{ decision: "approved", interactionId: "int_1" }]) },
        url: "https://example.test/api/eve/v1/session/s-orphan",
      },
      {
        fields: { turnPolicy: "reject" },
        url: "https://example.test/api/eve/v1/session",
      },
      {
        fields: { outputSchema: "[]" },
        url: "https://example.test/api/eve/v1/session",
      },
    ];

    for (const testCase of cases) {
      const form = new FormData();
      form.set("file", new File(["hello"], "note.txt", { type: "text/plain" }));
      for (const [k, v] of Object.entries(testCase.fields)) form.set(k, v);
      const res = await handler(new Request(testCase.url, { body: form, method: "POST" }));
      expect(res.status).toBe(400);
    }
    expect(putCalls).toBe(0);
  });

  it("blocks eve-blob: in hasInternalRefScheme and frames NDJSON cleanly", () => {
    expect(hasInternalRefScheme("eve-blob:abc123")).toBe(true);
    expect(hasInternalRefScheme("https://example.com/file.png")).toBe(false);
    const frame = new TextDecoder().decode(emitNdjsonFrame({ ok: true, seq: 1 }));
    expect(frame).toBe('{"ok":true,"seq":1}\n');
  });
});
