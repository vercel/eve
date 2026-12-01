// Read (never start) the server's workflow world. Export only event identity and
// stored payload sizes; the trusted publish job derives durability from this log.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { listEvalArtifacts } from "../eval-metrics/standard.mjs";
import { isMainModule } from "../lib/cli.mjs";
import { readJsonSync } from "../lib/reports.mjs";
import { cliArgs } from "./artifacts.mjs";

const PAGE_LIMIT = 1000;
const MAX_EVENTS_PER_RUN = 50_000;
const entries = (path) => (existsSync(path) ? readdirSync(path) : []);

/** Session ids of every captured session in a fixture's single eval run. */
export function sessionIdsOf(fixtureDir) {
  const evalsDir = join(fixtureDir, ".eve", "evals");
  const runs = entries(evalsDir);
  if (runs.length !== 1)
    throw new Error(`Expected one .eve/evals run in ${fixtureDir}, found ${runs.length}.`);
  const ids = new Set();
  for (const path of listEvalArtifacts(join(evalsDir, runs[0]))) {
    const artifact = readJsonSync(path);
    for (const session of artifact?.result?.sessions ?? [])
      if (typeof session?.sessionId === "string") ids.add(session.sessionId);
  }
  return [...ids].sort();
}

/** The local world's data directory a leg's server wrote. */
export function localDataDir(fixtureDir) {
  const servers = join(fixtureDir, ".eve", "eval-servers");
  const candidates = [
    ...entries(servers).map((name) => join(servers, name, ".workflow-data")),
    join(fixtureDir, ".eve", ".workflow-data"),
  ].filter((dir) => existsSync(dir));
  if (candidates.length !== 1)
    throw new Error(
      `Expected one local Workflow data directory in ${fixtureDir}, found ${candidates.length}; run \`eve eval --keep-state\` or \`eve start\`.`,
    );
  return candidates[0];
}

async function openWorld(fixtureDir) {
  const require = createRequire(join(resolve(fixtureDir), "package.json"));
  const worldPackage = process.env.EVE_E2E_WORKFLOW_WORLD;
  const entry = worldPackage
    ? require.resolve(worldPackage)
    : join(
        dirname(require.resolve("eve/package.json")),
        "dist/src/compiled/@workflow/world-local/index.js",
      );
  const { createWorld } = await import(pathToFileURL(entry).href);
  return worldPackage
    ? { name: worldPackage, world: createWorld() }
    : {
        name: "local",
        world: createWorld({ dataDir: localDataDir(fixtureDir), queueAuthKey: "read" }),
      };
}

async function listRunEvents(world, runId) {
  const events = [];
  let cursor;
  do {
    const page = await world.events.list({
      runId,
      resolveData: "all",
      pagination: { limit: PAGE_LIMIT, ...(cursor === undefined ? {} : { cursor }) },
    });
    events.push(...page.data);
    if (events.length > MAX_EVENTS_PER_RUN)
      throw new Error(`Run ${runId} has more than ${MAX_EVENTS_PER_RUN} workflow events.`);
    cursor = page.hasMore && page.cursor ? page.cursor : undefined;
  } while (cursor !== undefined);
  return events;
}

const PAYLOAD_FIELDS = ["input", "result", "output", "error"];

/** One workflow event without its payloads: identity, time, and payload sizes. */
export function summarizeWorkflowEvent(event) {
  const data = event?.eventData ?? {};
  const payloadBytes = {};
  for (const field of PAYLOAD_FIELDS) {
    const bytes = storedBytes(data[field]);
    if (bytes !== undefined) payloadBytes[field] = bytes;
  }
  return {
    eventType: event?.eventType,
    correlationId: event?.correlationId ?? null,
    createdAt: event?.createdAt ?? null,
    payloadBytes,
    ...(typeof data.stepName === "string" ? { stepName: data.stepName } : {}),
  };
}

/** Stored size of one payload: binary as is, anything else as JSON text. */
function storedBytes(value) {
  if (value === undefined || value === null) return undefined;
  if (value instanceof Uint8Array) return value.byteLength;
  return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value));
}

if (isMainModule(import.meta.url)) {
  const [fixtureDir, outDir] = cliArgs("export-world", "<fixture-dir> <out-dir>");
  const sessionIds = sessionIdsOf(fixtureDir);
  const { name, world } = await openWorld(fixtureDir);
  mkdirSync(outDir, { recursive: true });
  for (const runId of sessionIds) {
    const events = await listRunEvents(world, runId);
    writeFileSync(
      join(outDir, `${runId}.json`),
      JSON.stringify({ runId, world: name, events: events.map(summarizeWorkflowEvent) }),
    );
  }
  console.error(`Exported ${sessionIds.length} workflow runs from the ${name} world to ${outDir}.`);
  // A world may hold pools or timers open; this process only reads.
  process.exit(0);
}
