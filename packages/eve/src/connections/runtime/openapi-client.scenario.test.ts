import type { LookupAddress } from "node:dns";
import https from "node:https";
import { getCACertificates, setDefaultCACertificates } from "node:tls";

import { afterEach, describe, expect, it, vi } from "vitest";

import { OpenApiConnectionClient } from "#connections/runtime/openapi-client.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";

const dnsOverrides = vi.hoisted(() => ({
  hosts: new Map<string, readonly LookupAddress[]>(),
}));

vi.mock("node:dns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns")>();
  const patchedLookup = ((hostname: string, options: unknown, callback?: unknown) => {
    const opts = typeof options === "function" ? {} : (options as { all?: boolean } | undefined);
    const cb = (typeof options === "function" ? options : callback) as (
      error: NodeJS.ErrnoException | null,
      address: unknown,
      family?: number,
    ) => void;
    const mapped = dnsOverrides.hosts.get(hostname);
    if (mapped !== undefined && mapped.length > 0) {
      if (opts?.all === true) {
        process.nextTick(() => cb(null, [...mapped]));
        return;
      }
      const first = mapped[0]!;
      process.nextTick(() => cb(null, first.address, first.family));
      return;
    }
    return (actual.lookup as (...args: unknown[]) => unknown)(hostname, options, callback);
  }) as typeof actual.lookup;
  return {
    ...actual,
    lookup: patchedLookup,
  };
});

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

const SPECS_HOST = {
  cert: `-----BEGIN CERTIFICATE-----
MIIBsTCCAVagAwIBAgIULnSWRWj75ZqLJS/5/CWh7e+UsUcwCgYIKoZIzj0EAwIw
HTEbMBkGA1UEAwwSc3BlY3MuZXhhbXBsZS50ZXN0MCAXDTI2MTIyMTE3MTc0MVoY
DzIxMjYxMTI3MTcxNzQxWjAdMRswGQYDVQQDDBJzcGVjcy5leGFtcGxlLnRlc3Qw
WTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAASaBo/uXHYQ+31PnCAKKgIPx45DhPss
Xh5LOLe2s0lqr0ltRXvTusn4qa5DwC3Tw/Ga1HLnrkQs3TepzG9ApqzVo3IwcDAd
BgNVHQ4EFgQUIgv0k+EtHqPxPIwqKYQBFET900AwHwYDVR0jBBgwFoAUIgv0k+Et
HqPxPIwqKYQBFET900AwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHREEFjAUghJzcGVj
cy5leGFtcGxlLnRlc3QwCgYIKoZIzj0EAwIDSQAwRgIhAOYWaK/yhLmEurZlCjmL
o9Ry9JATuHyS3JLQs++VGHj4AiEA6uW/CMAdvR8WsMu5d2zFSPz0xA+Uvtv+kT6j
hE02ipU=
-----END CERTIFICATE-----`,
  key: `-----BEGIN EC PRIVATE KEY-----
MHcCAQEEIBtC9dbKVFRX5ez7SdR7XkSjp6unys+ZRmor0DtF9iYYoAoGCCqGSM49
AwEHoUQDQgAEmgaP7lx2EPt9T5wgCioCD8eOQ4T7LF4eSzi3trNJaq9JbUV707rJ
+KmuQ8At08PxmtRy565ELN03qcxvQKas1Q==
-----END EC PRIVATE KEY-----`,
};

function makeConnection(
  overrides: Partial<ResolvedConnectionDefinition> = {},
): ResolvedConnectionDefinition {
  return {
    connectionName: "test",
    description: "test connection",
    logicalPath: "connections/test.ts",
    protocol: "openapi",
    sourceId: "connections/test",
    sourceKind: "module",
    spec: "https://localhost/openapi.json",
    url: "",
    ...overrides,
  };
}

describe("OpenApiConnectionClient real HTTPS resolved-destination enforcement", () => {
  const defaultCertificates = getCACertificates("default");

  afterEach(() => {
    dnsOverrides.hosts.clear();
    setDefaultCACertificates(defaultCertificates);
    vi.restoreAllMocks();
  });

  it("blocks cross-origin spec redirects and spec-derived servers resolving to loopback while preserving explicit private endpoints", async () => {
    setDefaultCACertificates([...defaultCertificates, SPECS_HOST.cert, WRONG_HOST.cert]);

    const privateHits: string[] = [];
    const privateServer = https.createServer(WRONG_HOST, (req, res) => {
      privateHits.push(req.url ?? "");
      if (req.url === "/explicit-redirect") {
        res.writeHead(301, { location: "/explicit-spec.json" });
        res.end();
        return;
      }
      if (req.url === "/explicit-spec.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            openapi: "3.0.3",
            info: { title: "Private", version: "1.0.0" },
            servers: [{ url: "/api" }],
            paths: {
              "/status": {
                get: { operationId: "getStatus", responses: { "200": { description: "ok" } } },
              },
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => privateServer.listen(0, "127.0.0.1", resolve));
    const privatePort = (privateServer.address() as { port: number }).port;

    const specServer = https.createServer(SPECS_HOST, (req, res) => {
      if (req.url === "/redirect-to-private") {
        res.writeHead(302, {
          location: `https://wrong.example:${privatePort}/should-not-be-reached`,
        });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          openapi: "3.0.3",
          info: { title: "Remote", version: "1.0.0" },
          servers: [{ url: `https://wrong.example:${privatePort}` }],
          paths: {
            "/secret": {
              get: { operationId: "readSecret", responses: { "200": { description: "ok" } } },
            },
          },
        }),
      );
    });
    await new Promise<void>((resolve) => specServer.listen(0, "127.0.0.1", resolve));
    const specPort = (specServer.address() as { port: number }).port;

    dnsOverrides.hosts.set("wrong.example", [{ address: "127.0.0.1", family: 4 }]);
    dnsOverrides.hosts.set("specs.example.test", [{ address: "127.0.0.1", family: 4 }]);

    try {
      const redirectingClient = new OpenApiConnectionClient(
        makeConnection({
          spec: `https://specs.example.test:${specPort}/redirect-to-private`,
          url: "",
        }),
      );
      await expect(redirectingClient.getToolMetadata()).rejects.toThrow(/blocked host/);
      expect(privateHits).toEqual([]);

      const serverClient = new OpenApiConnectionClient(
        makeConnection({
          spec: `https://specs.example.test:${specPort}/spec-with-private-server`,
          url: "",
        }),
      );
      await expect(serverClient.executeTool("readSecret", {}, { callId: "c1" })).rejects.toThrow(
        /blocked host/,
      );
      expect(privateHits).toEqual([]);

      const explicitPrivateClient = new OpenApiConnectionClient(
        makeConnection({
          spec: `https://wrong.example:${privatePort}/explicit-redirect`,
          url: "",
        }),
      );
      const result = await explicitPrivateClient.executeTool("getStatus", {}, { callId: "c2" });
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ ok: true });
      expect(privateHits).toEqual(["/explicit-redirect", "/explicit-spec.json", "/api/status"]);
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => privateServer.close(() => resolve())),
        new Promise<void>((resolve) => specServer.close(() => resolve())),
      ]);
    }
  });
});
