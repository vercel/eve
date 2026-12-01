// Raw artifacts and record files are immutable. Publish the manifest last: ingest treats it as a commit marker.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { prettyJson, readJsonSync } from "../lib/reports.mjs";
import { cliArgs, sha256 } from "./artifacts.mjs";

import {
  METRICS_VERSION,
  METRIC_DEFINITIONS,
  STANDARD_METRICS,
} from "../eval-metrics/standard.mjs";
import {
  DEV_STARTUP_ARTIFACT_PATH,
  FRAMEWORK_RECORD_METRICS,
  FRAMEWORK_RECORD_SCHEMA_VERSION,
} from "./framework-records.mjs";
import { RECORD_SCHEMA_VERSION, legArtifactPath, readLegs } from "./records.mjs";

/**
 * @typedef {{
 *   put: (pathname: string, body: Buffer, contentType: string) => Promise<void>,
 *   read: (pathname: string) => Promise<Buffer | null>,
 *   list?: (prefix: string) => Promise<string[]>,
 * }} ImmutableStore `put` must reject with an "already exists" error rather than overwrite.
 */

/** Where a plan's run is published: main's runs, or the import root for a backfill. */
export function publishRoot(plan) {
  return plan.source === undefined ? "runs" : `imports/metrics-v${METRICS_VERSION}/runs`;
}

/**
 * Importers override `root` and `source` to identify runs they did not execute.
 * @param {{ plan: any, legs: ReturnType<typeof readLegs>, recordsJsonl: string, frameworkRecordsJsonl: string, devStartupDir?: string, githubRunId: string, runAttempt: number, eveVersion: string, store: ImmutableStore, root?: string, source?: object }} input
 */
export async function publishRun({
  plan,
  legs,
  recordsJsonl,
  frameworkRecordsJsonl,
  devStartupDir,
  githubRunId,
  runAttempt,
  eveVersion,
  store,
  root = publishRoot(plan),
  source = plan.source,
}) {
  const datasets = {
    records: recordFile("records.jsonl", RECORD_SCHEMA_VERSION, recordsJsonl),
    framework_records: recordFile(
      "framework-records.jsonl",
      FRAMEWORK_RECORD_SCHEMA_VERSION,
      frameworkRecordsJsonl,
    ),
  };
  for (const record of [...datasets.records.rows, ...datasets.framework_records.rows]) {
    if (record.github_run_id !== String(githubRunId) || record.run_attempt !== runAttempt)
      throw new Error(
        `Record ${record.fixture ?? record.probe}/${record.eval_id ?? record.subject} belongs to another run.`,
      );
  }

  const prefix = `${root}/${githubRunId}/${runAttempt}`;
  const upload = (path, body) =>
    putImmutable(store, `${prefix}/${path}`, body, contentTypeOf(path));
  const tree = (dir, artifactPath) =>
    listFiles(dir).map((file) => ({
      path: `${artifactPath}/${relative(dir, file).replaceAll("\\", "/")}`,
      file,
    }));
  const uploads = [
    ...legs.flatMap(({ leg, dir }) => (dir === undefined ? [] : tree(dir, legArtifactPath(leg)))),
    ...(devStartupDir !== undefined && existsSync(devStartupDir)
      ? tree(devStartupDir, DEV_STARTUP_ARTIFACT_PATH)
      : []),
  ];
  await mapLimit(uploads, 8, ({ path, file }) => upload(path, readFileSync(file)));

  const files = {};
  for (const [key, { path, schema_version, body, rows }] of Object.entries(datasets)) {
    await upload(path, body);
    files[key] = { path, schema_version, count: rows.length, sha256: sha256(body) };
  }
  const manifest = {
    schema_version: RECORD_SCHEMA_VERSION,
    github_run_id: String(githubRunId),
    run_attempt: runAttempt,
    sha: plan.sha,
    eve_version: eveVersion,
    planned_at: plan.planned_at,
    source,
    registry: plan.registry,
    legs: legs.map(({ leg, dir }) => ({ ...leg, uploaded: dir !== undefined })),
    record_count: files.records.count,
    records_sha256: files.records.sha256,
    files,
    metrics: {
      metrics_version: METRICS_VERSION,
      definitions: METRIC_DEFINITIONS,
      records: STANDARD_METRICS,
      framework_records: FRAMEWORK_RECORD_METRICS,
    },
  };
  await upload("manifest.json", Buffer.from(prettyJson(manifest)));
  return {
    prefix,
    objects: uploads.length + 3,
    records: files.records.count,
    frameworkRecords: files.framework_records.count,
  };
}

function recordFile(path, schema_version, jsonl) {
  const rows = jsonl
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { path, schema_version, rows, body: Buffer.from(jsonl) };
}

export async function putImmutable(store, pathname, body, contentType) {
  try {
    await store.put(pathname, body, contentType);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("already exists")) throw error;
    const published = await store.read(pathname);
    if (published === null) throw new Error(`${pathname} exists but could not be read back.`);
    if (!published.equals(body)) {
      throw new Error(
        `${pathname} was already published with different content; benchmark runs are immutable. Re-run the workflow to get a new run attempt instead.`,
      );
    }
  }
}

export function listFiles(dir) {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

export function contentTypeOf(path) {
  if (path.endsWith(".json")) return "application/json";
  if (path.endsWith(".ndjson") || path.endsWith(".jsonl")) return "application/x-ndjson";
  return "application/octet-stream";
}

export async function mapLimit(items, limit, task) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await task(items[next++]);
  });
  await Promise.all(workers);
}

/** Private, immutable Blob store backed by @vercel/blob. */
export async function vercelBlobStore(token) {
  const { get, list, put } = await import("@vercel/blob");
  return {
    async put(pathname, body, contentType) {
      await put(pathname, body, {
        token,
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: false,
        cacheControlMaxAge: 31_536_000,
        contentType,
      });
    },
    async read(pathname) {
      const result = await get(pathname, { token, access: "private", useCache: false });
      return result === null ? null : Buffer.from(await new Response(result.stream).arrayBuffer());
    },
    async list(prefix) {
      const pathnames = [];
      let cursor;
      for (let page = 0; page < 100; page += 1) {
        const result = await list({ token, prefix, cursor, limit: 1000 });
        pathnames.push(...result.blobs.map((blob) => blob.pathname));
        if (!result.hasMore) return pathnames;
        cursor = result.cursor;
      }
      throw new Error(`More than 100 pages of blobs under ${prefix}.`);
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [planPath, legsDir, recordsPath, devStartupDir, frameworkRecordsPath] = cliArgs(
    "publish",
    "<plan.json> <legs-dir> <records.jsonl> <dev-startup-dir> <framework-records.jsonl>",
  );
  const token = process.env.EVE_BENCHMARK_BLOB_READ_WRITE_TOKEN;
  if (!token)
    throw new Error(
      "EVE_BENCHMARK_BLOB_READ_WRITE_TOKEN is required to publish benchmark results.",
    );
  const githubRunId = process.env.GITHUB_RUN_ID;
  if (githubRunId === undefined)
    throw new Error("GITHUB_RUN_ID is required to key the published run.");
  const plan = readJsonSync(planPath);
  const result = await publishRun({
    plan,
    legs: readLegs(plan, legsDir),
    recordsJsonl: readFileSync(recordsPath, "utf8"),
    frameworkRecordsJsonl: readFileSync(frameworkRecordsPath, "utf8"),
    devStartupDir,
    githubRunId,
    runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT ?? "1"),
    // The code under test's version, which a backfill's harness does not share.
    eveVersion: plan.eve_version,
    store: await vercelBlobStore(token),
  });
  console.error(
    `Published ${result.records} records, ${result.frameworkRecords} framework records, and ${result.objects} objects to ${result.prefix}.`,
  );
}
