// Rewrite metrics, never attempt identity. Archive the old bytes, hide the manifest,
// replace records, then commit the manifest last. A failed rewrite restores both.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import {
  METRICS_VERSION,
  METRIC_DEFINITIONS,
  STANDARD_METRICS,
} from "../eval-metrics/standard.mjs";
import { isMainModule } from "../lib/cli.mjs";
import { prettyJson } from "../lib/reports.mjs";
import { jsonl, reportItem, sha256, tempDirectory } from "./artifacts.mjs";
import { mapLimit, putImmutable, vercelBlobStore } from "./publish.mjs";
import { LEG_ARTIFACT_PREFIX, buildRecords, legArtifactPath, readLegs } from "./records.mjs";

const DOWNLOAD_CONCURRENCY = 48;
const DOWNLOAD_ATTEMPTS = 4;

/**
 * @typedef {import("./publish.mjs").ImmutableStore & {
 *   list: (prefix: string) => Promise<string[]>,
 *   folders: (prefix: string) => Promise<string[]>,
 *   replace: (pathname: string, body: Buffer, contentType: string) => Promise<void>,
 *   remove: (pathname: string) => Promise<void>,
 * }} MutableStore `folders` lists the immediate subfolders of a prefix, each ending in `/`.
 */

/** Every published run attempt under a root, as `<root>/<run id>/<attempt>`. */
export async function listRuns(store, root) {
  const runs = await store.folders(`${root}/`);
  const attempts = await Promise.all(runs.map((run) => store.folders(run)));
  return attempts.flat().map((prefix) => prefix.replace(/\/$/, ""));
}

/**
 * @param {{ store: MutableStore, prefix: string, dryRun?: boolean }} input
 * @returns {Promise<{ status: "incomplete" | "current" | "rederived", from?: number, records?: number }>}
 */
export async function rederiveRun({ store, prefix, dryRun = false }) {
  const manifestPath = `${prefix}/manifest.json`;
  const manifestBody = await store.read(manifestPath);
  if (manifestBody === null) return { status: "incomplete" };
  const manifest = JSON.parse(manifestBody);
  const from = manifest.metrics?.metrics_version;
  if (from === METRICS_VERSION) return { status: "current", from };

  const recordsPath = `${prefix}/${manifest.files.records.path}`;
  const publishedBody = await store.read(recordsPath);
  if (publishedBody === null) throw new Error(`${recordsPath} is missing.`);
  const published = parseJsonl(publishedBody.toString("utf8"));

  const plan = {
    sha: manifest.sha,
    registry: manifest.registry,
    legs: manifest.legs.map(({ uploaded: _uploaded, ...leg }) => leg),
  };
  using temp = tempDirectory("eve-rederive-");
  await downloadLegs({ store, prefix, legs: manifest.legs, legsDir: temp.path });
  const { records } = buildRecords({
    plan,
    legs: readLegs(plan, temp.path),
    githubRunId: manifest.github_run_id,
    runAttempt: manifest.run_attempt,
  });
  const before = published.map(attemptKey).sort();
  const after = records.map(attemptKey).sort();
  if (JSON.stringify(before) !== JSON.stringify(after))
    throw new Error(
      `${prefix}: re-derived records name different attempts than the published run (${before.length} published, ${after.length} re-derived).`,
    );
  const result = { status: "rederived", from, records: records.length };
  if (dryRun) return result;

  const superseded = `superseded/metrics-v${from}/${prefix}`;
  await putImmutable(
    store,
    `${superseded}/${manifest.files.records.path}`,
    publishedBody,
    "application/x-ndjson",
  );
  await putImmutable(store, `${superseded}/manifest.json`, manifestBody, "application/json");

  const recordsBody = Buffer.from(jsonl(records));
  const digest = sha256(recordsBody);
  const next = {
    ...manifest,
    record_count: records.length,
    records_sha256: digest,
    files: {
      ...manifest.files,
      records: { ...manifest.files.records, count: records.length, sha256: digest },
    },
    metrics: {
      ...manifest.metrics,
      metrics_version: METRICS_VERSION,
      definitions: METRIC_DEFINITIONS,
      records: STANDARD_METRICS,
    },
  };
  const replace = async (body, manifest) => {
    await store.replace(recordsPath, body, "application/x-ndjson");
    await store.replace(manifestPath, manifest, "application/json");
  };
  await store.remove(manifestPath);
  try {
    await replace(recordsBody, Buffer.from(prettyJson(next)));
  } catch (cause) {
    try {
      await replace(publishedBody, manifestBody);
    } catch {
      throw new Error(
        `${prefix}: rewrite failed and the published run could not be restored; copy it back from ${superseded}/.`,
        { cause },
      );
    }
    throw new Error(`${prefix}: rewrite failed; restored the published run.`, { cause });
  }
  return result;
}

/** Download each uploaded leg's JSON artifacts into the layout records.mjs reads. */
async function downloadLegs({ store, prefix, legs, legsDir }) {
  const files = [];
  for (const leg of legs) {
    if (!leg.uploaded) continue;
    const legPrefix = `${prefix}/${legArtifactPath(leg)}/`;
    const dir = join(legsDir, `${LEG_ARTIFACT_PREFIX}${leg.leg_id}`);
    for (const pathname of await store.list(legPrefix)) {
      // Records read only JSON: meta, expected, eval details, world probes.
      if (!pathname.endsWith(".json")) continue;
      files.push({ pathname, path: join(dir, pathname.slice(legPrefix.length)) });
    }
  }
  await mapLimit(files, DOWNLOAD_CONCURRENCY, async ({ pathname, path }) => {
    const body = await readWithRetries(store, pathname);
    if (body === null) throw new Error(`${pathname} was listed but could not be read.`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  });
}

/** Thousands of reads per run: retry the transient network failures some of them hit. */
async function readWithRetries(store, pathname) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await store.read(pathname);
    } catch (error) {
      if (attempt >= DOWNLOAD_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}

function attemptKey(record) {
  return [record.fixture, record.eval_id, record.model_id, record.world, record.attempt].join("\0");
}

function parseJsonl(text) {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** The benchmark Blob store, with the in-place writes a re-derivation needs. */
async function mutableBlobStore(token) {
  const { del, list, put } = await import("@vercel/blob");
  return {
    ...(await vercelBlobStore(token)),
    async folders(prefix) {
      const folders = [];
      let cursor;
      do {
        const result = await list({ token, prefix, cursor, mode: "folded", limit: 1000 });
        folders.push(...(result.folders ?? []));
        cursor = result.hasMore ? result.cursor : undefined;
      } while (cursor !== undefined);
      return folders;
    },
    async replace(pathname, body, contentType) {
      await put(pathname, body, {
        token,
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: true,
        cacheControlMaxAge: 60,
        contentType,
      });
    },
    async remove(pathname) {
      await del(pathname, { token });
    },
  };
}

if (isMainModule(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      "dry-run": { type: "boolean", default: false },
      root: { type: "string", multiple: true, default: ["runs", "preview/runs"] },
    },
  });
  const dryRun = values["dry-run"];
  const token = process.env.EVE_BENCHMARK_BLOB_READ_WRITE_TOKEN;
  if (!token && !dryRun)
    throw new Error("EVE_BENCHMARK_BLOB_READ_WRITE_TOKEN is required to rewrite benchmark runs.");
  const store = await mutableBlobStore(token || undefined);

  const counts = { rederived: 0, current: 0, incomplete: 0, failed: 0 };
  for (const root of values.root) {
    for (const prefix of await listRuns(store, root)) {
      await reportItem(counts, prefix, async () => {
        const result = await rederiveRun({ store, prefix, dryRun });
        const detail =
          result.status === "rederived"
            ? `${dryRun ? "would re-derive" : "re-derived"} ${result.records} records from metrics v${result.from}`
            : result.status;
        return [result.status, detail];
      });
    }
  }
  console.error(
    `${dryRun ? "Would re-derive" : "Re-derived"} ${counts.rederived} runs to metrics v${METRICS_VERSION}; ${counts.current} already current, ${counts.incomplete} incomplete, ${counts.failed} failed.`,
  );
  if (counts.failed > 0) process.exitCode = 1;
}
