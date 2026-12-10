#!/usr/bin/env node
/**
 * Adds the tools that Vercel CI tasks need and its Linux image lacks: uv for the
 * template checks, and the Node.js release in .nvmrc, because the image ships an
 * older Node.js. The `ci.bootstrapping.installCommand` in vercel.json runs this
 * after installing dependencies. Each tool lands in the root node_modules/.bin,
 * which pnpm puts ahead of the system PATH for every package script, and is
 * verified against a pinned SHA-256.
 */
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const NODE_VERSION = "26.13.1";
const UV_VERSION = "0.12.17";
const TOOLS = [
  {
    name: "uv",
    version: UV_VERSION,
    url: `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-unknown-linux-musl.tar.gz`,
    sha256: "6401c4665d8fa2a9893e087c91f585430738e3170f5398a1141483efb4a93310",
    files: { uv: "uv", uvx: "uvx" },
    extract: [],
  },
  {
    name: "Node.js",
    version: NODE_VERSION,
    url: `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz`,
    sha256: "5c063e46bab0fbc1c17cc445d7ff129cbdcd0471be6ed83b6ab864f8143bc864",
    files: { node: "bin/node" },
    extract: [`node-v${NODE_VERSION}-linux-x64/bin/node`],
  },
];

if (process.platform !== "linux" || process.arch !== "x64") {
  throw new Error(
    `install-ci-tools installs Linux x64 tools for Vercel CI, not ${process.platform}-${process.arch}.`,
  );
}

const root = resolve(import.meta.dirname, "..");
const nvmrc = readFileSync(join(root, ".nvmrc"), "utf8").trim();
if (nvmrc !== NODE_VERSION) {
  throw new Error(
    `.nvmrc pins Node.js ${nvmrc}, but install-ci-tools.mjs installs ${NODE_VERSION}. Set NODE_VERSION and its SHA-256, from that release's signed SHASUMS256.txt, to match.`,
  );
}

const download = async (url) => {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok) throw new Error(`Downloading ${url} failed with HTTP ${response.status}.`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt === 3) throw error;
      console.log(`Retrying ${url} after attempt ${attempt} failed: ${error.message}`);
      await sleep(attempt * 5_000);
    }
  }
};

const bin = join(root, "node_modules", ".bin");
mkdirSync(bin, { recursive: true });
await Promise.all(
  TOOLS.map(async (tool) => {
    const archive = await download(tool.url);
    const digest = createHash("sha256").update(archive).digest("hex");
    if (digest !== tool.sha256) {
      throw new Error(`${tool.url} has SHA-256 ${digest}, expected ${tool.sha256}.`);
    }
    const work = mkdtempSync(join(tmpdir(), "eve-ci-tools-"));
    try {
      writeFileSync(join(work, "archive"), archive);
      await execFileAsync("tar", ["-xf", "archive", "--strip-components=1", ...tool.extract], {
        cwd: work,
      });
      for (const [name, path] of Object.entries(tool.files)) {
        copyFileSync(join(work, path), join(bin, name));
        chmodSync(join(bin, name), 0o755);
      }
    } finally {
      rmSync(work, { force: true, recursive: true });
    }
    console.log(`Installed ${tool.name} ${tool.version} in ${bin}`);
  }),
);

const nodeVersion = execFileSync(join(bin, "node"), ["--version"], { encoding: "utf8" }).trim();
if (nodeVersion !== `v${NODE_VERSION}`) {
  throw new Error(`${join(bin, "node")} reports ${nodeVersion}, expected v${NODE_VERSION}.`);
}
