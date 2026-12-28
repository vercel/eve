import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { callSlackApi } from "#channels/slack/api.js";
import {
  createSlackSimulator,
  startSlackSimulatorServer,
  type SlackSimulatorServer,
} from "#channels/slack/testing/index.js";

let activeServer: SlackSimulatorServer | undefined;

afterEach(async () => {
  if (activeServer !== undefined) {
    await activeServer.close();
    activeServer = undefined;
  }
});

function rawHttpRequest(options: {
  readonly port: number;
  readonly path: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: Buffer | string;
}): Promise<{ readonly statusCode: number; readonly body: string }> {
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
  it("rejects non-loopback hosts, overlapping servers, DNS rebinding, bad auth, and closes cleanly after 413", async () => {
    const sim = createSlackSimulator();
    await expect(
      startSlackSimulatorServer(sim, { host: "0.0.0.0" as "127.0.0.1" }),
    ).rejects.toThrow(/127\.0\.0\.1/);

    activeServer = await startSlackSimulatorServer(sim, {
      control: true,
      maxApiBodyBytes: 1024,
      maxUploadBytes: 64,
    });
    const server = activeServer;

    await expect(startSlackSimulatorServer(sim)).rejects.toThrow(/already has a running server/i);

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

    const invalidUploadToken = await fetch(`${server.origin}/uploads/not-a-valid-token`, {
      body: "x".repeat(256),
      method: "POST",
    });
    expect(invalidUploadToken.status).toBe(404);

    const invalidActionToken = await fetch(`${server.origin}/actions/not-a-valid-token`, {
      body: JSON.stringify({ delete_original: true }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(invalidActionToken.status).toBe(401);

    const grant = await callSlackApi({
      api: server.channelOptions().api,
      body: { filename: "big.bin", length: 5 },
      botToken: server.botToken,
      operation: "files.getUploadURLExternal",
    });
    const uploadUrl = grant.upload_url as string;

    const oversized = await rawHttpRequest({
      body: Buffer.alloc(1024, 65),
      headers: {
        host: `${server.host}:${server.port}`,
      },
      method: "POST",
      path: new URL(uploadUrl).pathname,
      port: server.port,
    });
    expect(oversized.statusCode).toBe(413);

    await server.close();
    activeServer = undefined;
  });

  it("supports cross-process control routes: validated binary seed, deliver, actions, wait, calls, state, and reset", async () => {
    const sim = createSlackSimulator();
    activeServer = await startSlackSimulatorServer(sim, { control: true });
    const server = activeServer;
    const authHeaders = {
      authorization: `Bearer ${server.controlToken}`,
      "content-type": "application/json",
    };

    const unauthControl = await fetch(`${server.origin}/_control/calls`);
    expect(unauthControl.status).toBe(401);

    const invalidSeed = await fetch(`${server.origin}/_control/seed`, {
      body: JSON.stringify({ files: [{ bytesBase64: "!!!not-base64!!!", name: "bad.bin" }] }),
      headers: authHeaders,
      method: "POST",
    });
    expect(invalidSeed.status).toBe(400);

    const binaryPayload = Buffer.from([0, 1, 2, 255]).toString("base64");
    const validSeed = await fetch(`${server.origin}/_control/seed`, {
      body: JSON.stringify({
        files: [
          {
            bytesBase64: binaryPayload,
            channelId: "C0SIMCHAN1",
            id: "F0BIN0001",
            mediaType: "application/octet-stream",
            name: "payload.bin",
          },
        ],
      }),
      headers: authHeaders,
      method: "POST",
    });
    expect(validSeed.status).toBe(200);
    expect([...sim.readFile("F0BIN0001")!]).toEqual([0, 1, 2, 255]);

    const fileDownload = await fetch(`${server.fileBaseUrl}F0BIN0001/payload.bin`, {
      headers: { authorization: `Bearer ${server.botToken}` },
    });
    expect(fileDownload.status).toBe(200);
    expect([...new Uint8Array(await fileDownload.arrayBuffer())]).toEqual([0, 1, 2, 255]);

    const deliverRes = await fetch(`${server.origin}/_control/deliver`, {
      body: JSON.stringify({
        channelId: "C0SIMCHAN1",
        kind: "message",
        text: "Run check",
        url: "http://127.0.0.1:4321/eve/v1/slack",
      }),
      headers: authHeaders,
      method: "POST",
    });
    expect(deliverRes.status).toBe(200);
    const delivered = (await deliverRes.json()) as {
      channelId: string;
      request: { body: string; headers: Record<string, string> };
      ts: string;
    };
    expect(delivered.channelId).toBe("C0SIMCHAN1");
    expect(delivered.request.headers["x-slack-signature"]).toMatch(/^v0=[a-f0-9]{64}$/u);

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
        thread_ts: delivered.ts,
      },
      botToken: server.botToken,
      operation: "chat.postMessage",
    });

    const waitJson = (await (await waitPromise).json()) as { call: { method: string } };
    expect(waitJson.call.method).toBe("chat.postMessage");

    const actionsRes = await fetch(
      `${server.origin}/_control/actions?channelId=C0SIMCHAN1&threadTs=${delivered.ts}&label=Proceed`,
      { headers: { authorization: `Bearer ${server.controlToken}` } },
    );
    expect(actionsRes.status).toBe(200);
    const actionsJson = (await actionsRes.json()) as { actions: Array<{ label: string }> };
    expect(actionsJson.actions.map((a) => a.label)).toEqual(["Proceed"]);

    const resetRes = await fetch(`${server.origin}/_control/reset`, {
      headers: authHeaders,
      method: "POST",
    });
    expect(resetRes.status).toBe(200);
    expect(sim.messages("C0SIMCHAN1")).toEqual([]);
  });
});
