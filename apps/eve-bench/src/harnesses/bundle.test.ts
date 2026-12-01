import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildBundle, hashInputs, listFiles, nodeArchiveSha256, parseShasums } from "./bundle.ts";

test("hashInputs is stable for a fixture directory", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eve-bench-hash-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "nested"));
  await writeFile(join(root, "z.txt"), "last\n");
  await writeFile(join(root, "a.txt"), "first\n");
  await writeFile(join(root, "nested", "b.txt"), "nested\n");

  assert.deepEqual(await listFiles(root), ["a.txt", "nested/b.txt", "z.txt"]);
  assert.equal(
    await hashInputs("fixture:", { dir: root }, "done"),
    "4ce9a4291865e42b44ed8cdde500b0b871173b579d85deb5eaed68c44c902aad",
  );
});

test("parseShasums accepts the official checksum formats", () => {
  const first = "a".repeat(64);
  const second = "B".repeat(64);
  const parsed = parseShasums(
    `${first}  node-v24.19.0-linux-x64.tar.xz\n${second} *node-v24.19.0-linux-arm64.tar.xz\ninvalid\n`,
  );

  assert.equal(parsed.get("node-v24.19.0-linux-x64.tar.xz"), first);
  assert.equal(parsed.get("node-v24.19.0-linux-arm64.tar.xz"), second.toLowerCase());
  assert.equal(parsed.size, 2);
});

test("buildBundle builds at its stable final path and reuses only completed output", async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), "eve-bench-bundle-"));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const finalDir = join(cacheDir, "bundles", "fixture-key");
  let builds = 0;

  const built = await buildBundle(cacheDir, "fixture-key", async (building) => {
    builds += 1;
    assert.equal(building, finalDir);
    assert.equal(await exists(finalDir), true);
    assert.equal(await exists(join(finalDir, ".complete")), false);
    await writeFile(join(building, "run.sh"), "ready\n");
  });

  assert.equal(built, finalDir);
  assert.equal(await readFile(join(finalDir, ".complete"), "utf8"), "ready\n");
  assert.equal(await readFile(join(finalDir, "run.sh"), "utf8"), "ready\n");
  assert.equal(
    await buildBundle(cacheDir, "fixture-key", async () => {
      builds += 1;
    }),
    finalDir,
  );
  assert.equal(builds, 1);
});

test("buildBundle removes partial output after failure", async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), "eve-bench-bundle-failure-"));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const finalDir = join(cacheDir, "bundles", "failed-key");
  await assert.rejects(
    buildBundle(cacheDir, "failed-key", async (building) => {
      assert.equal(building, finalDir);
      await writeFile(join(building, "partial"), "not ready\n");
      throw new Error("fixture build failed");
    }),
    /fixture build failed/u,
  );
  assert.equal(await exists(finalDir), false);
  assert.equal(await exists(`${finalDir}.lock`), false);
});

test("buildBundle serializes concurrent same-key builds", async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), "eve-bench-bundle-concurrent-"));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  let builds = 0;
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const build = async (building: string) => {
    builds += 1;
    await blocked;
    await writeFile(join(building, "run.sh"), "ready\n");
  };
  const first = buildBundle(cacheDir, "shared-key", build);
  const second = buildBundle(cacheDir, "shared-key", build);
  while (builds === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(builds, 1);
  release();
  assert.deepEqual(await Promise.all([first, second]), [
    join(cacheDir, "bundles", "shared-key"),
    join(cacheDir, "bundles", "shared-key"),
  ]);
  assert.equal(builds, 1);
  assert.equal(await exists(join(cacheDir, "bundles", "shared-key.lock")), false);
});

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

test("bounded Node downloads refuse redirects, carry a deadline, and stop at the size cap", async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), "eve-bench-limits-"));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const requests: (RequestInit | undefined)[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    requests.push(init);
    return new Response("x".repeat(64));
  });
  await assert.rejects(
    nodeArchiveSha256(cacheDir, "0.0.1", { timeoutMs: 120_000, maxBytes: 16 }),
    /exceeds 16 bytes/,
  );
  assert.equal(requests[0]?.redirect, "error");
  assert.ok(requests[0]?.signal instanceof AbortSignal);
  await assert.rejects(stat(join(cacheDir, "node-v0.0.1", "SHASUMS256.txt")), { code: "ENOENT" });
});
