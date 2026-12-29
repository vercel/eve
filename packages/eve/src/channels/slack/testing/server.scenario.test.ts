import http from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";

import { callSlackApi } from "#channels/slack/api.js";
import {
  createSlackSimulator,
  startSlackSimulatorServer,
  type SlackSimulatorServer,
} from "#channels/slack/testing/index.js";

let activeServer: SlackSimulatorServer | undefined;
let auxiliaryServer: http.Server | undefined;

afterEach(async () => {
  if (activeServer !== undefined) {
    await activeServer.close();
    activeServer = undefined;
  }
  if (auxiliaryServer !== undefined) {
    auxiliaryServer.closeAllConnections();
    await new Promise<void>((resolve) => auxiliaryServer!.close(() => resolve()));
    auxiliaryServer = undefined;
  }
});

function rawHttpRequest(options: {
  readonly body?: Buffer | string;
  readonly headers?: Record<string, string>;
  readonly method?: string;
  readonly path: string;
  readonly port: number;
}): Promise<{ readonly body: string; readonly statusCode: number }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        headers: options.headers,
        host: "127.0.0.1",
        method: options.method ?? "GET",
        path: options.path,
        port: options.port,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            body: Buffer.concat(chunks).toString("utf8"),
            statusCode: res.statusCode ?? 0,
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

describe("startSlackSimulatorServer", () => {
  it("rejects non-loopback hosts, concurrent double-start, DNS rebinding, bad auth, and closes cleanly after 413", async () => {
    const sim = createSlackSimulator();
    await expect(
      startSlackSimulatorServer(sim, { host: "0.0.0.0" as "127.0.0.1" }),
    ).rejects.toThrow(/127\.0\.0\.1/);
    await expect(startSlackSimulatorServer(sim, { controlToken: "short" })).rejects.toThrow(
      /control: true/i,
    );

    const firstStart = startSlackSimulatorServer(sim, {
      control: true,
      maxApiBodyBytes: 1024,
      maxUploadBytes: 64,
    });
    const concurrentStart = startSlackSimulatorServer(sim);
    activeServer = await firstStart;
    await expect(concurrentStart).rejects.toThrow(/already has a running server/i);

    const server = activeServer;

    const reboundHost = await rawHttpRequest({
      headers: { host: "evil.example" },
      method: "POST",
      path: "/api/auth.test",
      port: server.port,
    });
    expect(reboundHost.statusCode).toBe(403);

    const foreignOrigin = await rawHttpRequest({
      headers: { host: `${server.host}:${server.port}`, origin: "https://evil.example" },
      method: "POST",
      path: "/api/auth.test",
      port: server.port,
    });
    expect(foreignOrigin.statusCode).toBe(403);

    const localhostAllowed = await rawHttpRequest({
      body: JSON.stringify({}),
      headers: {
        authorization: `Bearer ${server.botToken}`,
        "content-type": "application/json",
        host: `localhost:${server.port}`,
      },
      method: "POST",
      path: "/api/auth.test",
      port: server.port,
    });
    expect(localhostAllowed.statusCode).toBe(200);

    const unauthApi = await fetch(`${server.apiBaseUrl}conversations.history`, {
      body: JSON.stringify({ channel: "C0SIMCHAN1" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(unauthApi.status).toBe(200);
    await expect(unauthApi.json()).resolves.toEqual({ error: "invalid_auth", ok: false });

    expect(
      (await fetch(`${server.origin}/uploads/not-a-valid-token`, { body: "abc", method: "POST" }))
        .status,
    ).toBe(404);
    expect(
      (
        await fetch(`${server.origin}/actions/not-a-valid-token`, {
          body: JSON.stringify({ delete_original: true }),
          headers: { "content-type": "application/json" },
          method: "POST",
        })
      ).status,
    ).toBe(401);

    const grant = await callSlackApi({
      api: server.channelOptions().api,
      body: { filename: "big.bin", length: 5 },
      botToken: server.botToken,
      operation: "files.getUploadURLExternal",
    });
    const uploadUrl = grant.upload_url as string;

    const oversized = await rawHttpRequest({
      body: Buffer.alloc(1024, 65),
      headers: { host: `${server.host}:${server.port}` },
      method: "POST",
      path: new URL(uploadUrl).pathname,
      port: server.port,
    });
    expect(oversized.statusCode).toBe(413);

    await server.close();
    activeServer = undefined;

    const secondServer = await startSlackSimulatorServer(sim);
    activeServer = secondServer;
    await server.close();
    await expect(startSlackSimulatorServer(sim)).rejects.toThrow(/already has a running server/i);
    await secondServer.close();
    activeServer = undefined;
  });

  it("supports cross-process control routes, binary seeding, loopback forwarding without redirects, and authenticated reads", async () => {
    const sim = createSlackSimulator();
    activeServer = await startSlackSimulatorServer(sim, { control: true });
    const server = activeServer;
    const authHeaders = {
      authorization: `Bearer ${server.controlToken}`,
      "content-type": "application/json",
    };

    const receivedBodies: string[] = [];
    auxiliaryServer = http.createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(307, { location: "https://example.com/blocked" });
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        receivedBodies.push(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200);
        res.end("accepted");
      });
    });
    auxiliaryServer.listen(0, "127.0.0.1");
    await once(auxiliaryServer, "listening");
    const targetPort = (auxiliaryServer.address() as { port: number }).port;

    expect((await fetch(`${server.origin}/_control/calls`)).status).toBe(401);

    const badForward = await fetch(`${server.origin}/_control/deliver`, {
      body: JSON.stringify({
        channelId: "C0SIMCHAN1",
        forward: true,
        kind: "message",
        text: "Should not be stored",
        url: "https://evil.example/webhook",
      }),
      headers: authHeaders,
      method: "POST",
    });
    expect(badForward.status).toBe(400);
    expect(sim.messages("C0SIMCHAN1")).toEqual([]);

    const redirectForward = await fetch(`${server.origin}/_control/deliver`, {
      body: JSON.stringify({
        channelId: "C0SIMCHAN1",
        forward: true,
        kind: "message",
        text: "No redirect",
        url: `http://127.0.0.1:${targetPort}/redirect`,
      }),
      headers: authHeaders,
      method: "POST",
    });
    expect(redirectForward.status).toBe(502);

    const okForward = await fetch(`${server.origin}/_control/deliver`, {
      body: JSON.stringify({
        channelId: "C0SIMCHAN1",
        files: [
          {
            bytesBase64: Buffer.from([1, 2, 3, 255]).toString("base64"),
            mediaType: "application/octet-stream",
            name: "sample.bin",
          },
        ],
        forward: true,
        kind: "message",
        text: "With attachment",
        url: `http://127.0.0.1:${targetPort}/eve/v1/slack`,
      }),
      headers: authHeaders,
      method: "POST",
    });
    expect(okForward.status).toBe(200);
    const forwardedJson = (await okForward.json()) as { body: string; status: number; ts: string };
    expect(forwardedJson.status).toBe(200);
    expect(forwardedJson.body).toBe("accepted");
    expect(receivedBodies).toHaveLength(1);
    expect(JSON.parse(receivedBodies[0]!)).toMatchObject({
      event: {
        files: [{ name: "sample.bin", url_private: expect.stringContaining(server.fileBaseUrl) }],
      },
    });

    const waitPromise = fetch(`${server.origin}/_control/wait?since=0&timeoutMs=2000`, {
      headers: { authorization: `Bearer ${server.controlToken}` },
    });
    await callSlackApi({
      api: server.channelOptions().api,
      body: {
        blocks: JSON.stringify([
          {
            actions: [
              {
                action_id: "eve_input:q1:button:0",
                text: { text: "Proceed", type: "plain_text" },
                type: "button",
                value: "yes",
              },
            ],
            type: "card",
          },
        ]),
        channel: "C0SIMCHAN1",
        text: "Proceed?",
        thread_ts: forwardedJson.ts,
      },
      botToken: server.botToken,
      operation: "chat.postMessage",
    });
    const waitJson = (await (await waitPromise).json()) as { call: { method: string } };
    expect(waitJson.call.method).toBe("chat.postMessage");

    const callsRes = await fetch(`${server.origin}/_control/calls?since=0`, {
      headers: { authorization: `Bearer ${server.controlToken}` },
    });
    expect(callsRes.status).toBe(200);
    expect(((await callsRes.json()) as { calls: Array<{ method: string }> }).calls).toHaveLength(1);

    const stateRes = await fetch(`${server.origin}/_control/state`, {
      headers: { authorization: `Bearer ${server.controlToken}` },
    });
    expect(stateRes.status).toBe(200);
    expect(((await stateRes.json()) as { ok: boolean }).ok).toBe(true);

    const actionsRes = await fetch(
      `${server.origin}/_control/actions?channelId=C0SIMCHAN1&threadTs=${forwardedJson.ts}&label=Proceed`,
      { headers: { authorization: `Bearer ${server.controlToken}` } },
    );
    expect(
      ((await actionsRes.json()) as { actions: Array<{ label: string }> }).actions,
    ).toHaveLength(1);

    const resetRes = await fetch(`${server.origin}/_control/reset`, {
      headers: authHeaders,
      method: "POST",
    });
    expect(resetRes.status).toBe(200);
    expect(sim.messages("C0SIMCHAN1")).toEqual([]);
  });
});
