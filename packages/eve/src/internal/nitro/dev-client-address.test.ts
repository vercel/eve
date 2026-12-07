import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";

import { describe, expect, it } from "vitest";

import {
  attachDevelopmentProxyPeerHeader,
  DEVELOPMENT_CLIENT_ADDRESS_HEADER,
  DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER,
  DEVELOPMENT_PROXY_PEER_HEADER,
  matchesEveRoutePrefix,
  readTrustedDevelopmentClientAddress,
  resolveDevelopmentClientAddress,
  stampDevelopmentClientAddress,
  stampDevelopmentProxyPeerHeader,
  timingSafeEqualStrings,
} from "#internal/nitro/dev-client-address.js";

const SECRET = "test-transport-secret";

describe("development client address metadata", () => {
  it("round-trips a stamped address through signature verification", () => {
    const headers = new Headers();
    stampDevelopmentClientAddress(headers, "192.168.1.5", SECRET);
    expect(readTrustedDevelopmentClientAddress(headers, SECRET)).toBe("192.168.1.5");
  });

  it("strips forged public copies before stamping", () => {
    const headers = new Headers({
      [DEVELOPMENT_CLIENT_ADDRESS_HEADER]: "203.0.113.7",
      [DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER]: "forged",
    });
    stampDevelopmentClientAddress(headers, "10.0.0.9", SECRET);
    expect(headers.get(DEVELOPMENT_CLIENT_ADDRESS_HEADER)).toBe("10.0.0.9");
    expect(readTrustedDevelopmentClientAddress(headers, SECRET)).toBe("10.0.0.9");
  });

  it("stamps Node request headers used by WebSocket upgrades", () => {
    const headers = {
      [DEVELOPMENT_CLIENT_ADDRESS_HEADER]: "203.0.113.7",
      [DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER]: "forged",
    };
    stampDevelopmentClientAddress(headers, "10.0.0.9", SECRET);

    expect(headers[DEVELOPMENT_CLIENT_ADDRESS_HEADER]).toBe("10.0.0.9");
    expect(headers[DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER]).not.toBe("forged");
    expect(readTrustedDevelopmentClientAddress(new Headers(headers), SECRET)).toBe("10.0.0.9");
  });

  it("drops the metadata entirely when no secret or address is available", () => {
    const headers = new Headers({
      [DEVELOPMENT_CLIENT_ADDRESS_HEADER]: "203.0.113.7",
      [DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER]: "forged",
    });
    stampDevelopmentClientAddress(headers, undefined, SECRET);
    expect(headers.get(DEVELOPMENT_CLIENT_ADDRESS_HEADER)).toBeNull();
    expect(headers.get(DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER)).toBeNull();
  });

  it("rejects a tampered address or signature", () => {
    const headers = new Headers();
    stampDevelopmentClientAddress(headers, "192.168.1.5", SECRET);
    headers.set(DEVELOPMENT_CLIENT_ADDRESS_HEADER, "203.0.113.7");
    expect(readTrustedDevelopmentClientAddress(headers, SECRET)).toBeUndefined();

    const forged = new Headers({
      [DEVELOPMENT_CLIENT_ADDRESS_HEADER]: "203.0.113.7",
      [DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER]: "not-a-signature",
    });
    expect(readTrustedDevelopmentClientAddress(forged, SECRET)).toBeUndefined();
  });

  it("rejects verification without a secret", () => {
    const headers = new Headers();
    stampDevelopmentClientAddress(headers, "192.168.1.5", SECRET);
    expect(readTrustedDevelopmentClientAddress(headers, undefined)).toBeUndefined();
    expect(readTrustedDevelopmentClientAddress(headers, "")).toBeUndefined();
  });

  it("compares strings without length leakage", () => {
    expect(timingSafeEqualStrings("abc", "abc")).toBe(true);
    expect(timingSafeEqualStrings("abc", "abcd")).toBe(false);
    expect(timingSafeEqualStrings("", "x")).toBe(false);
  });

  it("honors the dev proxy peer header only when the socket peer is loopback", () => {
    expect(
      resolveDevelopmentClientAddress(
        { [DEVELOPMENT_PROXY_PEER_HEADER]: "192.0.2.10" },
        "127.0.0.1",
      ),
    ).toBe("192.0.2.10");
    expect(
      resolveDevelopmentClientAddress({ [DEVELOPMENT_PROXY_PEER_HEADER]: "192.0.2.10" }, "::1"),
    ).toBe("192.0.2.10");
    expect(
      resolveDevelopmentClientAddress(
        { [DEVELOPMENT_PROXY_PEER_HEADER]: "192.0.2.10" },
        "::ffff:127.0.0.1",
      ),
    ).toBe("192.0.2.10");

    expect(
      resolveDevelopmentClientAddress(
        { [DEVELOPMENT_PROXY_PEER_HEADER]: "127.0.0.1" },
        "192.0.2.10",
      ),
    ).toBe("192.0.2.10");
    expect(
      resolveDevelopmentClientAddress({ [DEVELOPMENT_PROXY_PEER_HEADER]: "127.0.0.1" }, undefined),
    ).toBeUndefined();

    expect(resolveDevelopmentClientAddress({}, "127.0.0.1")).toBe("127.0.0.1");
    expect(
      resolveDevelopmentClientAddress({ [DEVELOPMENT_PROXY_PEER_HEADER]: "   " }, "127.0.0.1"),
    ).toBe("127.0.0.1");
  });

  it("deletes forged copies and stamps the real socket peer on headers and rawHeaders", () => {
    const req = {
      headers: {
        [DEVELOPMENT_PROXY_PEER_HEADER]: "127.0.0.1, 127.0.0.1",
        host: "example.test",
      } as Record<string, string | string[] | undefined>,
      rawHeaders: [
        "Host",
        "example.test",
        "X-Eve-Dev-Proxy-Peer",
        "127.0.0.1",
        "x-eve-dev-proxy-peer",
        "::1",
      ],
      socket: { remoteAddress: "192.0.2.10" },
    };

    stampDevelopmentProxyPeerHeader(req);

    expect(req.headers[DEVELOPMENT_PROXY_PEER_HEADER]).toBe("192.0.2.10");
    expect(req.rawHeaders).toEqual([
      "Host",
      "example.test",
      DEVELOPMENT_PROXY_PEER_HEADER,
      "192.0.2.10",
    ]);

    const missingPeer = {
      headers: { [DEVELOPMENT_PROXY_PEER_HEADER]: "127.0.0.1" } as Record<
        string,
        string | string[] | undefined
      >,
      rawHeaders: ["X-Eve-Dev-Proxy-Peer", "127.0.0.1"],
      socket: { remoteAddress: undefined },
    };
    stampDevelopmentProxyPeerHeader(missingPeer);
    expect(missingPeer.headers[DEVELOPMENT_PROXY_PEER_HEADER]).toBeUndefined();
    expect(missingPeer.rawHeaders).toEqual([]);
  });

  it("matches only requests under configured eve route prefixes", () => {
    const prefixes = ["/eve/v1", "/eve/alpha/v1"];
    expect(matchesEveRoutePrefix("/eve/v1", prefixes)).toBe(true);
    expect(matchesEveRoutePrefix("/eve/v1/session?x=1", prefixes)).toBe(true);
    expect(matchesEveRoutePrefix("/eve/alpha/v1/session", prefixes)).toBe(true);
    expect(matchesEveRoutePrefix("/foo/../eve/v1/session", prefixes)).toBe(true);
    expect(matchesEveRoutePrefix("/%65ve/v1/session", prefixes)).toBe(true);

    expect(matchesEveRoutePrefix("/eve/v10/session", prefixes)).toBe(false);
    expect(matchesEveRoutePrefix("/api/health", prefixes)).toBe(false);
    expect(matchesEveRoutePrefix(undefined, prefixes)).toBe(false);
  });

  it("attaches and detaches request and upgrade peer stamping for eve routes only", () => {
    const server = new EventEmitter();
    const seen: (string | string[] | undefined)[] = [];
    server.on("request", (req: IncomingMessage) => {
      seen.push(req.headers[DEVELOPMENT_PROXY_PEER_HEADER]);
    });
    server.on("upgrade", (req: IncomingMessage) => {
      seen.push(req.headers[DEVELOPMENT_PROXY_PEER_HEADER]);
    });

    const detach = attachDevelopmentProxyPeerHeader(server, ["/eve/v1"]);

    server.emit("request", {
      headers: { [DEVELOPMENT_PROXY_PEER_HEADER]: "127.0.0.1" },
      rawHeaders: ["X-Eve-Dev-Proxy-Peer", "127.0.0.1"],
      socket: { remoteAddress: "192.0.2.10" },
      url: "/eve/v1/session",
    });
    server.emit("request", {
      headers: { [DEVELOPMENT_PROXY_PEER_HEADER]: "forged" },
      rawHeaders: [],
      socket: { remoteAddress: "192.0.2.10" },
      url: "/api/other",
    });
    server.emit("upgrade", {
      headers: { [DEVELOPMENT_PROXY_PEER_HEADER]: "127.0.0.1" },
      rawHeaders: [],
      socket: { remoteAddress: "192.0.2.11" },
      url: "/eve/v1/voice",
    });

    expect(seen).toEqual(["192.0.2.10", "forged", "192.0.2.11"]);

    detach();
    server.emit("request", {
      headers: { [DEVELOPMENT_PROXY_PEER_HEADER]: "untouched" },
      rawHeaders: [],
      socket: { remoteAddress: "192.0.2.10" },
      url: "/eve/v1/session",
    });
    expect(seen.at(-1)).toBe("untouched");
  });
});
