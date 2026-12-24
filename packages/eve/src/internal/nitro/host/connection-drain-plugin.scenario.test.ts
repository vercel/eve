import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest, Agent as HttpAgent } from "node:http";
import { request as httpsRequest, Agent as HttpsAgent } from "node:https";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { connect as tlsConnect } from "node:tls";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { resolvePackageRoot } from "#internal/application/package.js";
import { buildApplication } from "#internal/nitro/host.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const LOCALHOST = {
  cert: `-----BEGIN CERTIFICATE-----
MIIBlTCCATugAwIBAgIUKHacTUI1cxpPDk584AB8UX5DhcswCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTAyOTEzNDQyMFoYDzIxMjYxMDA1
MTM0NDIwWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAARYpSTxjPKVdfmHqeZcgPCq81+MCTM2CLeI9cytnzIoMQ9oRAF1jvSe
GJ8C6Q8EWNudU9y5HpCoCazTG8jvnBrEo2kwZzAdBgNVHQ4EFgQUuYID6YpoVRkW
ESriaj06C3kbaqAwHwYDVR0jBBgwFoAUuYID6YpoVRkWESriaj06C3kbaqAwDwYD
VR0TAQH/BAUwAwEB/zAUBgNVHREEDTALgglsb2NhbGhvc3QwCgYIKoZIzj0EAwID
SAAwRQIgYel9VqzZFQajewTlrELRaDI89sa2deN+pJubcxotxBYCIQC/dW9a6YZo
5/6Vvu/4cF3CVdnLx3Z4leVZiepvaV4ueA==
-----END CERTIFICATE-----`,
  key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgRuvajLM9BiShCX1J
38fEnm2Q23+hBefMayFxposNE9yhRANCAARYpSTxjPKVdfmHqeZcgPCq81+MCTM2
CLeI9cytnzIoMQ9oRAF1jvSeGJ8C6Q8EWNudU9y5HpCoCazTG8jvnBrE
-----END PRIVATE KEY-----`,
};

type Protocol = "http" | "https";

const LISTENING_PORT_RE = /Listening on:?\s+https?:\/\/[^:\s]+:(\d+)/;

const createTemporaryDirectory = useTemporaryDirectories({ scope: "file" });

let builtAppRoot: string;
let serverEntryPath: string;

const children: ChildProcess[] = [];
const sockets: Socket[] = [];

beforeAll(async () => {
  const previousVercel = process.env.VERCEL;
  const previousPreset = process.env.NITRO_PRESET;
  delete process.env.VERCEL;
  delete process.env.NITRO_PRESET;
  try {
    builtAppRoot = await createTemporaryDirectory("eve-connection-drain-");
    await mkdir(join(builtAppRoot, "agent", "channels"), { recursive: true });
    await mkdir(join(builtAppRoot, "node_modules"), { recursive: true });
    await symlink(resolvePackageRoot(), join(builtAppRoot, "node_modules", "eve"), "junction");
    await writeFile(
      join(builtAppRoot, "package.json"),
      JSON.stringify({ name: "eve-connection-drain-test", type: "module" }),
    );
    await writeFile(
      join(builtAppRoot, "agent", "agent.ts"),
      'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4-mini" });\n',
    );
    await writeFile(join(builtAppRoot, "agent", "instructions.md"), "Reply briefly.\n");
    await writeFile(
      join(builtAppRoot, "agent", "channels", "drain.ts"),
      [
        'import { defineChannel, GET, WS } from "eve/channels";',
        "export default defineChannel({",
        "  routes: [",
        '    GET("/slow", async () => {',
        '      console.log("request arrived");',
        "      await new Promise((resolve) => setTimeout(resolve, 300));",
        '      return new Response("done");',
        "    }),",
        '    WS("/ws", async () => ({ open() {} })),',
        "  ],",
        "});",
      ].join("\n"),
    );
    const outputDir = await buildApplication(builtAppRoot, { skipSandboxPrewarm: true });
    serverEntryPath = join(outputDir, "server", "index.mjs");
  } finally {
    if (previousVercel !== undefined) process.env.VERCEL = previousVercel;
    if (previousPreset !== undefined) process.env.NITRO_PRESET = previousPreset;
  }
}, 120_000);

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const socket of sockets.splice(0)) socket.destroy();
});

async function startBuiltServer(protocol: Protocol) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: "127.0.0.1",
    NITRO_HOST: "127.0.0.1",
    NITRO_PORT: "0",
    PORT: "0",
    SERVER_SHUTDOWN_TIMEOUT: "15",
  };
  delete env.CI;
  delete env.TEST;
  delete env.NITRO_UNIX_SOCKET;
  if (protocol === "https") {
    env.NITRO_SSL_CERT = LOCALHOST.cert;
    env.NITRO_SSL_KEY = LOCALHOST.key;
  } else {
    delete env.NITRO_SSL_CERT;
    delete env.NITRO_SSL_KEY;
  }

  const child = spawn(process.execPath, [serverEntryPath], {
    cwd: builtAppRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  const requestArrivals = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<number>();
  let output = "";
  const onData = (chunk: Buffer) => {
    output += chunk.toString("utf8");
    const match = LISTENING_PORT_RE.exec(output);
    if (match?.[1] !== undefined) ready.resolve(Number(match[1]));
    if (output.includes("request arrived")) requestArrivals.resolve();
  };
  child.stdout!.on("data", onData);
  child.stderr!.on("data", onData);
  child.once("exit", () =>
    ready.reject(new Error(`The built Nitro server exited before listening.\n${output}`)),
  );

  const port = await ready.promise;
  return { child, exited, port, requestArrived: requestArrivals.promise };
}

function openIdleConnection(port: number): Promise<void> {
  const socket = connect(port, "127.0.0.1");
  socket.on("error", () => {});
  sockets.push(socket);
  return new Promise((resolve) => socket.once("connect", () => resolve()));
}

function openUpgradedConnection(port: number, protocol: Protocol): Promise<Socket> {
  const socket =
    protocol === "https"
      ? tlsConnect({ host: "127.0.0.1", port, rejectUnauthorized: false })
      : connect(port, "127.0.0.1");
  socket.on("error", () => {});
  sockets.push(socket);
  socket.write(
    [
      "GET /ws HTTP/1.1",
      "Host: localhost",
      "Upgrade: websocket",
      "Connection: Upgrade",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      "Sec-WebSocket-Version: 13",
      "",
      "",
    ].join("\r\n"),
  );
  return new Promise((resolve) =>
    socket.once("data", (chunk: Buffer) => {
      expect(chunk.toString()).toMatch(/^HTTP\/1\.1 101 /);
      resolve(socket);
    }),
  );
}

function keepAliveAgent(protocol: Protocol): HttpAgent {
  const options = { keepAlive: true, keepAliveMsecs: 60_000 };
  return protocol === "https"
    ? new HttpsAgent({ ...options, rejectUnauthorized: false })
    : new HttpAgent(options);
}

function get(port: number, protocol: Protocol, agent: HttpAgent): Promise<string> {
  const request = protocol === "https" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    request({ agent, host: "127.0.0.1", path: "/slow", port }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (body += chunk));
      response.once("end", () => resolve(body));
    })
      .once("error", reject)
      .end();
  });
}

describe("connection drain plugin", () => {
  it.for(["http", "https"] as const)(
    "exits on SIGTERM once in-flight %s responses finish, whatever clients keep open",
    async (protocol) => {
      const { child, exited, port, requestArrived } = await startBuiltServer(protocol);
      const agent = keepAliveAgent(protocol);
      try {
        await openIdleConnection(port);
        const response = get(port, protocol, agent);
        await requestArrived;

        child.kill("SIGTERM");

        await expect(response).resolves.toBe("done");
        expect(await Promise.race([exited, sleep(3_000).then(() => "still running")])).toEqual({
          code: 0,
          signal: null,
        });
      } finally {
        agent.destroy();
      }
    },
  );

  it.for(["http", "https"] as const)(
    "keeps an upgraded %s connection open on SIGTERM until its client closes it",
    async (protocol) => {
      const { child, exited, port } = await startBuiltServer(protocol);
      await openIdleConnection(port);
      const upgradedSocket = await openUpgradedConnection(port, protocol);
      const closed = new Promise<void>((resolve) => upgradedSocket.once("close", () => resolve()));

      child.kill("SIGTERM");

      expect(await Promise.race([exited, closed, sleep(500).then(() => "open")])).toBe("open");
      upgradedSocket.end();
      expect(await Promise.race([exited, sleep(3_000).then(() => "still running")])).toEqual({
        code: 0,
        signal: null,
      });
    },
  );
});
