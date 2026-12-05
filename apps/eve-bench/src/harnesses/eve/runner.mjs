// Runs inside the task container: boots the built eve server, sends the task
// instruction as one session (then each follow-up message of turns.json, one per settled turn), follows the v27 event stream to its boundary,
// ends the session so HostSandbox cleans up, and writes /logs/agent/{events.ndjson,result.json,server.log}.
// Talks to the server over plain HTTP so the bundle ships no node_modules.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, createWriteStream, existsSync } from "node:fs";
import { copyFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  acceptV27Record,
  v27Boundary,
  v27Compaction,
  v27FinalMessage,
  v27Metrics,
  v27Overhead,
  v27Usage,
} from "./v27-wire.mjs";

const projectDir = requireEnv("EVE_PROJECT_DIR");
const instructionPath = requireEnv("EVE_INSTRUCTION_PATH");
const taskWorkdir = requireEnv("EVE_BENCH_TASK_WORKDIR");
const logsDir = process.env.EVE_AGENT_LOGS_DIR ?? "/logs/agent";
const host = process.env.EVE_HOST ?? "127.0.0.1";
const port = Number(process.env.EVE_PORT ?? "3024");
const serverUrl = `http://${host}:${port}`;
const startupTimeoutMs = Number(process.env.EVE_STARTUP_TIMEOUT_MS ?? "60000");
const DEFAULT_AGENT_TIMEOUT_MS = 60 * 60 * 1000;
const RESULT_WRITE_MARGIN_MS = 30_000;
const configuredTimeoutMs = Number(process.env.EVE_AGENT_TIMEOUT_MS);
const agentTimeoutMs =
  Number.isFinite(configuredTimeoutMs) && configuredTimeoutMs > 0
    ? configuredTimeoutMs
    : DEFAULT_AGENT_TIMEOUT_MS;
const resultMarginMs = Math.min(RESULT_WRITE_MARGIN_MS, agentTimeoutMs / 10);
const streamDeadline = Date.now() + agentTimeoutMs - resultMarginMs;

// Ephemeral per-run token for production HTTP Basic auth (apps using verifyHttpBasic).
const authToken = process.env.EVE_BENCH_AUTH_TOKEN || randomBytes(24).toString("hex");
const authHeaders = {
  authorization: `Basic ${Buffer.from(`eve-bench:${authToken}`).toString("base64")}`,
};

await mkdir(logsDir, { recursive: true });
const eventsPath = join(logsDir, "events.ndjson");
const resultPath = join(logsDir, "result.json");
const serverLogPath = join(logsDir, "server.log");
const timingPath = join(logsDir, "runner-timing.ndjson");
const answerPath = join(taskWorkdir, "answer.json");
const turnsPath = join(dirname(instructionPath), "turns.json");
const MAX_FOLLOW_UPS = 200;
const FOLLOW_UP_READY_TIMEOUT_MS = 20_000;

function timing(milestone) {
  appendFileSync(
    timingPath,
    `${JSON.stringify({ wallTime: new Date().toISOString(), monotonicNs: process.hrtime.bigint().toString(), milestone })}\n`,
  );
}

let server;
let sessionId;
let sessionEnded = false;
const rootWire = { cursor: 0 };
let wroteResult = false;
try {
  await owned("benchmark.runner", async () => {
    await copyFile(
      join(projectDir, ".output", ".eve", "compile", "compiled-agent-manifest.json"),
      join(logsDir, "compiled-agent-manifest.json"),
    ).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
    await writeFile(eventsPath, "");
  });
  timing("runner.start");
  await owned("benchmark.runner", () => restoreHostResources(projectDir));

  server = startServer();
  timing("server.spawned");
  await waitForHealth(server);
  timing("health.ready");

  const instruction = await owned("benchmark.runner", () => readFile(instructionPath, "utf8"));
  const followUps = await owned("benchmark.runner", () => readFollowUps(turnsPath));
  timing("instruction.read");
  sessionId = await createSession(instruction);
  timing("session.created");

  const events = await followStream(sessionId, (milestone) => timing(milestone), {
    wire: rootWire,
    eventsPath,
  });
  for (const [index, followUp] of followUps.entries()) {
    const boundary = events.findLast(v27Boundary);
    if (boundary?.type !== "turn.settled" || boundary.data?.outcome !== "completed") break;
    await postFollowUp(sessionId, followUp);
    timing(`turn.${index + 2}.sent`);
    const next = await followStream(
      sessionId,
      (milestone) => timing(`turn.${index + 2}.${milestone}`),
      {
        wire: rootWire,
        eventsPath,
      },
    );
    for (const event of next) events.push(event);
  }
  sessionEnded = events.some((event) => event.type === "session.ended");

  await owned("benchmark.runner", () =>
    writeFile(eventsPath, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`),
  );
  timing("events.written");

  const status = statusFromEvents(events);
  const pendingInputRequests = pendingQuestions(events);
  const failure = pendingInputRequests.length
    ? { type: "input.unanswered", message: "Agent paused waiting for user input" }
    : (failureFromStatus(status) ?? incompleteReplayFailure(events, followUps.length));
  const message = v27FinalMessage(events);
  if (typeof message !== "string" && !failure) {
    throw new Error("session completed without terminal assistant text");
  }
  const sessionMetrics = pendingInputRequests.length ? undefined : v27Metrics(events);
  const usage = v27Usage(events);
  const summary = {
    status,
    sessionId,
    message,
    inputRequests: pendingInputRequests,
    ...(usage ? { usage } : {}),
    ...(events.some((e) => e.type === "model.settled" && e.data?.outcome === "completed")
      ? { reachedModel: true }
      : {}),
    models: { root: modelIds(events), delegates: {} },
    ...(sessionMetrics ? { sessionMetrics } : {}),
    overhead: v27Overhead(events),
    ...compactionField(events),
    eventCount: events.length,
    failure,
  };
  await owned("benchmark.runner", () =>
    writeFile(resultPath, `${JSON.stringify(summary, null, 2)}\n`),
  );
  timing("result.written");
  wroteResult = true;
  await writeAnswer(failure?.type === "replay.incomplete" ? "" : (message ?? ""));
  if (summary.failure) throw new Error(summary.failure.message);
} catch (error) {
  await writeFile(answerPath, "", { flag: "wx" }).catch(() => undefined);
  if (!wroteResult) {
    const streamed = await readStreamedEvents(eventsPath);
    const usage = v27Usage(streamed);
    await writeFile(
      resultPath,
      `${JSON.stringify(
        {
          status: "failed",
          inputRequests: [],
          ...(usage ? { usage } : {}),
          ...(streamed.some((e) => e.type === "model.settled" && e.data?.outcome === "completed")
            ? { reachedModel: true }
            : {}),
          overhead: v27Overhead(streamed),
          ...compactionField(streamed),
          eventCount: streamed.length,
          failure: { type: failureType(error), message: error?.message ?? String(error) },
        },
        null,
        2,
      )}\n`,
    );
    timing("result.written");
  }
  throw error;
} finally {
  if (server && sessionId && !sessionEnded && server.exitCode === null) {
    await endSession(sessionId, rootWire);
  }
  if (server) {
    timing("stop.start");
    await stopServer(server);
    timing("stop.end");
  }
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set`);
  return value;
}

async function owned(type, run) {
  try {
    return await run();
  } catch (error) {
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
      failureType: type,
    });
  }
}

function failureType(error) {
  if (typeof error?.failureType === "string") return error.failureType;
  return error?.agentTimeout ? "agent.timeout" : "harness.error";
}

function pendingQuestions(events) {
  const requests = new Map();
  for (const event of events) {
    if (event.type === "interaction.opened" && event.data?.request?.kind === "question") {
      requests.set(event.data.interactionId, {
        requestId: event.data.interactionId,
        ...event.data.request,
      });
    }
    if (event.type === "interaction.settled") requests.delete(event.data?.interactionId);
  }
  return [...requests.values()];
}

async function writeAnswer(text) {
  try {
    await writeFile(answerPath, text);
    timing("answer.written");
  } catch (error) {
    process.stderr.write(`[eve-bench] could not write ${answerPath}: ${error?.message ?? error}\n`);
  }
}

async function restoreHostResources(appDir) {
  const hostResources = join(appDir, ".output/server/agent");
  if (existsSync(hostResources) && !existsSync(join(appDir, "agent"))) {
    await cp(hostResources, join(appDir, "agent"), {
      recursive: true,
      force: false,
      errorOnExist: true,
    });
  }
}

function startServer() {
  const log = createWriteStream(serverLogPath, { flags: "a" });
  const entry = join(projectDir, ".output", "server", "index.mjs");
  const serverOnlyEnv = {
    ...(process.env.EVE_BENCH_DEV_MODE === "1" ? { EVE_DEV: "1" } : {}),
    EVE_BENCH_AUTH_TOKEN: authToken,
    HOST: host,
    NITRO_HOST: host,
    NITRO_PORT: String(port),
    PORT: String(port),
  };
  const child = spawn(process.execPath, [entry], {
    cwd: projectDir,
    env: { ...process.env, ...serverOnlyEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  child.once("exit", (code, signal) => {
    log.write(`\n[eve-server exited code=${code ?? ""} signal=${signal ?? ""}]\n`);
  });
  return child;
}

async function waitForHealth(child) {
  const deadline = Date.now() + startupTimeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`eve server exited before becoming healthy (code ${child.exitCode})`);
    }
    try {
      const response = await fetch(`${serverUrl}/eve/v1/health`);
      if (response.ok) return;
      lastError = new Error(`health returned ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for eve health: ${lastError?.message ?? "unknown"}`);
}

async function createSession(message) {
  const response = await fetch(`${serverUrl}/eve/v1/session`, {
    method: "POST",
    headers: { ...authHeaders, "content-type": "application/json" },
    body: JSON.stringify({ message }),
  });
  if (!response.ok) {
    throw new Error(`session create failed: ${response.status} ${await response.text()}`);
  }
  const payload = await response.json();
  const id = payload?.sessionId;
  if (typeof id !== "string" || !id) throw new Error("session create returned no sessionId");
  return id;
}

async function readFollowUps(path) {
  if (!existsSync(path)) return [];
  let parsed;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new Error(`turns.json is not valid JSON: ${error?.message ?? error}`);
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length > MAX_FOLLOW_UPS ||
    parsed.some((message) => typeof message !== "string" || !message.trim())
  ) {
    throw new Error(`turns.json must be an array of at most ${MAX_FOLLOW_UPS} non-empty strings`);
  }
  return parsed;
}

function compactionField(events) {
  const compaction = v27Compaction(events);
  return compaction ? { compaction } : {};
}

/** Sends the next user message to the open session, waiting briefly while it is not yet ready for one. */
async function postFollowUp(id, message) {
  const deadline = Math.min(Date.now() + FOLLOW_UP_READY_TIMEOUT_MS, streamDeadline);
  let delayMs = 250;
  for (;;) {
    const response = await fetch(`${serverUrl}/eve/v1/session/${encodeURIComponent(id)}`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ message }),
      signal: AbortSignal.timeout(Math.max(500, deadline - Date.now())),
    });
    const body = await response.text();
    if (response.ok) return;
    if (!body.includes("session_not_ready") || Date.now() >= deadline) {
      throw new Error(`follow-up message failed: ${response.status} ${body}`);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, deadline - Date.now())));
    delayMs = Math.min(delayMs * 2, 2_000);
  }
}

/** Ends the session so HostSandbox.onSessionEnd() terminates background processes and cleans up $EVE_SKILLS_DIR. */
async function endSession(id, wire) {
  const endDeadline = Date.now() + 5_000;
  try {
    const response = await fetch(`${serverUrl}/eve/v1/session/${encodeURIComponent(id)}/end`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ reason: "benchmark complete" }),
      signal: AbortSignal.timeout(Math.max(500, endDeadline - Date.now())),
    });
    await response.body?.cancel().catch(() => {});
    if (!response.ok) return;
    await followStream(id, () => {}, {
      wire,
      deadline: endDeadline,
      partial: true,
      until: (event) => event.type === "session.ended",
    });
  } catch {
    // Best-effort cleanup before stopping the server.
  }
}

async function followStream(id, onMilestone, options = {}) {
  const events = [];
  let sawFirstEvent = false;
  const wire = options.wire ?? { cursor: 0 };
  const deadline = options.deadline ?? streamDeadline;
  const stopAt = options.until ?? v27Boundary;
  const unsettled = () =>
    Object.assign(
      new Error(
        `stream for session ${id} did not settle before the agent timeout: no session boundary arrived`,
      ),
      { agentTimeout: true },
    );
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      if (options.partial) return events;
      throw unsettled();
    }
    const url = new URL(`${serverUrl}/eve/v1/session/${encodeURIComponent(id)}/stream`);
    if (wire.cursor > 0) url.searchParams.set("startIndex", String(wire.cursor));
    try {
      const response = await fetch(url, {
        headers: authHeaders,
        signal: AbortSignal.timeout(remaining),
      });
      if (!response.ok || !response.body) {
        throw new Error(`stream failed: ${response.status} ${await response.text()}`);
      }
      const header = response.headers.get("x-eve-stream-version");
      if (header !== "27") {
        throw new Error(
          `eve stream version ${header ?? "missing"} is unsupported (requires x-eve-stream-version: 27)`,
        );
      }
      for await (const record of ndjson(response.body)) {
        const facts = acceptV27Record(wire, record);
        let done = false;
        for (const event of facts) {
          events.push(event);
          if (options.eventsPath) appendFileSync(options.eventsPath, `${JSON.stringify(event)}\n`);
          if (!sawFirstEvent) {
            sawFirstEvent = true;
            onMilestone("stream.first_event");
          }
          if (stopAt(event)) done = true;
        }
        if (done) {
          onMilestone("stream.boundary");
          await response.body.cancel().catch(() => {});
          return events;
        }
        if (record?.$eve === "stream.ended") break;
      }
    } catch (error) {
      if (error?.name === "TimeoutError") {
        if (options.partial) return events;
        throw unsettled();
      }
      if (!(error instanceof TypeError && error.message === "terminated")) throw error;
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(250, Math.max(0, deadline - Date.now()))),
    );
  }
}

async function readStreamedEvents(path) {
  const text = await readFile(path, "utf8").catch(() => "");
  const events = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // A line cut off by the deadline is not a complete event.
    }
  }
  return events;
}

async function* ndjson(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) yield JSON.parse(line);
    }
  }
}

function statusFromEvents(events) {
  const boundary = events.findLast(v27Boundary);
  if (boundary?.type === "session.ended")
    return boundary.data?.outcome === "completed" ? "completed" : "failed";
  if (boundary?.type === "turn.settled")
    return boundary.data?.outcome === "completed" ? "waiting" : "failed";
  if (boundary?.type === "turn.paused") return "waiting";
  return "unknown";
}

function modelIds(events) {
  return [
    ...new Set(
      events
        .filter((e) => e.type === "model.started")
        .map((e) => e.data?.modelId)
        .filter((id) => typeof id === "string"),
    ),
  ];
}

function incompleteReplayFailure(events, followUpCount) {
  if (followUpCount === 0) return null;
  const settled = events.filter((event) => event.type === "turn.settled").length;
  if (settled > followUpCount) return null;
  return {
    type: "replay.incomplete",
    message: `turns.json replay settled ${settled} of ${followUpCount + 1} turns before the session paused or ended`,
  };
}

function failureFromStatus(status) {
  if (status === "completed" || status === "waiting") return null;
  return { type: "session.failed", message: `Session ended with status ${status}` };
}

async function stopServer(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve();
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
