import { createHmac } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

const { oidcVerify } = vi.hoisted(() => ({ oidcVerify: vi.fn() }));

vi.mock("#channel/auth/same-environment-oidc.js", () => ({
  sameEnvironmentVercelOidc: () => oidcVerify,
}));

import { isCompiledChannel } from "#channel/compiled-channel.js";
import { isHttpRouteDefinition } from "#channel/routes.js";
import { mockChannelContext } from "#testing/mocks/mock-channel-operations.js";
import { mockAgentRouteArgs } from "#testing/mocks/mock-route-args.js";
import { resendChannel, type ResendChannelConfig } from "#channels/resend/index.js";
import { signResendPayload } from "#channels/resend/verify.js";

const SECRET = `whsec_${Buffer.from("resend-test-secret").toString("base64")}`;

function receivedEmail(overrides: Record<string, unknown> = {}) {
  return {
    authentication: { dkim: "pass", dmarc: "pass", spf: "pass" },
    from: "Alice <alice@example.com>",
    headers: { references: "<root@example.com>" },
    id: "em_1",
    message_id: "<reply@example.com>",
    subject: "Re: Invoice",
    text: "Can you resend the invoice?",
    to: ["agent@acme.com"],
    ...overrides,
  };
}

function setup(config: Partial<ResendChannelConfig> = {}, email = receivedEmail()) {
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === "GET") return Response.json(email);
    return Response.json({ id: "sent_1" });
  });
  const channel = resendChannel({
    allowFrom: "@example.com",
    api: { fetch },
    credentials: { apiKey: "re_test", webhookSecret: SECRET },
    fromAddress: "agent@acme.com",
    fromName: "Agent",
    ...config,
  });
  return { channel, fetch };
}

function unsignedWebhook(from: string, headers: Record<string, string> = {}): Request {
  return new Request("https://agent.example.com/eve/v1/resend", {
    body: JSON.stringify({ data: { email_id: "em_1", from }, type: "email.received" }),
    headers,
    method: "POST",
  });
}

function webhook(from: string, secret = SECRET): Request {
  const body = JSON.stringify({ data: { email_id: "em_1", from }, type: "email.received" });
  const id = "msg_1";
  const timestamp = String(Math.floor(Date.now() / 1000));
  return new Request("https://agent.example.com/eve/v1/resend", {
    body,
    headers: {
      "svix-id": id,
      "svix-signature": `v1,${signResendPayload({ body, id, secret, timestamp })}`,
      "svix-timestamp": timestamp,
    },
    method: "POST",
  });
}

async function post(compiled: unknown, request: Request) {
  if (!isCompiledChannel(compiled)) throw new Error("Expected a compiled channel.");
  const route = compiled.routes.find((candidate) => candidate.method === "POST");
  if (!route || !isHttpRouteDefinition(route)) throw new Error("No POST route.");
  const send = vi.fn();
  const pending: Promise<unknown>[] = [];
  const response = await route.handler(request, {
    ...mockAgentRouteArgs(),
    attachSession: vi.fn() as never,
    ...mockChannelContext(send),
    to: vi.fn() as never,
    params: {},
    requestIp: null,
    waitUntil: (promise: Promise<unknown>) => pending.push(promise),
  });
  await Promise.all(pending);
  return { response, send };
}

describe("resendChannel", () => {
  beforeEach(() => {
    oidcVerify.mockReset();
  });

  it("dispatches a received email to the thread's session", async () => {
    const { channel } = setup();
    const { response, send } = await post(channel, webhook("Alice <alice@example.com>"));

    expect(response.status).toBe(202);
    expect(send).toHaveBeenCalledWith(
      "alice@example.com:<root@example.com>",
      expect.objectContaining({
        idempotencyKey: "resend:em_1",
        message: "Can you resend the invoice?",
        state: {
          address: "alice@example.com",
          references: ["<root@example.com>", "<reply@example.com>"],
          subject: "Re: Invoice",
        },
      }),
    );
  });

  it("rejects a webhook with a bad signature", async () => {
    const { channel, fetch } = setup();
    const { response } = await post(channel, webhook("alice@example.com", `whsec_${btoa("x")}`));

    expect(response.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ignores senders outside allowFrom without fetching the email", async () => {
    const { channel, fetch } = setup();
    const { response, send } = await post(channel, webhook("mallory@evil.test"));

    expect(response.status).toBe(204);
    expect(fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("drops an email that failed DMARC by default", async () => {
    const { channel } = setup(
      {},
      receivedEmail({ authentication: { dkim: "fail", dmarc: "fail", spf: "fail" } }),
    );
    const { send } = await post(channel, webhook("alice@example.com"));

    expect(send).not.toHaveBeenCalled();
  });

  it("replies in the thread with In-Reply-To and References", async () => {
    const { channel, fetch } = setup({
      async onEmail(ctx) {
        await ctx.resend.reply("Sent again.");
        return null;
      },
    });
    await post(channel, webhook("alice@example.com"));

    const [url, init] = fetch.mock.calls.find(([, init]) => init.method === "POST")!;
    expect(url).toBe("https://api.resend.com/emails");
    expect(JSON.parse(init.body as string)).toEqual({
      from: '"Agent" <agent@acme.com>',
      headers: {
        "Auto-Submitted": "auto-replied",
        "In-Reply-To": "<reply@example.com>",
        References: "<root@example.com> <reply@example.com>",
      },
      subject: "Re: Invoice",
      text: "Sent again.",
      to: ["alice@example.com"],
    });
  });

  it("drops an email whose DMARC result is not pass", async () => {
    const { channel } = setup(
      {},
      receivedEmail({ authentication: { dkim: "pass", dmarc: "gray", spf: "pass" } }),
    );
    const { send } = await post(channel, webhook("alice@example.com"));

    expect(send).not.toHaveBeenCalled();
  });

  it("ignores an email that was not sent to fromAddress", async () => {
    const { channel } = setup({}, receivedEmail({ to: ["billing@acme.com"] }));
    const { send } = await post(channel, webhook("alice@example.com"));

    expect(send).not.toHaveBeenCalled();
  });

  it("accepts an email that copies fromAddress", async () => {
    const { channel } = setup(
      {},
      receivedEmail({ cc: ["Agent <AGENT@acme.com>"], to: ["billing@acme.com"] }),
    );
    const { send } = await post(channel, webhook("alice@example.com"));

    expect(send).toHaveBeenCalledOnce();
  });

  it("quotes a display name that contains RFC 5322 specials", async () => {
    const { channel, fetch } = setup({
      fromName: 'Acme, "Inc."',
      async onEmail(ctx) {
        await ctx.resend.reply("Hi.");
        return null;
      },
    });
    await post(channel, webhook("alice@example.com"));

    const [, init] = fetch.mock.calls.find(([, init]) => init.method === "POST")!;
    expect(JSON.parse(init.body as string).from).toBe('"Acme, \\"Inc.\\"" <agent@acme.com>');
  });

  it("rejects a display name with a line break", () => {
    expect(() => setup({ fromName: "Agent\r\nBcc: x@evil.test" })).toThrow(/line breaks/);
  });

  it("rejects an invalid or bracketed fromAddress", () => {
    expect(() => setup({ fromAddress: "Agent <agent@acme.com>" })).toThrow(/bare email address/);
    expect(() => setup({ fromAddress: "agent@acme.com\r\nBcc: x@evil.test" })).toThrow(
      /bare email address/,
    );
    expect(() => setup({ fromAddress: "not-an-email" })).toThrow(/invalid fromAddress/);
  });

  it("ignores emails sent from fromAddress to prevent self-reply loops", async () => {
    const { channel, fetch } = setup({ allowFrom: "@acme.com" });
    const { response, send } = await post(channel, webhook("agent@acme.com"));

    expect(response.status).toBe(204);
    expect(fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("ignores automated emails with Auto-Submitted or bulk Precedence headers", async () => {
    const auto = setup(
      {},
      receivedEmail({
        headers: { "auto-submitted": "auto-replied", references: "<root@example.com>" },
      }),
    );
    expect((await post(auto.channel, webhook("alice@example.com"))).send).not.toHaveBeenCalled();

    const bulk = setup(
      {},
      receivedEmail({
        headers: { precedence: "bulk", references: "<root@example.com>" },
      }),
    );
    expect((await post(bulk.channel, webhook("alice@example.com"))).send).not.toHaveBeenCalled();
  });

  it("refreshes references and subject on follow-up deliveries without clobbering prompt state", async () => {
    const { channel } = setup();
    if (!isCompiledChannel(channel)) throw new Error("Expected a compiled channel.");
    const adapterCtx = {
      state: {
        address: "alice@example.com",
        references: ["<root@example.com>"],
        shownPromptId: "req_1",
        subject: "Invoice",
      },
    } as never;

    await channel.adapter.deliver?.(
      {
        message: "Follow-up",
        state: {
          address: "alice@example.com",
          references: ["<root@example.com>", "<agent-1@resend.dev>", "<reply-2@example.com>"],
          subject: "Re: Invoice",
        },
      },
      adapterCtx,
    );

    expect((adapterCtx as { state: unknown }).state).toEqual({
      address: "alice@example.com",
      references: ["<root@example.com>", "<agent-1@resend.dev>", "<reply-2@example.com>"],
      shownPromptId: "req_1",
      subject: "Re: Invoice",
    });
  });

  it("rejects an oversized body without a Content-Length before verifying it", async () => {
    const { channel, fetch } = setup();
    const chunk = new Uint8Array(64 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 8) return controller.close();
        sent += 1;
        controller.enqueue(chunk);
      },
    });
    const request = new Request("https://agent.example.com/eve/v1/resend", {
      body,
      duplex: "half",
      method: "POST",
    } as RequestInit);
    const { response } = await post(channel, request);

    expect(response.status).toBe(401);
    expect(sent).toBeLessThan(8);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects every webhook when the secret decodes to an empty key", async () => {
    const { channel, fetch } = setup({ credentials: { apiKey: "re_test", webhookSecret: "" } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({
      data: { email_id: "em_1", from: "alice@example.com" },
      type: "email.received",
    });
    const forged = createHmac("sha256", Buffer.alloc(0))
      .update(`msg_1.${timestamp}.${body}`)
      .digest("base64");
    const { response } = await post(
      channel,
      new Request("https://agent.example.com/eve/v1/resend", {
        body,
        headers: {
          "svix-id": "msg_1",
          "svix-signature": `v1,${forged}`,
          "svix-timestamp": timestamp,
        },
        method: "POST",
      }),
    );

    expect(response.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("accepts Vercel Connect's same-environment OIDC when no secret or verifier is set", async () => {
    oidcVerify.mockResolvedValue({ principalType: "runtime" });
    const { channel } = setup({ credentials: { apiKey: "re_test" } });
    const { response, send } = await post(
      channel,
      unsignedWebhook("alice@example.com", { authorization: "Bearer oidc" }),
    );

    expect(response.status).toBe(202);
    expect(send).toHaveBeenCalledOnce();
  });

  it("rejects a missing or cross-environment OIDC token when no secret or verifier is set", async () => {
    oidcVerify.mockResolvedValue(null);
    const { channel, fetch } = setup({ credentials: { apiKey: "re_test" } });
    const { response } = await post(channel, unsignedWebhook("alice@example.com"));

    expect(response.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("verifies Resend signatures with RESEND_WEBHOOK_SECRET when no credentials are set", async () => {
    vi.stubEnv("RESEND_WEBHOOK_SECRET", SECRET);
    try {
      const { channel } = setup({ credentials: { apiKey: "re_test" } });
      const { response, send } = await post(channel, webhook("alice@example.com"));

      expect(response.status).toBe(202);
      expect(send).toHaveBeenCalledOnce();
      expect(oidcVerify).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
