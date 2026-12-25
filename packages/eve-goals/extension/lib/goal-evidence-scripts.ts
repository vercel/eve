export const COLLECT_BUNDLE_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const cfg = JSON.parse(Buffer.from(process.argv[1], "base64").toString("utf8"));
const root = fs.realpathSync(process.cwd());
fs.mkdirSync(cfg.bundleDir, { recursive: true });

function truncateAndWrite(dest, raw, maxChars, forceTruncated) {
  let content = raw;
  let truncated = Boolean(forceTruncated);
  if (maxChars <= 0) {
    truncated = truncated || raw.length > 0;
    content = "";
  } else if (raw.length > maxChars || truncated) {
    truncated = true;
    if (maxChars <= cfg.marker.length) content = cfg.marker.slice(0, maxChars);
    else content = raw.slice(0, maxChars - cfg.marker.length) + cfg.marker;
  }
  const buf = Buffer.from(content, "utf8");
  fs.writeFileSync(dest, buf);
  return { sha256: crypto.createHash("sha256").update(buf).digest("hex"), bytes: buf.length, chars: content.length, truncated };
}

function collectStream(mode, arg1, arg2, dest, maxChars) {
  return new Promise((resolve, reject) => {
    const child = mode === "diff"
      ? spawn("git", ["diff", "--no-renames", arg1, ...(arg2 ? ["--", arg2] : [])], { stdio: ["ignore", "pipe", "pipe"] })
      : spawn("sh", ["-c", arg1], { stdio: ["ignore", "pipe", "pipe"] });
    let acc = "";
    let overflow = false;
    let diffErr = "";
    function pushChunk(chunk) {
      if (overflow) return;
      const s = chunk.toString("utf8");
      const need = (maxChars + 1) - acc.length;
      if (s.length > need) {
        acc += s.slice(0, Math.max(0, need));
        overflow = true;
        if (mode === "diff") child.kill("SIGTERM");
      } else {
        acc += s;
      }
    }
    child.stdout.on("data", pushChunk);
    child.stderr.on("data", (chunk) => {
      if (mode === "cmd") pushChunk(chunk);
      else if (diffErr.length < 1000) diffErr += chunk.toString("utf8").slice(0, 1000 - diffErr.length);
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (mode === "diff" && !overflow && code !== 0 && !signal) {
        return reject(new Error(diffErr || ("git diff exited " + code)));
      }
      resolve(truncateAndWrite(dest, acc, maxChars, overflow));
    });
  });
}

(async () => {
  let remaining = Math.max(0, cfg.bundleCap);
  const items = [];
  for (const spec of cfg.specs) {
    const dest = path.join(cfg.bundleDir, spec.file);
    if (spec.kind === "image") {
      const target = path.resolve(root, spec.path);
      if (!fs.existsSync(target)) {
        fs.writeFileSync(dest, Buffer.alloc(0));
        items.push({ spec: spec.spec, file: spec.file, isBinary: true, sha256: crypto.createHash("sha256").update(Buffer.alloc(0)).digest("hex"), bytes: 0, truncated: false });
        continue;
      }
      const real = fs.realpathSync(target);
      if (real !== root && !real.startsWith(root + path.sep)) throw new Error("Path escapes repository root: " + spec.spec);
      const buf = fs.readFileSync(real);
      fs.writeFileSync(dest, buf);
      items.push({ spec: spec.spec, file: spec.file, isBinary: true, sha256: crypto.createHash("sha256").update(buf).digest("hex"), bytes: buf.length, truncated: false });
      continue;
    }
    const maxChars = Math.min(Math.max(0, cfg.perItemCap), remaining);
    let res;
    if (spec.kind === "file") {
      const target = path.resolve(root, spec.path);
      if (!fs.existsSync(target)) {
        res = truncateAndWrite(dest, "", maxChars, false);
      } else {
        const real = fs.realpathSync(target);
        if (real !== root && !real.startsWith(root + path.sep)) throw new Error("Path escapes repository root: " + spec.spec);
        const stat = fs.statSync(real);
        const readBytes = Math.min(stat.size, (maxChars + 1) * 4 + 16);
        const buf = Buffer.alloc(readBytes);
        const fd = fs.openSync(real, "r");
        try {
          const n = readBytes > 0 ? fs.readSync(fd, buf, 0, readBytes, 0) : 0;
          res = truncateAndWrite(dest, buf.subarray(0, n).toString("utf8"), maxChars, stat.size > n);
        } finally {
          fs.closeSync(fd);
        }
      }
    } else if (spec.kind === "diff") {
      res = await collectStream("diff", cfg.baseSha + ".." + cfg.headSha, spec.pathspec || "", dest, maxChars);
    } else {
      res = await collectStream("cmd", spec.command, "", dest, maxChars);
    }
    remaining = Math.max(0, remaining - res.chars);
    items.push({ spec: spec.spec, file: spec.file, isBinary: false, sha256: res.sha256, bytes: res.bytes, truncated: res.truncated });
  }
  const manifest = { version: 1, exp: cfg.exp, base: cfg.baseSha, head: cfg.headSha, items };
  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + "\\n", "utf8");
  fs.writeFileSync(path.join(cfg.bundleDir, "manifest.json"), manifestBuf);
  const manifestSha256 = crypto.createHash("sha256").update(manifestBuf).digest("hex");
  process.stdout.write(JSON.stringify({ manifestSha256, manifest }));
})().catch((err) => {
  process.stderr.write(String(err && err.message ? err.message : err));
  process.exit(1);
});
`.trim();

export const VERIFY_BUNDLE_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const bundleDir = process.argv[1];
const manifestPath = path.join(bundleDir, "manifest.json");
if (!fs.existsSync(manifestPath)) {
  process.stdout.write(JSON.stringify({ ok: false, reason: "Manifest file is missing." }));
  process.exit(0);
}
const rawManifest = fs.readFileSync(manifestPath);
const manifestSha256 = crypto.createHash("sha256").update(rawManifest).digest("hex");
let manifest;
try {
  manifest = JSON.parse(rawManifest.toString("utf8"));
} catch {
  process.stdout.write(JSON.stringify({ ok: false, reason: "Manifest JSON is malformed." }));
  process.exit(0);
}
const items = [];
for (const item of manifest.items || []) {
  const filePath = path.join(bundleDir, item.file);
  if (!fs.existsSync(filePath)) {
    process.stdout.write(JSON.stringify({ ok: false, reason: "Evidence file missing: " + item.file }));
    process.exit(0);
  }
  const buf = fs.readFileSync(filePath);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  items.push({
    spec: item.spec,
    file: item.file,
    isBinary: Boolean(item.isBinary),
    expectedSha256: item.sha256,
    actualSha256: sha256,
    text: item.isBinary ? undefined : buf.toString("utf8"),
  });
}
process.stdout.write(JSON.stringify({ ok: true, manifestSha256, manifest, items }));
`.trim();
