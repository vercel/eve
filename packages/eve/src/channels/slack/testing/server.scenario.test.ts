import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { callSlackApi } from "#channels/slack/api.js";
import {
  createLocalSlackChannelOptions,
  createSlackSimulator,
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
  readonly body?: string;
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
  it("serves authenticated loopback Slack Web API, uploads, files, and control routes while rejecting DNS rebinding and oversized bodies", async () => {
    const sim = createSlackSimulator();
    activeServer = await sim.listen({ maxApiBodyBytes: 512, maxUploadBytes: 64 });
    const server = activeServer;

    const reboundHost = await rawHttpRequest({
      headers: { host: "evil.example" },
      path: "/api/auth.test",
      port: server.port,
    });
    expect(reboundHost.statusCode).toBe(403);

    const foreignOrigin = await rawHttpRequest({
      headers: { host: `${server.host}:${server.port}`, origin: "https://evil.example" },
      path: "/api/auth.test",
      port: server.port,
    });
    expect(foreignOrigin.statusCode).toBe(403);

    const unauthApi = await fetch(`${server.apiBaseUrl}conversations.history`, {
      body: JSON.stringify({ channel: "C0SIMCHAN1" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(unauthApi.status).toBe(401);

    const unauthControl = await fetch(`${server.origin}/_control/calls`);
    expect(unauthControl.status).toBe(401);

    const seedRes = await fetch(`${server.origin}/_control/seed`, {
      body: JSON.stringify({
        messages: [
          {
            channelId: "C0SIMCHAN1",
            text: "Seeded over control",
            ts: "1798000000.000005",
            userId: "U0SIMUSER1",
          },
        ],
      }),
      headers: {
        authorization: `Bearer ${server.controlToken}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    expect(seedRes.status).toBe(200);

    const channelOpts = createLocalSlackChannelOptions({
      apiBaseUrl: server.apiBaseUrl,
      botToken: server.botToken,
      env: {},
      fileBaseUrl: server.fileBaseUrl,
      signingSecret: server.signingSecret,
    });
    expect(channelOpts).toBeDefined();

    const post = await callSlackApi({
      api: channelOpts!.api,
      body: {
        channel: "C0SIMCHAN1",
        markdown_text: "Hello from loopback",
        thread_ts: "1798000000.000005",
      },
      botToken: server.botToken,
      operation: "chat.postMessage",
    });
    expect(post).toMatchObject({ ok: true });

    const grant = await callSlackApi({
      api: channelOpts!.api,
      body: { filename: "tiny.txt", length: 5 },
      botToken: server.botToken,
      operation: "files.getUploadURLExternal",
    });
    expect(grant.ok).toBe(true);
    const uploadUrl = grant.upload_url as string;
    const fileId = grant.file_id as string;

    const tooLargeUpload = await fetch(uploadUrl, {
      body: "x".repeat(128),
      method: "POST",
    });
    expect(tooLargeUpload.status).toBe(413);

    const okUpload = await fetch(uploadUrl, { body: "hello", method: "POST" });
    expect(okUpload.status).toBe(200);

    const completed = await callSlackApi({
      api: channelOpts!.api,
      body: {
        channel_id: "C0SIMCHAN1",
        files: JSON.stringify([{ id: fileId, title: "tiny.txt" }]),
        thread_ts: "1798000000.000005",
      },
      botToken: server.botToken,
      operation: "files.completeUploadExternal",
    });
    expect(completed.ok).toBe(true);

    const fileUrl = (completed.files as Array<{ url_private: string }>)[0]!.url_private;
    const unauthFile = await fetch(fileUrl);
    expect(unauthFile.status).toBe(401);
    const authFile = await fetch(fileUrl, {
      headers: { authorization: `Bearer ${server.botToken}` },
    });
    expect(authFile.status).toBe(200);
    expect(await authFile.text()).toBe("hello");

    const callsRes = await fetch(`${server.origin}/_control/calls?since=0`, {
      headers: { authorization: `Bearer ${server.controlToken}` },
    });
    expect(callsRes.status).toBe(200);
    const callsJson = (await callsRes.json()) as { calls: Array<{ method: string }> };
    expect(callsJson.calls.map((entry) => entry.method)).toEqual([
      "chat.postMessage",
      "files.getUploadURLExternal",
      "files.completeUploadExternal",
    ]);

    const stateRes = await fetch(`${server.origin}/_control/state`, {
      headers: { authorization: `Bearer ${server.controlToken}` },
    });
    expect(stateRes.status).toBe(200);
  });
});
