#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const UPSTREAM = "https://registry.npmjs.org";
const [tarballPath, unpackedPkgDir, portFile] = process.argv.slice(2);
if (!tarballPath || !unpackedPkgDir || !portFile) {
  console.error("Usage: npm-eve-overlay.mjs <tarballPath> <unpackedPkgDir> <portFile>");
  process.exit(1);
}

const tarballBytes = readFileSync(tarballPath);
const shasum = createHash("sha1").update(tarballBytes).digest("hex");
const integrity = `sha512-${createHash("sha512").update(tarballBytes).digest("base64")}`;
const subjectPkg = JSON.parse(readFileSync(join(unpackedPkgDir, "package.json"), "utf8"));
const subjectReadme = readFileSync(join(unpackedPkgDir, "README.md"), "utf8");
const subjectVersion = String(subjectPkg.version);

const REQUEST_HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

// Node's fetch transparently decompresses responses, so strip content-encoding and
// content-length when forwarding upstream responses to the client.
const RESPONSE_HOP_BY_HOP = new Set([...REQUEST_HOP_BY_HOP, "content-encoding", "content-length"]);

function versionManifest(origin) {
  return {
    ...subjectPkg,
    _id: `${subjectPkg.name}@${subjectVersion}`,
    readme: subjectReadme,
    dist: {
      shasum,
      integrity,
      tarball: `${origin}/eve/-/subject-eve.tgz`,
    },
  };
}

function minimalPackument(origin) {
  const versionObj = versionManifest(origin);
  return {
    _id: subjectPkg.name,
    name: subjectPkg.name,
    description: subjectPkg.description,
    keywords: subjectPkg.keywords,
    homepage: subjectPkg.homepage,
    repository: subjectPkg.repository,
    license: subjectPkg.license,
    readme: subjectReadme,
    "dist-tags": { latest: subjectVersion },
    versions: { [subjectVersion]: versionObj },
  };
}

async function fetchUpstreamJson(urlPath, accept) {
  const headers = {};
  if (accept) headers.accept = accept;
  const response = await fetch(`${UPSTREAM}${urlPath}`, {
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) return null;
  return response.json();
}

function sendJson(res, status, data, contentType = "application/json") {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(status, {
    "content-type": contentType,
    "content-length": String(body.length),
  });
  res.end(body);
}

async function proxyUpstream(req, res) {
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined || REQUEST_HOP_BY_HOP.has(key.toLowerCase())) continue;
    headers[key] = Array.isArray(value) ? value.join(", ") : value;
  }
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  const upstream = await fetch(`${UPSTREAM}${req.url}`, {
    method,
    headers,
    ...(hasBody ? { body: req, duplex: "half" } : {}),
  });
  const outHeaders = {};
  upstream.headers.forEach((value, key) => {
    if (RESPONSE_HOP_BY_HOP.has(key.toLowerCase())) return;
    outHeaders[key] = value;
  });
  res.writeHead(upstream.status, outHeaders);
  if (upstream.body) {
    await pipeline(Readable.fromWeb(upstream.body), res);
  } else {
    res.end();
  }
}

const server = createServer(async (req, res) => {
  try {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsed.pathname;
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const origin = `http://127.0.0.1:${port}`;

    if (req.method === "GET" && pathname === "/eve/-/subject-eve.tgz") {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(tarballBytes.length),
      });
      res.end(tarballBytes);
      return;
    }

    if (req.method === "GET" && pathname === "/eve") {
      const accept = req.headers.accept ?? "application/json";
      const upstream = await fetchUpstreamJson("/eve", accept).catch(() => null);
      const versionObj = versionManifest(origin);
      const doc = upstream && typeof upstream === "object" ? upstream : minimalPackument(origin);
      doc.description = subjectPkg.description;
      doc.keywords = subjectPkg.keywords;
      doc.readme = subjectReadme;
      doc["dist-tags"] = { ...doc["dist-tags"], latest: subjectVersion };
      doc.versions = { ...doc.versions, [subjectVersion]: versionObj };
      const contentType = accept.includes("application/vnd.npm.install-v1+json")
        ? "application/vnd.npm.install-v1+json"
        : "application/json";
      sendJson(res, 200, doc, contentType);
      return;
    }

    if (
      req.method === "GET" &&
      (pathname === "/eve/latest" || pathname === `/eve/${subjectVersion}`)
    ) {
      sendJson(res, 200, versionManifest(origin));
      return;
    }

    if (req.method === "GET" && pathname === "/-/v1/search") {
      const upstream = await fetchUpstreamJson(
        `${pathname}${parsed.search}`,
        req.headers.accept ?? "application/json",
      ).catch(() => null);
      if (upstream && Array.isArray(upstream.objects)) {
        for (const entry of upstream.objects) {
          if (entry?.package?.name === subjectPkg.name) {
            entry.package.version = subjectVersion;
            entry.package.description = subjectPkg.description;
            entry.package.keywords = subjectPkg.keywords;
          }
        }
        sendJson(res, 200, upstream);
        return;
      }
    }

    await proxyUpstream(req, res);
  } catch (error) {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    } else if (!res.destroyed) {
      res.destroy(error instanceof Error ? error : undefined);
    }
  }
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  writeFileSync(portFile, `${port}\n`);
});
