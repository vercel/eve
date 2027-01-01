import { constants } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import {
  createServer as createTlsServer,
  getCACertificates,
  setDefaultCACertificates,
} from "node:tls";
import {
  brotliCompressSync,
  constants as zlibConstants,
  createGzip,
  deflateRawSync,
  deflateSync,
  gzipSync,
} from "node:zlib";

import { describe, expect, it } from "vitest";

import {
  requestPublicDestination,
  ResponseTooLargeError,
  streamPublicDestination,
  UnsafeDestinationError,
} from "#execution/public-destination.js";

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

const WRONG_HOST = {
  cert: `-----BEGIN CERTIFICATE-----
MIIBoDCCAUegAwIBAgIUGmGSv/jiToqcQU2XG6c91E6C+wQwCgYIKoZIzj0EAwIw
GDEWMBQGA1UEAwwNd3JvbmcuZXhhbXBsZTAgFw0yNjEwMjkxMzQ0MjBaGA8yMTI2
MTAwNTEzNDQyMFowGDEWMBQGA1UEAwwNd3JvbmcuZXhhbXBsZTBZMBMGByqGSM49
AgEGCCqGSM49AwEHA0IABC44NPi8+q8MDcFWSpfi/CskkvFJ2aiuLPvkReBuPdcZ
0Ur8RdJJ+nmtZLpuzriCFDt/mU76pwRr13j9SYAO5AyjbTBrMB0GA1UdDgQWBBRp
qRdVql+1wZnmiRTiRe0yoDvfGzAfBgNVHSMEGDAWgBRpqRdVql+1wZnmiRTiRe0y
oDvfGzAPBgNVHRMBAf8EBTADAQH/MBgGA1UdEQQRMA+CDXdyb25nLmV4YW1wbGUw
CgYIKoZIzj0EAwIDRwAwRAIgYGj7X/QhWVPTFqvqPtXgoD91bvcTd7X35YFJ/RfJ
p6oCIBbUouSQpM7d1z+mE86sl5/DlS8ch0ilzNHC7gOl6vbk
-----END CERTIFICATE-----`,
  key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgZamvBDqPSqpi/6mY
BZHleq8M5spWm3pCSBr85lv2NvGhRANCAAQuODT4vPqvDA3BVkqX4vwrJJLxSdmo
riz75EXgbj3XGdFK/EXSSfp5rWS6bs64ghQ7f5lO+qcEa9d4/UmADuQM
-----END PRIVATE KEY-----`,
};

describe("public destination HTTP/HTTPS transport", () => {
  it("decompresses gzip, sync-flushed gzip, brotli, deflate, raw deflate, stacked encodings, and empty responses", async () => {
    const syncFlushedGzip = await new Promise<Buffer>((resolve) => {
      const gz = createGzip();
      const chunks: Buffer[] = [];
      gz.on("data", (chunk: Buffer) => chunks.push(chunk));
      gz.write("sync-flushed body");
      gz.flush(zlibConstants.Z_SYNC_FLUSH, () => resolve(Buffer.concat(chunks)));
    });
    const stackedDeflateGzip = gzipSync(deflateRawSync(Buffer.from("stacked raw deflate body")));
    const oversizedGzip = gzipSync(Buffer.alloc(2 * 1024 * 1024));
    const zstdLargeWindow = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x88, 0x01, 0x00, 0x00]);
    const hungSockets = new Set<import("node:net").Socket>();

    const server = createServer((request, response) => {
      switch (request.url) {
        case "/gzip":
          response.writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain" });
          response.end(gzipSync(Buffer.from("gzipped body")));
          return;
        case "/sync-gzip":
          response.writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain" });
          response.end(syncFlushedGzip);
          return;
        case "/br":
          response.writeHead(200, { "content-encoding": "br", "content-type": "text/plain" });
          response.end(brotliCompressSync(Buffer.from("brotli body")));
          return;
        case "/deflate":
          response.writeHead(200, { "content-encoding": "deflate", "content-type": "text/plain" });
          response.end(deflateSync(Buffer.from("deflate body")));
          return;
        case "/deflate-raw":
          response.writeHead(200, { "content-encoding": "deflate", "content-type": "text/plain" });
          response.end(deflateRawSync(Buffer.from("raw deflate body")));
          return;
        case "/stacked":
          response.writeHead(200, {
            "content-encoding": "deflate, gzip",
            "content-type": "text/plain",
          });
          response.end(stackedDeflateGzip);
          return;
        case "/empty-gzip":
          response.writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain" });
          response.end();
          return;
        case "/too-many-encodings":
          response.writeHead(200, {
            "content-encoding": "gzip, gzip, gzip, gzip, gzip, gzip",
            "content-type": "text/plain",
          });
          response.end(gzipSync(Buffer.from("nested")));
          return;
        case "/zstd-large-window":
          response.writeHead(200, { "content-encoding": "zstd", "content-type": "text/plain" });
          response.end(zstdLargeWindow);
          return;
        case "/gzip-bomb":
          response.writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain" });
          response.end(oversizedGzip);
          return;
        case "/slow":
          hungSockets.add(request.socket);
          return;
        case "/redirect":
          response.writeHead(302, { location: "/gzip" });
          response.end();
          return;
        default:
          response.writeHead(204);
          response.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected an ephemeral TCP listener.");
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      for (const [path, expected] of [
        ["/gzip", "gzipped body"],
        ["/sync-gzip", "sync-flushed body"],
        ["/br", "brotli body"],
        ["/deflate", "deflate body"],
        ["/deflate-raw", "raw deflate body"],
        ["/stacked", "stacked raw deflate body"],
        ["/empty-gzip", ""],
      ] as const) {
        const response = await requestPublicDestination(
          `${baseUrl}${path}`,
          { allowLoopback: true },
          { maxResponseSize: 1024 },
        );
        expect(response.status).toBe(200);
        await expect(response.text()).resolves.toBe(expected);
      }

      const noContent = await requestPublicDestination(
        `${baseUrl}/empty`,
        { allowLoopback: true },
        { maxResponseSize: 1024 },
      );
      expect(noContent.status).toBe(204);
      expect(noContent.body).toBeNull();

      await expect(
        requestPublicDestination(
          `${baseUrl}/redirect`,
          { allowLoopback: true },
          { maxResponseSize: 1024, redirect: "error" },
        ),
      ).rejects.toThrow("Unexpected redirect response.");

      await expect(
        requestPublicDestination(
          `${baseUrl}/too-many-encodings`,
          { allowLoopback: true },
          { maxResponseSize: 1024 },
        ),
      ).rejects.toThrow("Too many content-encoding layers");

      await expect(
        requestPublicDestination(
          `${baseUrl}/zstd-large-window`,
          { allowLoopback: true },
          { maxResponseSize: 1024 },
        ),
      ).rejects.toMatchObject({ code: "ZSTD_error_frameParameter_windowTooLarge" });

      const uncaughtOnOverflow: unknown[] = [];
      process.setUncaughtExceptionCaptureCallback((error) => uncaughtOnOverflow.push(error));
      try {
        await expect(
          requestPublicDestination(
            `${baseUrl}/gzip-bomb`,
            { allowLoopback: true },
            { maxResponseSize: 16 * 1024 },
          ),
        ).rejects.toBeInstanceOf(ResponseTooLargeError);
        await new Promise((resolve) => setImmediate(resolve));
        expect(uncaughtOnOverflow).toEqual([]);
      } finally {
        process.setUncaughtExceptionCaptureCallback(null);
      }

      await expect(
        requestPublicDestination(
          `${baseUrl}/slow`,
          { allowLoopback: true },
          { maxResponseSize: 1024, signal: AbortSignal.timeout(50) },
        ),
      ).rejects.toMatchObject({ name: "TimeoutError" });

      await expect(
        requestPublicDestination(
          "not a valid url",
          { allowLoopback: true },
          { maxResponseSize: 1024 },
        ),
      ).rejects.toThrow(TypeError);
    } finally {
      for (const socket of hungSockets) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    }
  });

  it("handles invalid statusText bytes and rejects HTTP 101 upgrades without hanging or crashing", async () => {
    const uncaught: unknown[] = [];
    process.setUncaughtExceptionCaptureCallback((error) => uncaught.push(error));

    const server = createTcpServer((socket) => {
      socket.once("data", (data) => {
        const line = data.toString("latin1").split("\r\n", 1)[0] ?? "";
        if (line.includes("/upgrade")) {
          socket.end(
            "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
          );
          return;
        }
        socket.end("HTTP/1.1 200 OK\x7f\r\nContent-Length: 2\r\n\r\nok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected an ephemeral TCP listener.");
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const sanitized = await requestPublicDestination(
        `${baseUrl}/bad-status-text`,
        { allowLoopback: true },
        { maxResponseSize: 1024 },
      );
      expect(sanitized.status).toBe(200);
      expect(sanitized.statusText).toBe("OK");
      await expect(sanitized.text()).resolves.toBe("ok");

      await expect(
        requestPublicDestination(
          `${baseUrl}/upgrade`,
          { allowLoopback: true },
          { maxResponseSize: 1024 },
        ),
      ).rejects.toThrow("Protocol upgrades are not supported.");

      expect(uncaught).toEqual([]);
    } finally {
      process.setUncaughtExceptionCaptureCallback(null);
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    }
  });

  it("rejects a renegotiated certificate for another host without crashing", async () => {
    const defaultCertificates = getCACertificates("default");
    setDefaultCACertificates([...defaultCertificates, LOCALHOST.cert, WRONG_HOST.cert]);
    const uncaught: unknown[] = [];
    process.setUncaughtExceptionCaptureCallback((error) => uncaught.push(error));

    const server = createTlsServer(
      {
        ...LOCALHOST,
        maxVersion: "TLSv1.2",
        minVersion: "TLSv1.2",
        secureOptions: constants.SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION,
      },
      (socket) => {
        socket.on("error", () => {});
        socket.once("data", () => {
          socket.setKeyCert(WRONG_HOST);
          socket.renegotiate({ rejectUnauthorized: false }, () => {});
        });
      },
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected an ephemeral TCP listener.");
    }

    try {
      const error = await requestPublicDestination(
        `https://localhost:${address.port}`,
        { allowLoopback: true },
        { maxResponseSize: 1024 },
      ).catch((error: unknown) => error);

      expect(uncaught).toEqual([]);
      expect(error).toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
    } finally {
      server.close();
      process.setUncaughtExceptionCaptureCallback(null);
      setDefaultCACertificates(defaultCertificates);
    }
  });

  it("streams incremental chunks via streamPublicDestination, tears down on cancel, and blocks loopback when disallowed", async () => {
    const serverClosed = Promise.withResolvers<void>();
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: first\n\n");
      response.on("close", () => serverClosed.resolve());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected an ephemeral HTTP listener.");
    }
    const url = `http://127.0.0.1:${address.port}/stream`;

    try {
      await expect(streamPublicDestination(url, { allowLoopback: false })).rejects.toBeInstanceOf(
        UnsafeDestinationError,
      );

      const response = await streamPublicDestination(url, { allowLoopback: true });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(new TextDecoder().decode(first.value)).toBe("data: first\n\n");
      await reader.cancel();
      await serverClosed.promise;
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    }
  });
});
