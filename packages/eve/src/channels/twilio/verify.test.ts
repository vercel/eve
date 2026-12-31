import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import { WebhookBodyTooLargeError } from "#channel/webhook-verify.js";
import { verifyTwilioInbound } from "#channels/twilio/routing.js";
import {
  buildTwilioSignatureBase,
  resolveTwilioAuthToken,
  signTwilioRequest,
  verifyTwilioRequest,
} from "#channels/twilio/verify.js";

const AUTH_TOKEN = "test-auth-token";

function signedRequest(input: {
  readonly url?: string;
  readonly body: URLSearchParams;
  readonly authToken?: string;
  readonly signature?: string;
  readonly omitSignature?: boolean;
}): Request {
  const url = input.url ?? "https://example.com/eve/v1/twilio/messages?foo=bar";
  const signature =
    input.signature ??
    signTwilioRequest({
      authToken: input.authToken ?? AUTH_TOKEN,
      params: input.body,
      url,
    });
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
  };
  if (!input.omitSignature) headers["x-twilio-signature"] = signature;
  return new Request(url, { body: input.body, headers, method: "POST" });
}

describe("buildTwilioSignatureBase", () => {
  it("uses the exact URL and sorted POST parameters", () => {
    const params = new URLSearchParams();
    params.set("Body", "hello");
    params.set("From", "+15551234567");
    params.set("AccountSid", "AC123");

    expect(buildTwilioSignatureBase("https://example.com/twilio?x=1", params)).toBe(
      "https://example.com/twilio?x=1AccountSidAC123BodyhelloFrom+15551234567",
    );
  });

  it("matches the direct HMAC-SHA1/base64 calculation", () => {
    const params = new URLSearchParams({ Body: "hello", From: "+15551234567" });
    const base = buildTwilioSignatureBase("https://example.com/twilio", params);

    expect(
      signTwilioRequest({ authToken: AUTH_TOKEN, params, url: "https://example.com/twilio" }),
    ).toBe(createHmac("sha1", AUTH_TOKEN).update(base).digest("base64"));
  });
});

describe("verifyTwilioRequest", () => {
  it("returns the raw body and params when the signature matches", async () => {
    const body = new URLSearchParams({ Body: "hello", From: "+15551234567", To: "+15557654321" });
    const req = signedRequest({ body });

    await expect(verifyTwilioRequest(req, { authToken: AUTH_TOKEN })).resolves.toMatchObject({
      body: body.toString(),
    });
  });

  it("rejects when the signature was computed with another token", async () => {
    const body = new URLSearchParams({ Body: "hello", From: "+15551234567" });
    const req = signedRequest({ authToken: "wrong-token", body });

    await expect(verifyTwilioRequest(req, { authToken: AUTH_TOKEN })).rejects.toThrow(
      "signature mismatch",
    );
  });

  it("rejects when the signature header is missing", async () => {
    const body = new URLSearchParams({ Body: "hello", From: "+15551234567" });
    const req = signedRequest({ body, omitSignature: true });

    await expect(verifyTwilioRequest(req, { authToken: AUTH_TOKEN })).rejects.toThrow(
      "missing X-Twilio-Signature",
    );
  });

  it("accepts a public webhook URL override for proxy/tunnel deployments", async () => {
    const body = new URLSearchParams({ Body: "hello", From: "+15551234567" });
    const publicUrl = "https://public.example.com/twilio/messages";
    const signature = signTwilioRequest({ authToken: AUTH_TOKEN, params: body, url: publicUrl });
    const req = signedRequest({
      body,
      signature,
      url: "http://127.0.0.1:3000/twilio/messages",
    });

    await expect(
      verifyTwilioRequest(req, { authToken: AUTH_TOKEN, webhookUrl: publicUrl }),
    ).resolves.toMatchObject({ body: body.toString() });
  });

  it("rejects Twilio webhook bodies over 1 MiB before signature verification", async () => {
    const oversized = `Body=${"a".repeat(1024 * 1024 + 16)}`;
    const req = new Request("https://example.com/eve/v1/twilio/messages", {
      body: oversized,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": "fake-sig",
      },
      method: "POST",
    });

    await expect(verifyTwilioRequest(req, { authToken: AUTH_TOKEN })).rejects.toThrow(
      WebhookBodyTooLargeError,
    );

    const req2 = new Request("https://example.com/eve/v1/twilio/messages", {
      body: oversized,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": "fake-sig",
      },
      method: "POST",
    });
    await expect(
      verifyTwilioInbound(req2, { allowFrom: "*", credentials: { authToken: AUTH_TOKEN } }),
    ).resolves.toBeNull();
  });

  it("verifies GET webhooks over the URL and returns query parameters", async () => {
    const url = "https://example.com/eve/v1/twilio/messages?Body=hello&From=%2B15551234567";
    const signature = signTwilioRequest({
      authToken: AUTH_TOKEN,
      params: new URLSearchParams(),
      url,
    });
    const req = new Request(url, {
      headers: { "x-twilio-signature": signature },
      method: "GET",
    });

    const verified = await verifyTwilioRequest(req, { authToken: AUTH_TOKEN });
    expect(verified.body).toBe("");
    expect(verified.params.get("Body")).toBe("hello");
    expect(verified.params.get("From")).toBe("+15551234567");
  });

  it("preserves incoming GET query parameters when webhookUrl is a static string and rejects modified params", async () => {
    const publicBase = "https://public.example.com/eve/v1/twilio/messages";
    const query = "?Body=hello&From=%2B15551234567";
    const validSignature = signTwilioRequest({
      authToken: AUTH_TOKEN,
      params: new URLSearchParams(),
      url: `${publicBase}${query}`,
    });
    const validReq = new Request(`http://127.0.0.1:3000/eve/v1/twilio/messages${query}`, {
      headers: { "x-twilio-signature": validSignature },
      method: "GET",
    });

    const verified = await verifyTwilioRequest(validReq, {
      authToken: AUTH_TOKEN,
      webhookUrl: publicBase,
    });
    expect(verified.params.get("Body")).toBe("hello");
    expect(verified.params.get("From")).toBe("+15551234567");

    const emptyParamSignature = signTwilioRequest({
      authToken: AUTH_TOKEN,
      params: new URLSearchParams(),
      url: publicBase,
    });
    const modifiedReq = new Request(
      "http://127.0.0.1:3000/eve/v1/twilio/messages?Body=altered&From=%2B15550000001",
      {
        headers: { "x-twilio-signature": emptyParamSignature },
        method: "GET",
      },
    );
    await expect(
      verifyTwilioRequest(modifiedReq, {
        authToken: AUTH_TOKEN,
        webhookUrl: publicBase,
      }),
    ).rejects.toThrow("signature mismatch");
  });

  it("rejects GET webhooks when a webhookUrl override has a different query string than the request", async () => {
    const signedUrl = "https://public.example.com/eve/v1/twilio/messages?foo=bar";
    const signature = signTwilioRequest({
      authToken: AUTH_TOKEN,
      params: new URLSearchParams(),
      url: signedUrl,
    });
    const req = new Request(
      "http://127.0.0.1:3000/eve/v1/twilio/messages?foo=bar&From=%2B15550000001&Body=extra",
      {
        headers: { "x-twilio-signature": signature },
        method: "GET",
      },
    );

    await expect(
      verifyTwilioRequest(req, {
        authToken: AUTH_TOKEN,
        webhookUrl: () => signedUrl,
      }),
    ).rejects.toThrow("signature mismatch");
  });

  it("supports static GET webhookUrl with static query params and rejects mismatched or altered params", async () => {
    const configured = "https://public.example.com/eve/v1/twilio/messages?channel=support";
    const fullUrl = `${configured}&Body=hello&From=%2B15551234567`;
    const validSignature = signTwilioRequest({
      authToken: AUTH_TOKEN,
      params: new URLSearchParams(),
      url: fullUrl,
    });
    const validReq = new Request(
      "http://127.0.0.1:3000/eve/v1/twilio/messages?channel=support&Body=hello&From=%2B15551234567",
      {
        headers: { "x-twilio-signature": validSignature },
        method: "GET",
      },
    );

    const verified = await verifyTwilioRequest(validReq, {
      authToken: AUTH_TOKEN,
      webhookUrl: configured,
    });
    expect(verified.params.get("channel")).toBe("support");
    expect(verified.params.get("Body")).toBe("hello");

    const baseOnlySignature = signTwilioRequest({
      authToken: AUTH_TOKEN,
      params: new URLSearchParams(),
      url: configured,
    });
    await expect(
      verifyTwilioRequest(
        new Request("http://127.0.0.1:3000/eve/v1/twilio/messages?channel=support&Body=altered", {
          headers: { "x-twilio-signature": baseOnlySignature },
          method: "GET",
        }),
        { authToken: AUTH_TOKEN, webhookUrl: configured },
      ),
    ).rejects.toThrow("signature mismatch");

    const wrongChannelUrl =
      "https://public.example.com/eve/v1/twilio/messages?channel=other&Body=hello";
    const wrongChannelSig = signTwilioRequest({
      authToken: AUTH_TOKEN,
      params: new URLSearchParams(),
      url: wrongChannelUrl,
    });
    await expect(
      verifyTwilioRequest(
        new Request("http://127.0.0.1:3000/eve/v1/twilio/messages?channel=other&Body=hello", {
          headers: { "x-twilio-signature": wrongChannelSig },
          method: "GET",
        }),
        { authToken: AUTH_TOKEN, webhookUrl: configured },
      ),
    ).rejects.toThrow("signature mismatch");
  });

  it("preserves explicit :443 port and raw path bytes while stripping fragments on GET webhookUrl", async () => {
    const publicBase = "https://public.example.com:443/eve/v1/twilio/messages";
    const query = "?Body=hello&From=%2B15551234567";
    const signature = signTwilioRequest({
      authToken: AUTH_TOKEN,
      params: new URLSearchParams(),
      url: `${publicBase}${query}`,
    });
    const req = new Request(`http://127.0.0.1:3000/eve/v1/twilio/messages${query}`, {
      headers: { "x-twilio-signature": signature },
      method: "GET",
    });

    const verified = await verifyTwilioRequest(req, {
      authToken: AUTH_TOKEN,
      webhookUrl: `${publicBase}#ignored`,
    });
    expect(verified.params.get("Body")).toBe("hello");
  });
  it.each([
    ["an empty string", ""],
    ["whitespace only", "   "],
    ["a callback returning an empty string", async () => ""],
    ["a callback returning whitespace", async () => "  \t "],
  ])("rejects an auth token that resolves to %s", async (_label, authToken) => {
    await expect(resolveTwilioAuthToken(authToken)).rejects.toThrow("TWILIO_AUTH_TOKEN");

    const body = new URLSearchParams({ Body: "hello", From: "+15551234567" });
    const req = signedRequest({ body, signature: "fake-sig" });
    await expect(verifyTwilioRequest(req, { authToken })).rejects.toThrow("TWILIO_AUTH_TOKEN");
  });

  it.each(["", "   "])(
    "rejects empty or whitespace authToken in signTwilioRequest (%j)",
    (token) => {
      expect(() =>
        signTwilioRequest({
          authToken: token,
          params: new URLSearchParams(),
          url: "https://example.com/twilio",
        }),
      ).toThrow("TWILIO_AUTH_TOKEN");
    },
  );
});
