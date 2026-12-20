import { describe, expect, it } from "vitest";

import { hasInternalRefScheme } from "#attachments/url-refs.js";
import { parseSessionMessageBody } from "#eve-channel/request.js";
import { createFetchHandler } from "#hosts/runtime/fetch-handler.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { emitNdjsonFrame } from "#protocol/session-http.js";
import { createScriptedModel } from "#testing/scripted-model.js";

describe("/eve/v1 HTTP parity between createFetchHandler and eveChannel", () => {
  const buildHandler = () => {
    const runtime = createAgent({
      defaultTools: false,
      instructions: "Parity test agent.",
      model: createScriptedModel(() => "ok").model,
      modelContextWindowTokens: 128_000,
      name: "parity-http-agent",
    });
    return createFetchHandler(runtime, { public: true });
  };

  it.each([
    {
      body: { answers: [{ decision: "approved", interactionId: "int_1" }], message: "hello" },
      name: "rejects simultaneous message and answers",
    },
    {
      body: { message: "hello", turnPolicy: "invalid-policy" },
      name: "rejects invalid turnPolicy",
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
    }
  });

  it("passes through and returns inbox on createFetchHandler matching eveChannel", async () => {
    const handler = buildHandler();
    const body = { inbox: "triage", message: "hello" };
    const fetchRes = await handler(
      new Request("https://example.test/api/eve/v1/session/s-inbox", {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );
    expect(fetchRes.status).toBe(202);
    const json = (await fetchRes.json()) as { readonly inbox?: string; readonly ok: boolean };
    expect(json.ok).toBe(true);
    expect(json.inbox).toBe("triage");

    const parsed = parseSessionMessageBody(body);
    expect(parsed).not.toBeInstanceOf(Response);
    if (!(parsed instanceof Response)) {
      expect(parsed.inbox).toBe("triage");
    }
  });

  it("blocks eve-blob: in hasInternalRefScheme and frames NDJSON cleanly", () => {
    expect(hasInternalRefScheme("eve-blob:abc123")).toBe(true);
    expect(hasInternalRefScheme("https://example.com/file.png")).toBe(false);
    const frame = new TextDecoder().decode(emitNdjsonFrame({ ok: true, seq: 1 }));
    expect(frame).toBe('{"ok":true,"seq":1}\n');
  });
});
