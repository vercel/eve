import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import { describe, expect, it } from "vitest";

import { buildStaticManifest } from "#compiler/build-manifest.js";
import {
  pruneAuthoredModuleCache,
  writeAuthoredModuleCacheFile,
} from "#internal/authored-module-cache.js";
import { AUTHORED_MODULE_BUNDLE_DIRECTORY_PATH } from "#internal/authored-module-loader.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

const tool = (marker: string) =>
  `export default { description: "Return ${marker}.", inputSchema: { type: "object" }, execute: () => "${marker}" };\n`;

const HOUR_MS = 60 * 60 * 1000;

describe("authored-module cache", () => {
  const createAppRoot = useTemporaryAppRoots();

  async function createCachedApp() {
    const app = await createAppRoot("eve-authored-module-cache-", {
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "Test instructions.\n",
        "agent/tools/edited.ts": tool("first"),
        "agent/tools/unchanged.ts": tool("unchanged"),
      },
    });
    const cacheDirectory = join(await realpath(app.appRoot), AUTHORED_MODULE_BUNDLE_DIRECTORY_PATH);
    const listBundles = async () =>
      new Set((await readdir(cacheDirectory)).filter((name) => name.endsWith(".mjs")));
    const compile = async () => {
      await buildStaticManifest({ startPath: app.appRoot });
      await pruneAuthoredModuleCache();
    };

    await compile();
    const firstBundles = await listBundles();
    const hourAgo = new Date(Date.now() - HOUR_MS);
    for (const name of firstBundles) await utimes(join(cacheDirectory, name), hourAgo, hourAgo);
    await writeFile(join(app.agentRoot, "tools", "edited.ts"), tool("second"));
    return { cacheDirectory, compile, firstBundles, listBundles };
  }

  it("removes bundles no running process can import and keeps the ones a compile reused", async () => {
    const { compile, firstBundles, listBundles } = await createCachedApp();

    await compile();

    const secondBundles = await listBundles();
    const reused = [...firstBundles].filter((name) => secondBundles.has(name));
    expect(reused.length).toBeGreaterThan(0);
    expect(reused.length).toBeLessThan(firstBundles.size);
    expect(secondBundles.size).toBeGreaterThan(reused.length);
  });

  it("keeps bundles while an earlier process that may import them is still running", async () => {
    const { cacheDirectory, compile, firstBundles, listBundles } = await createCachedApp();
    const leasePath = join(cacheDirectory, ".leases", "earlier-process.json");
    const lease = { host: hostname(), pid: process.pid, since: Date.now() - 2 * HOUR_MS };
    await writeFile(leasePath, JSON.stringify(lease));

    await compile();
    const whileRunning = await listBundles();
    expect([...firstBundles].every((name) => whileRunning.has(name))).toBe(true);

    const staleRefresh = new Date(Date.now() - HOUR_MS);
    await utimes(leasePath, staleRefresh, staleRefresh);
    await pruneAuthoredModuleCache();
    const afterwards = await listBundles();
    expect([...firstBundles].some((name) => !afterwards.has(name))).toBe(true);
  });

  it("overwrites modified and symlinked cache files on disk instead of reusing them", async () => {
    const app = await createAppRoot("eve-authored-module-cache-integrity-", { files: {} });
    const root = await realpath(app.appRoot);
    const cacheDirectory = join(root, AUTHORED_MODULE_BUNDLE_DIRECTORY_PATH);
    await mkdir(cacheDirectory, { recursive: true });

    const expected = "export default 'trusted-bundle';\n";
    const modified = "export default 'corrupt-bundle';\n";
    expect(Buffer.byteLength(modified, "utf8")).toBe(Buffer.byteLength(expected, "utf8"));

    const modifiedFile = join(cacheDirectory, "0123456789abcdef0123456789abcdef01234567.mjs");
    await writeFile(modifiedFile, modified, "utf8");
    const rewrittenModified = writeAuthoredModuleCacheFile(
      cacheDirectory,
      "0123456789abcdef0123456789abcdef01234567.mjs",
      expected,
    );
    expect(rewrittenModified).toBe(modifiedFile);
    expect(await readFile(modifiedFile, "utf8")).toBe(expected);

    const outsideTarget = join(root, "outside-module.mjs");
    await writeFile(outsideTarget, modified, "utf8");
    const symlinkFile = join(cacheDirectory, "fedcba9876543210fedcba9876543210fedcba98.mjs");
    await symlink(outsideTarget, symlinkFile);
    const rewrittenSymlink = writeAuthoredModuleCacheFile(
      cacheDirectory,
      "fedcba9876543210fedcba9876543210fedcba98.mjs",
      expected,
    );
    expect(rewrittenSymlink).toBe(symlinkFile);
    const stats = await lstat(symlinkFile);
    expect(stats.isSymbolicLink()).toBe(false);
    expect(stats.isFile()).toBe(true);
    expect(await readFile(symlinkFile, "utf8")).toBe(expected);
    expect(await readFile(outsideTarget, "utf8")).toBe(modified);
  });

  it("publishes new bundles atomically when concurrent workers race on an empty or recreated cache", async () => {
    const app = await createAppRoot("eve-authored-module-cache-race-", { files: {} });
    const cacheDirectory = join(await realpath(app.appRoot), AUTHORED_MODULE_BUNDLE_DIRECTORY_PATH);
    await mkdir(cacheDirectory, { recursive: true });

    const workers = 4;
    const coldRounds = 20;
    const totalRounds = 40;
    const padding = JSON.stringify("x".repeat(512 * 1024));
    const cacheModuleUrl = new URL("./authored-module-cache.ts", import.meta.url).href;
    const barrier = new SharedArrayBuffer(8);

    const workerScript = `
      import { readdirSync, rmSync } from "node:fs";
      import { pathToFileURL } from "node:url";
      import { parentPort, workerData } from "node:worker_threads";

      const { writeAuthoredModuleCacheFile } = await import(workerData.cacheModuleUrl);
      const state = new Int32Array(workerData.barrier);
      const failures = [];

      for (let round = 0; round < workerData.totalRounds; round++) {
        const expectedArrivals = (round + 1) * workerData.workers;
        if (Atomics.add(state, 0, 1) + 1 === expectedArrivals) {
          if (round >= workerData.coldRounds) {
            try {
              for (const name of readdirSync(workerData.cacheDirectory)) {
                if (name.endsWith(".tmp")) {
                  failures.push(\`round \${round - 1}: leaked temp file \${name}\`);
                }
              }
            } catch {}
            rmSync(workerData.cacheDirectory, {
              force: true,
              maxRetries: 5,
              recursive: true,
              retryDelay: 20,
            });
          }
          Atomics.store(state, 1, round + 1);
          Atomics.notify(state, 1);
        } else {
          while (Atomics.load(state, 1) < round + 1) {
            Atomics.wait(state, 1, round, 100);
          }
        }

        const code = \`const padding = \${workerData.padding};\\nexport default { ok: true, round: \${round}, length: padding.length };\\n\`;
        try {
          const filePath = writeAuthoredModuleCacheFile(
            workerData.cacheDirectory,
            \`module-\${round}.mjs\`,
            code,
          );
          const imported = await import(pathToFileURL(filePath).href);
          if (imported.default?.ok !== true || imported.default?.round !== round) {
            failures.push(\`round \${round}: unexpected export \${JSON.stringify(Object.keys(imported))}\`);
          }
        } catch (error) {
          failures.push(\`round \${round}: \${error instanceof Error ? error.message : String(error)}\`);
        }
      }

      parentPort.postMessage(failures);
    `;

    const spawned: Worker[] = [];
    try {
      const results = await Promise.all(
        Array.from({ length: workers }, () => {
          const worker = new Worker(workerScript, {
            eval: true,
            execArgv: [],
            workerData: {
              barrier,
              cacheDirectory,
              cacheModuleUrl,
              coldRounds,
              padding,
              totalRounds,
              workers,
            },
          });
          spawned.push(worker);
          return new Promise<string[]>((resolve, reject) => {
            worker.once("message", (failures: string[]) => resolve(failures));
            worker.once("error", reject);
            worker.once("exit", (code) => {
              if (code !== 0) reject(new Error(`Worker exited with code ${code}`));
            });
          });
        }),
      );

      expect(results.flat()).toEqual([]);
      const entries = await readdir(cacheDirectory);
      expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      await Promise.all(spawned.map((worker) => worker.terminate()));
    }
  });
});
