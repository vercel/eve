// Runtime route probe: how fast a built eve server answers its HTTP routes,
// and what serving compiled agents through `eve/internal/compiled-artifacts-override`
// adds. Prints one JSON object per run, the shape scripts/eval-benchmark/framework-records.mjs reads.
//
//   node scripts/benchmark-routes.mjs <package-root> [runs]
//   node scripts/benchmark-routes.mjs <package-root> [runs] --compare <other-package-root>
//
// `--compare` runs both packages on this machine, alternating runs, and prints the
// median of every metric side by side. It exits 1 when the warm path calls `materialize`.
//
// Each run builds nothing new: one app (a mock model, one tool, an open eve channel
// with agent info, an open MCP channel) is built once per package, then served by fresh
// `node .output/server/index.mjs` processes. A preload module (`--import`) counts the
// bytes of every module Node loads, every `stat` and `lstat` call, and every
// `materialize` call, and answers snapshot requests over IPC.
//
//   default   cold: process start to listening, first health and info, bytes loaded;
//             warm: p50 of health, info and a channel POST, and `stat` calls per request
//   override  the same server with an override installed that serves a portable
//             bundle from an archive. Cold: first info (total, materialize, the rest
//             is loading). Warm: p50 of info, channel POST and an MCP tool call, and
//             `materialize` calls and `stat` calls per request (the first should be 0).
//             `materialize` unpacks only when the bundle is not on disk, as a
//             materializer that is called again must.
//   resume    a second server process with the unpacked bundle wiped sends another
//             message to a session the first one started: cold, then warm
//   rss       growth of resident memory after the server has served 10 distinct agents
//
// A package without `eve/bundle` and `eve/internal/compiled-artifacts-override`
// (main before they landed, older releases) gets the default metrics, and `null` for
// every `override*` metric.
import { execFile as execFileCallback, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

const WARMUP_REQUESTS = 3;
const WARM_REQUESTS = 15;
const AMBIENT_ENV = [
  "CI",
  "TEST",
  "VERCEL",
  "EVE_DEV",
  "SERVER_SHUTDOWN_TIMEOUT",
  "NITRO_UNIX_SOCKET",
];
const AGENT_COUNT = 10;
const BUILD_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 60_000;
const LISTEN_TIMEOUT_MS = 60_000;
const AGENT_HEADER = "x-routes-agent";

const METRIC_KEYS = [
  "coldImportMs",
  "coldHealthMs",
  "coldInfoMs",
  "coldLoadedBytes",
  "warmHealthP50Ms",
  "warmInfoP50Ms",
  "warmChannelP50Ms",
  "warmDefaultStatCount",
  "overrideColdTotalMs",
  "overrideColdMaterializeMs",
  "overrideColdLoadMs",
  "overrideColdMaterializeCount",
  "overrideWarmInfoP50Ms",
  "overrideWarmChannelP50Ms",
  "overrideWarmToolP50Ms",
  "overrideWarmMaterializeCount",
  "overrideWarmStatCount",
  "overrideResumeColdMs",
  "overrideResumeWarmMs",
  "overrideMultiAgentRssBytes",
];

const PRELOAD = `
import fs from "node:fs";
import fsp from "node:fs/promises";
import { execFile } from "node:child_process";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const counters = { loadedBytes: 0, statCount: 0, materializeCount: 0, materializeMs: 0 };

registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (result.source != null) counters.loadedBytes += Buffer.byteLength(result.source);
    return result;
  },
});
for (const [target, names] of [
  [fs, ["stat", "statSync", "lstat", "lstatSync"]],
  [fsp, ["stat", "lstat"]],
]) {
  for (const name of names) {
    const original = target[name];
    target[name] = function (...args) {
      counters.statCount += 1;
      return original.apply(this, args);
    };
  }
}
syncBuiltinESMExports();

const { ROUTES_PROBE_AGENTS_DIR: agentsDir, ROUTES_PROBE_ARCHIVE: archive } = process.env;
if (agentsDir !== undefined) {
  globalThis[Symbol.for("eve.compiledArtifactsOverride")] = {
    resolve(request) {
      const id = request.headers.get("${AGENT_HEADER}");
      if (id === null) return undefined;
      return { kind: "disk", appRoot: join(agentsDir, id), materializationRef: id + "@v1" };
    },
    async materialize(source) {
      counters.materializeCount += 1;
      const start = performance.now();
      const target = join(source.appRoot, ".eve");
      if (!fs.existsSync(join(target, "compile", "compile-metadata.json"))) {
        const staging = join(source.appRoot, ".unpack-" + counters.materializeCount);
        await fsp.mkdir(staging, { recursive: true });
        await run("tar", ["-xzf", archive, "-C", staging]);
        try {
          await fsp.rename(join(staging, ".eve"), target);
        } catch (error) {
          if (!fs.existsSync(target)) throw error;
        }
        await fsp.rm(staging, { recursive: true, force: true });
      }
      counters.materializeMs += performance.now() - start;
    },
  };
}

process.on("message", (message) => {
  if (message?.type !== "snapshot") return;
  process.send({
    id: message.id,
    ...counters,
    rssBytes: process.memoryUsage().rss,
  });
  if (message.reset) {
    counters.loadedBytes = 0;
    counters.statCount = 0;
    counters.materializeCount = 0;
    counters.materializeMs = 0;
  }
});
`;

const args = process.argv.slice(2);
const compareAt = args.indexOf("--compare");
const otherRoot = compareAt === -1 ? undefined : args.splice(compareAt, 2)[1];
if (compareAt !== -1 && otherRoot === undefined) throw new Error("--compare needs a package root.");
const packageRoot = resolve(args[0] ?? "packages/eve");
const runs = Number(args[1] ?? 3);
if (!Number.isInteger(runs) || runs < 1) throw new Error("Expected a positive run count.");

const root = await mkdtemp(join(tmpdir(), "eve-routes-benchmark-"));
const preloadPath = join(root, "preload.mjs");
await writeFile(preloadPath, PRELOAD);
console.log(
  JSON.stringify({
    root,
    packageRoot,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
  }),
);

try {
  const subjects = [await prepare("base", packageRoot)];
  if (otherRoot !== undefined) subjects.push(await prepare("other", resolve(otherRoot)));
  const results = subjects.map(() => []);
  for (let run = 1; run <= runs; run++) {
    for (const [index, subject] of subjects.entries()) {
      const metrics = await measure(subject, run);
      results[index].push(metrics);
      if (otherRoot === undefined) console.log(JSON.stringify({ run, mode: "routes", ...metrics }));
    }
  }
  if (otherRoot === undefined) {
    console.log(JSON.stringify({ mode: "routes", medians: medians(results[0]) }));
  } else {
    process.exitCode = printComparison(subjects, results);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}

// Builds the app once for a package and, where supported, compiles its portable bundle.
async function prepare(label, evePackage) {
  const exports = JSON.parse(await readFile(join(evePackage, "package.json"), "utf8")).exports;
  const overrideSupported =
    exports["./bundle"] !== undefined &&
    exports["./internal/compiled-artifacts-override"] !== undefined;
  const dir = join(root, label);
  const appRoot = join(dir, "app");
  const env = { ...process.env, EVE_TELEMETRY_DISABLED: "1" };
  for (const name of AMBIENT_ENV) delete env[name];
  await mkdir(join(appRoot, "agent", "tools"), { recursive: true });
  await mkdir(join(appRoot, "agent", "channels"), { recursive: true });
  await mkdir(join(appRoot, "node_modules"), { recursive: true });
  await symlink(evePackage, join(appRoot, "node_modules", "eve"), "junction");
  const files = {
    "package.json": JSON.stringify({
      name: "eve-routes-benchmark",
      private: true,
      type: "module",
      dependencies: { eve: "*" },
    }),
    "agent/instructions.md": "You are a helpful assistant.\n",
    "agent/agent.ts": `import { defineAgent } from "eve";
import { mockModel } from "eve/evals";
export default defineAgent({ model: mockModel("ready"), modelContextWindowTokens: 1_000_000 });
`,
    "agent/tools/lookup.ts": `export default { description: "Looks a value up.", execute: async () => 42 };
`,
    "agent/channels/eve.ts": `import { none } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";
const anonymous = none();
export default eveChannel({
  auth: [async (event) => ({ ...(await anonymous(event)), allowAgentInfo: true })],
});
`,
    "agent/channels/mcp.ts": `import { none } from "eve/channels/auth";
import { mcpChannel } from "eve/channels/mcp";
export default mcpChannel({ auth: [none()], agent: false, tools: true });
`,
  };
  for (const [path, content] of Object.entries(files))
    await writeFile(join(appRoot, path), content);
  await execFile(process.execPath, [join(evePackage, "bin", "eve.js"), "build"], {
    cwd: appRoot,
    env,
    timeout: BUILD_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });

  let archive;
  let client;
  if (overrideSupported) {
    const { compilePortableBundle } = await import(exportUrl(evePackage, exports, "./bundle"));
    const outDir = join(dir, "bundle");
    await compilePortableBundle({ startPath: appRoot, outDir, prewarmSandboxes: false });
    archive = join(dir, "bundle.tgz");
    await execFile("tar", ["-czf", archive, "-C", outDir, ".eve"]);
  }
  ({ Client: client } = await import(exportUrl(evePackage, exports, "./client")));
  return { label, evePackage, appRoot, archive, Client: client, dir };
}

function exportUrl(evePackage, exports, key) {
  const entry = exports[key];
  const target = typeof entry === "string" ? entry : (entry.import ?? entry.default);
  return pathToFileURL(join(evePackage, target)).href;
}

async function measure(subject, run) {
  const metrics = Object.fromEntries(METRIC_KEYS.map((key) => [key, null]));
  Object.assign(metrics, await measureDefault(subject));
  if (subject.archive !== undefined) Object.assign(metrics, await measureOverride(subject, run));
  return Object.fromEntries(
    Object.entries(metrics).map(([key, value]) => [
      key,
      value === null ? null : Math.round(value * 100) / 100,
    ]),
  );
}

async function measureDefault(subject) {
  const server = await startServer(subject);
  try {
    const coldHealthMs = (await call(server, "GET", "/eve/v1/health")).ms;
    const coldInfoMs = (await call(server, "GET", "/eve/v1/info")).ms;
    const { loadedBytes } = await server.snapshot(true);
    const health = () => call(server, "GET", "/eve/v1/health");
    const info = () => call(server, "GET", "/eve/v1/info");
    const channel = channelTurn(subject, server);
    await repeat(WARMUP_REQUESTS, [health, info, channel]);
    await server.snapshot(true);
    const warm = await sample([health, info]);
    const { statCount } = await server.snapshot(true);
    const [warmChannel] = await sample([channel]);
    return {
      coldImportMs: server.importMs,
      coldHealthMs,
      coldInfoMs,
      coldLoadedBytes: loadedBytes,
      warmHealthP50Ms: warm[0],
      warmInfoP50Ms: warm[1],
      warmChannelP50Ms: warmChannel,
      warmDefaultStatCount: statCount / (2 * WARM_REQUESTS),
    };
  } finally {
    await server.stop();
  }
}

async function measureOverride(subject, run) {
  const agents = join(subject.dir, `agents-${run}`);
  await seedAgents(subject, agents, AGENT_COUNT);
  const options = { agents, headers: { [AGENT_HEADER]: "a0" } };
  const metrics = {};

  const first = await startServer(subject, options);
  let sessionId;
  try {
    await first.snapshot(true);
    const info = () => call(first, "GET", "/eve/v1/info", options);
    metrics.overrideColdTotalMs = (await info()).ms;
    const cold = await first.snapshot(true);
    metrics.overrideColdMaterializeMs = cold.materializeMs;
    metrics.overrideColdLoadMs = Math.max(0, metrics.overrideColdTotalMs - cold.materializeMs);
    metrics.overrideColdMaterializeCount = cold.materializeCount;

    const channel = channelTurn(subject, first, options.headers);
    const tool = () => callTool(first, options);
    await repeat(WARMUP_REQUESTS, [info, tool, channel]);
    await first.snapshot(true);
    const warm = await sample([info, tool]);
    const readOnly = await first.snapshot(false);
    const [warmChannel] = await sample([channel]);
    const counted = await first.snapshot(true);
    metrics.overrideWarmInfoP50Ms = warm[0];
    metrics.overrideWarmToolP50Ms = warm[1];
    metrics.overrideWarmChannelP50Ms = warmChannel;
    metrics.overrideWarmMaterializeCount = counted.materializeCount;
    metrics.overrideWarmStatCount = readOnly.statCount / (2 * WARM_REQUESTS);

    const client = new subject.Client({ baseUrl: first.url, headers: options.headers });
    const created = await client.sessions.create({ message: "start" });
    sessionId = created.session.id;
    await created.delivery.result();
  } finally {
    await first.stop();
  }

  await wipeAgents(agents, AGENT_COUNT);
  const second = await startServer(subject, options);
  try {
    const client = new subject.Client({ baseUrl: second.url, headers: options.headers });
    const session = client.sessions.attach(sessionId);
    for (const key of ["overrideResumeColdMs", "overrideResumeWarmMs"]) {
      const start = performance.now();
      const delivery = await session.send("resume");
      await delivery.result();
      metrics[key] = performance.now() - start;
    }
  } finally {
    await second.stop();
  }

  await wipeAgents(agents, AGENT_COUNT);
  const many = await startServer(subject, options);
  try {
    await call(many, "GET", "/eve/v1/health");
    const before = (await many.snapshot(true)).rssBytes;
    for (let index = 0; index < AGENT_COUNT; index++) {
      await call(many, "GET", "/eve/v1/info", { headers: { [AGENT_HEADER]: `a${index}` } });
    }
    metrics.overrideMultiAgentRssBytes = Math.max(0, (await many.snapshot(true)).rssBytes - before);
  } finally {
    await many.stop();
  }
  return metrics;
}

// Gives each agent a run root: a package.json and eve in node_modules, and no `.eve`.
async function seedAgents(subject, agents, count) {
  for (let index = 0; index < count; index++) {
    const dir = join(agents, `a${index}`);
    await mkdir(join(dir, "node_modules"), { recursive: true });
    await writeFile(join(dir, "package.json"), '{"name":"routes-agent","type":"module"}\n');
    await symlink(subject.evePackage, join(dir, "node_modules", "eve"), "junction");
  }
}

async function wipeAgents(agents, count) {
  for (let index = 0; index < count; index++)
    await rm(join(agents, `a${index}`, ".eve"), { recursive: true, force: true });
}

async function startServer(subject, { agents, headers } = {}) {
  const port = await availablePort();
  const env = {
    ...process.env,
    EVE_TELEMETRY_DISABLED: "1",
    EVE_SCHEDULES_DISABLED: "1",
    HOST: "127.0.0.1",
    NITRO_HOST: "127.0.0.1",
    NITRO_PORT: String(port),
    PORT: String(port),
  };
  for (const name of AMBIENT_ENV) delete env[name];
  if (agents !== undefined) {
    env.ROUTES_PROBE_AGENTS_DIR = agents;
    env.ROUTES_PROBE_ARCHIVE = subject.archive;
  }
  const started = performance.now();
  const child = spawn(
    process.execPath,
    ["--import", pathToFileURL(preloadPath).href, join(".output", "server", "index.mjs")],
    { cwd: subject.appRoot, env, stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  let log = "";
  const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
  const importMs = await new Promise((resolveListen, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Server did not listen in time.\n${log}`)),
      LISTEN_TIMEOUT_MS,
    );
    const onData = (chunk) => {
      log += chunk;
      if (/Listening on/.test(log)) {
        clearTimeout(timer);
        resolveListen(performance.now() - started);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", (chunk) => (log += chunk));
    exited.then((code) => reject(new Error(`Server exited (${code}) before listening.\n${log}`)));
  });
  const waiting = new Map();
  let nextId = 0;
  child.on("message", (message) => waiting.get(message.id)?.(message));
  return {
    url: `http://127.0.0.1:${port}`,
    log: () => log,
    importMs,
    headers,
    snapshot: (reset) =>
      new Promise((resolveSnapshot) => {
        const id = nextId++;
        waiting.set(id, resolveSnapshot);
        child.send({ type: "snapshot", id, reset });
      }),
    async stop() {
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(timer);
    },
  };
}

async function call(server, method, path, { headers, body } = {}) {
  const start = performance.now();
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  const ms = performance.now() - start;
  if (!response.ok)
    throw new Error(
      `${method} ${path} returned ${response.status}: ${text.slice(0, 300)}\n${server.log().slice(-2000)}`,
    );
  return { ms, text };
}

function channelTurn(subject, server, headers) {
  const client = new subject.Client({ baseUrl: server.url, headers });
  return async () => {
    const start = performance.now();
    const created = await client.sessions.create({ message: "ping" });
    const ms = performance.now() - start;
    // The request returns while the turn runs in the server; finish it before the next measurement.
    await created.delivery.result();
    return { ms };
  };
}

function callTool(server, options) {
  return call(server, "POST", "/eve/v1/mcp", {
    headers: { ...options.headers, accept: "application/json, text/event-stream" },
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "lookup", arguments: {} },
    },
  });
}

async function repeat(times, calls) {
  for (let index = 0; index < times; index++) for (const run of calls) await run();
}

// p50 of each call, taken in turn so the calls share any drift.
async function sample(calls) {
  const times = calls.map(() => []);
  for (let index = 0; index < WARM_REQUESTS; index++)
    for (const [position, run] of calls.entries()) times[position].push((await run()).ms);
  return times.map(median);
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function medians(rows) {
  return Object.fromEntries(
    METRIC_KEYS.map((key) => {
      const values = rows.map((row) => row[key]).filter((value) => value !== null);
      return [key, values.length === 0 ? null : median(values)];
    }),
  );
}

function printComparison(subjects, results) {
  const [base, other] = results.map(medians);
  const format = (value) => (value === null ? "n/a" : String(Math.round(value * 100) / 100));
  console.log(
    `${"metric".padEnd(34)}${"base".padStart(14)}${"other".padStart(14)}${"change".padStart(10)}`,
  );
  for (const key of METRIC_KEYS) {
    const change =
      base[key] === null || other[key] === null || base[key] === 0
        ? ""
        : `${Math.round((other[key] / base[key] - 1) * 100)}%`;
    console.log(
      `${key.padEnd(34)}${format(base[key]).padStart(14)}${format(other[key]).padStart(14)}${change.padStart(10)}`,
    );
  }
  const repeated = other.overrideWarmMaterializeCount;
  if (repeated !== null && repeated > 0) {
    console.log(
      `\nREGRESSION: ${subjects[1].label} calls materialize ${repeated} times on warm requests.`,
    );
    return 1;
  }
  return 0;
}

async function availablePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const { port } = server.address();
  await new Promise((resolveClose, reject) =>
    server.close((error) => (error ? reject(error) : resolveClose())),
  );
  return port;
}
