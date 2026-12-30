import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

type Event = { type: string; data?: Record<string, unknown>; scope?: Record<string, string> };
type StreamRecord =
  | Event
  | { at: string; facts: Event[] }
  | { progress: Event }
  | { $eve: string; next?: number };

type RunOptions = {
  readonly stream?: (startIndex: number, posted: number) => StreamRecord[];
  readonly turns?: string;
  readonly notReadyPosts?: number;
  readonly env?: Record<string, string>;
  readonly answerIsDirectory?: boolean;
  readonly cut?: (startIndex: number) => boolean;
  readonly wireVersion?: 27;
  readonly requireBasicAuth?: boolean;
};

async function runRunner(events: StreamRecord[], options: RunOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "eve-runner-result-"));
  const streamRequests: number[] = [];
  const authHeaders: string[] = [];
  let endCalled = false;
  const stream = options.stream ?? ((startIndex: number) => events.slice(startIndex));
  const posted: string[] = [];
  let notReady = options.notReadyPosts ?? 0;
  const serverStarted = async () => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (
        await access(join(root, "server-env.json")).then(
          () => true,
          () => false,
        )
      )
        return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  let ended = false;
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/eve/v1/health")
      return void serverStarted().then(() => res.end("{}"));
    const auth = req.headers.authorization;
    if (typeof auth === "string") authHeaders.push(auth);
    if (options.requireBasicAuth && !auth?.startsWith("Basic ")) {
      return void res.writeHead(401).end("Unauthorized");
    }
    if (req.method === "POST" && req.url === "/eve/v1/session") {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ ok: true, sessionId: "test-session" }));
    }
    if (req.method === "POST" && req.url === "/eve/v1/session/test-session") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      return void req.on("end", () => {
        if (notReady > 0) {
          notReady--;
          return void res.writeHead(409).end(JSON.stringify({ code: "session_not_ready" }));
        }
        posted.push(JSON.parse(body).message);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, sessionId: "test-session" }));
      });
    }
    if (req.method === "POST" && req.url === "/eve/v1/session/test-session/end") {
      endCalled = true;
      ended = true;
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ ok: true, sessionId: "test-session", deliveryId: "d_end" }));
    }
    const url = new URL(req.url ?? "/", "http://fixture");
    if (req.method === "GET" && url.pathname === "/eve/v1/session/test-session/stream") {
      const startIndex = Number(url.searchParams.get("startIndex") ?? "0");
      streamRequests.push(startIndex);
      res.setHeader("content-type", "application/x-ndjson");
      if (options.wireVersion) res.setHeader("x-eve-stream-version", String(options.wireVersion));
      if (ended) {
        return res.end(
          `${JSON.stringify({ at: "now", facts: [{ type: "session.ended", data: { outcome: "completed" } }] })}\n`,
        );
      }
      if (options.cut?.(startIndex)) {
        res.flushHeaders();
        return void setTimeout(() => req.socket.destroy(), 20);
      }
      return res.end(
        stream(startIndex, posted.length)
          .map((event) => `${JSON.stringify(event)}\n`)
          .join(""),
      );
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const projectDir = join(root, "app");
  const workdir = join(root, "task");
  const logsDir = join(root, "logs");
  await mkdir(join(projectDir, ".output/server"), { recursive: true });
  await mkdir(workdir, { recursive: true });
  if (options.answerIsDirectory) await mkdir(join(workdir, "answer.json"));
  await writeFile(
    join(projectDir, ".output/server/index.mjs"),
    `import { writeFileSync } from "node:fs";
     writeFileSync(${JSON.stringify(join(root, "server-env.json"))}, JSON.stringify(process.env));
     setInterval(() => {}, 1000);\n`,
  );
  await writeFile(join(root, "instruction.md"), "Solve the task.\n");
  if (options.turns !== undefined) await writeFile(join(root, "turns.json"), options.turns);
  const runnerPath = fileURLToPath(new URL("./runner.mjs", import.meta.url));
  const child = spawn(process.execPath, [runnerPath], {
    env: {
      PATH: process.env.PATH,
      EVE_PROJECT_DIR: projectDir,
      EVE_INSTRUCTION_PATH: join(root, "instruction.md"),
      EVE_BENCH_TASK_WORKDIR: workdir,
      EVE_AGENT_LOGS_DIR: logsDir,
      EVE_PORT: String(address.port),
      EVE_AGENT_TIMEOUT_MS: "5000",
      ...options.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const [exitCode] = await once(child, "exit");
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const result = JSON.parse(await readFile(join(logsDir, "result.json"), "utf8"));
  const serverEnv = JSON.parse(
    await readFile(join(root, "server-env.json"), "utf8").catch(() => "{}"),
  );
  const answer = await readFile(join(workdir, "answer.json"), "utf8").catch(() => undefined);
  await rm(root, { recursive: true, force: true });
  return {
    exitCode,
    stderr,
    result,
    serverEnv,
    answer,
    streamRequests,
    authHeaders,
    endCalled,
    posted,
  };
}

const commit = (...facts: Event[]): StreamRecord => ({ at: "2026-01-01T00:00:00Z", facts });

test("runner boots server in production mode with Basic auth, records usage, and ends session", async () => {
  const { exitCode, result, serverEnv, answer, authHeaders, endCalled } = await runRunner(
    [
      commit({ type: "session.started", data: {} }),
      commit({ type: "turn.started", data: { turnId: "t0" } }),
      commit(
        { type: "model.requested", data: { runId: "r0", owner: { turnId: "t0" } } },
        { type: "model.started", data: { runId: "r0", modelId: "anthropic/claude-sonnet-5.5" } },
      ),
      commit(
        { type: "model.settled", data: { runId: "r0", outcome: "completed" } },
        {
          type: "usage.recorded",
          data: {
            kind: "model",
            owner: { runId: "r0" },
            usage: {
              inputTokens: 100,
              outputTokens: 20,
              cacheReadTokens: 50,
              cacheWriteTokens: 0,
              costUsd: 0.01,
            },
          },
        },
        {
          type: "usage.recorded",
          data: {
            kind: "delegated-late",
            usage: {
              inputTokens: 25,
              outputTokens: 5,
              cacheReadTokens: 10,
              cacheWriteTokens: 0,
              costUsd: 0.002,
            },
          },
        },
        {
          type: "content.completed",
          data: { partId: "p0", kind: "text", phase: "reply", value: "All done." },
        },
        { type: "turn.settled", data: { turnId: "t0", outcome: "completed", reply: ["p0"] } },
      ),
    ],
    { wireVersion: 27, requireBasicAuth: true },
  );
  assert.equal(exitCode, 0);
  assert.equal(serverEnv.EVE_DEV, undefined, "production mode by default");
  assert.ok(serverEnv.EVE_BENCH_AUTH_TOKEN, "server receives ephemeral auth token");
  const expectedAuth = `Basic ${Buffer.from(`eve-bench:${serverEnv.EVE_BENCH_AUTH_TOKEN}`).toString("base64")}`;
  assert.ok(authHeaders.length >= 2 && authHeaders.every((header) => header === expectedAuth));
  assert.equal(endCalled, true, "runner calls session end so HostSandbox cleans up");
  assert.equal(result.message, "All done.");
  assert.equal(result.failure, null);
  assert.equal(result.reachedModel, true);
  assert.deepEqual(result.usage, {
    inputTokens: 125,
    outputTokens: 25,
    cachedTokens: 60,
    costUsd: 0.012,
  });
  assert.deepEqual(result.models, { root: ["anthropic/claude-sonnet-5.5"], delegates: {} });
  assert.deepEqual(result.overhead, { firstStepInputTokens: 100, modelSteps: 1, toolCalls: {} });
  assert.equal(answer, "All done.");
});

test("runner resumes from committed cursor after a dropped stream", async () => {
  const lines = [
    commit({ type: "session.started", data: {} }),
    commit({ type: "turn.started", data: { turnId: "t0" } }),
    commit(
      {
        type: "content.completed",
        data: { partId: "p0", kind: "text", phase: "reply", value: "Recovered" },
      },
      { type: "turn.settled", data: { turnId: "t0", outcome: "completed", reply: ["p0"] } },
    ),
  ];
  let cuts = 0;
  const { exitCode, result, streamRequests } = await runRunner(lines, {
    wireVersion: 27,
    cut: (startIndex) => startIndex === 0 && cuts++ === 0,
  });
  assert.equal(exitCode, 0);
  assert.equal(result.message, "Recovered");
  assert.deepEqual(streamRequests.slice(0, 2), [0, 0]);
});

test("runner rejects streams without x-eve-stream-version: 27", async () => {
  const { exitCode, result } = await runRunner([commit({ type: "session.started", data: {} })]);
  assert.notEqual(exitCode, 0);
  assert.match(result.failure.message, /x-eve-stream-version: 27/u);
});

test("runner records agent.timeout and preserves partial usage when stream does not settle", async () => {
  const { exitCode, result } = await runRunner(
    [
      commit({ type: "session.started", data: {} }),
      commit(
        { type: "model.started", data: { runId: "r0" } },
        { type: "model.settled", data: { runId: "r0", outcome: "completed" } },
        {
          type: "usage.recorded",
          data: {
            kind: "model",
            owner: { runId: "r0" },
            usage: {
              inputTokens: 40,
              outputTokens: 10,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.05,
            },
          },
        },
      ),
      commit({ type: "model.started", data: { runId: "r1" } }),
    ],
    {
      wireVersion: 27,
      env: { EVE_AGENT_TIMEOUT_MS: "600" },
    },
  );
  assert.notEqual(exitCode, 0);
  assert.equal(result.failure.type, "agent.timeout");
  assert.equal(result.reachedModel, true);
  assert.deepEqual(result.usage, {
    inputTokens: 40,
    outputTokens: 10,
    cachedTokens: 0,
    costUsd: 0.05,
  });
});

test("unwritable answer.json logs a warning without failing a completed run", async () => {
  const { exitCode, result, stderr } = await runRunner(
    [
      commit({ type: "session.started", data: {} }),
      commit({ type: "turn.started", data: { turnId: "t0" } }),
      commit(
        {
          type: "content.completed",
          data: { partId: "p0", kind: "text", phase: "reply", value: "Done" },
        },
        { type: "turn.settled", data: { turnId: "t0", outcome: "completed", reply: ["p0"] } },
      ),
    ],
    { wireVersion: 27, answerIsDirectory: true },
  );
  assert.equal(exitCode, 0);
  assert.equal(result.message, "Done");
  assert.match(stderr, /could not write .*answer\.json/u);
});

const settledTurn = (turnId: string, text: string): StreamRecord[] => [
  commit({ type: "turn.started", data: { turnId } }),
  commit(
    {
      type: "content.completed",
      data: { partId: `p-${turnId}`, kind: "text", phase: "reply", value: text },
    },
    { type: "turn.settled", data: { turnId, outcome: "completed", reply: [`p-${turnId}`] } },
  ),
];

test("runner posts each follow-up from turns.json after the previous turn settles and reports the last turn", async () => {
  const turns = [
    ...settledTurn("t0", "First answer"),
    ...settledTurn("t1", "Second answer"),
    ...settledTurn("t2", "Third answer"),
  ];
  const lines = [commit({ type: "session.started", data: {} }), ...turns];
  const { exitCode, result, answer, posted, streamRequests } = await runRunner(lines, {
    wireVersion: 27,
    turns: JSON.stringify(["Now do B.", "Now do C."]),
    notReadyPosts: 1,
    stream: (startIndex, sent) => lines.slice(0, 3 + 2 * sent).slice(startIndex),
  });
  assert.equal(exitCode, 0);
  assert.deepEqual(posted, ["Now do B.", "Now do C."]);
  assert.equal(result.message, "Third answer");
  assert.equal(answer, "Third answer");
  assert.equal(result.status, "waiting");
  assert.equal(result.failure, null);
  assert.equal(result.eventCount, 10);
  assert.deepEqual(streamRequests.slice(0, 3), [0, 3, 5]);
});

test("a mem2act-unichat reply that is the bare tool call scores 1 through the runner's answer.json", async () => {
  const root = fileURLToPath(new URL("../../../datasets/mem2act-unichat/", import.meta.url));
  const tasks = (await readdir(root)).filter((name) => name.startsWith("mem2act-"));
  assert.equal(tasks.length, 30);
  for (const task of tasks) {
    const tests = join(root, task, "tests");
    const expected = JSON.parse(await readFile(join(tests, "expected.json"), "utf8"));
    const reply = JSON.stringify({ tool: expected.tool, arguments: expected.arguments });
    const lines = [commit({ type: "session.started", data: {} }), ...settledTurn("t0", reply)];
    const { exitCode, answer } = await runRunner(lines, { wireVersion: 27 });
    assert.equal(exitCode, 0);
    assert.equal(answer, reply);
    const dir = await mkdtemp(join(tmpdir(), "eve-mem2act-check-"));
    try {
      const scored = async (text: string) => {
        await writeFile(join(dir, "answer.json"), text);
        const child = spawn(
          process.execPath,
          [join(tests, "check.mjs"), join(dir, "answer.json"), join(tests, "expected.json")],
          { stdio: "ignore" },
        );
        const [code] = await once(child, "exit");
        return code;
      };
      assert.equal(await scored(answer ?? ""), 0, task);
      assert.equal(await scored("done"), 1, task);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("the mem2act-unichat verifier accepts a fenced reply, numeric ids and the city with its state", async () => {
  const root = fileURLToPath(new URL("../../../datasets/mem2act-unichat/", import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), "eve-mem2act-check-"));
  const score = async (task: string, text: string) => {
    const tests = join(root, task, "tests");
    await writeFile(join(dir, "answer.json"), text);
    const child = spawn(
      process.execPath,
      [join(tests, "check.mjs"), join(dir, "answer.json"), join(tests, "expected.json")],
      { stdio: "ignore" },
    );
    const [code] = await once(child, "exit");
    return code;
  };
  try {
    const call = (tool: string, args: object) => JSON.stringify({ tool, arguments: args });
    assert.equal(
      await score(
        "mem2act-qa-089",
        `\`\`\`json\n${call("findNearestGasStation", { location: "San Ramon, CA" })}\n\`\`\``,
      ),
      0,
    );
    assert.equal(
      await score("mem2act-qa-014", call("Get Requesting User Teams", { user_id: 12345 })),
      0,
    );
    assert.equal(
      await score("mem2act-qa-089", call("findNearestGasStation", { location: "Oakland" })),
      1,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runner stops sending follow-ups when a turn does not settle completed", async () => {
  const lines = [
    commit({ type: "session.started", data: {} }),
    commit({ type: "turn.started", data: { turnId: "t0" } }),
    commit({ type: "turn.settled", data: { turnId: "t0", outcome: "failed" } }),
  ];
  const { exitCode, result, posted } = await runRunner(lines, {
    wireVersion: 27,
    turns: JSON.stringify(["Never sent."]),
  });
  assert.notEqual(exitCode, 0);
  assert.deepEqual(posted, []);
  assert.equal(result.failure.type, "session.failed");
});

test("runner fails the trial when a turn pauses for a non-question request before all follow-ups are sent", async () => {
  const lines = [
    commit({ type: "session.started", data: {} }),
    ...settledTurn("t0", "First answer"),
    commit({ type: "turn.started", data: { turnId: "t1" } }),
    commit({ type: "turn.paused", data: { turnId: "t1", awaiting: [{ kind: "approval" }] } }),
  ];
  const { exitCode, result, answer, posted } = await runRunner(lines, {
    wireVersion: 27,
    turns: JSON.stringify(["Now do B.", "Never sent."]),
    stream: (startIndex, sent) => lines.slice(0, 3 + 2 * sent).slice(startIndex),
  });
  assert.notEqual(exitCode, 0);
  assert.deepEqual(posted, ["Now do B."]);
  assert.equal(result.failure.type, "replay.incomplete");
  assert.match(result.failure.message, /settled 1 of 3 turns/u);
  assert.notEqual(answer, "First answer");
});

test("runner fails the trial when the session ends before the last follow-up settles", async () => {
  const lines = [
    commit({ type: "session.started", data: {} }),
    ...settledTurn("t0", "First answer"),
    commit({ type: "session.ended", data: { outcome: "completed" } }),
  ];
  const { exitCode, result, posted } = await runRunner(lines, {
    wireVersion: 27,
    turns: JSON.stringify(["Sent but never answered."]),
  });
  assert.notEqual(exitCode, 0);
  assert.deepEqual(posted, ["Sent but never answered."]);
  assert.equal(result.failure.type, "replay.incomplete");
  assert.match(result.failure.message, /settled 1 of 2 turns/u);
});

test("runner fails the trial when the session never becomes ready for a follow-up", async () => {
  const lines = [commit({ type: "session.started", data: {} }), ...settledTurn("t0", "First")];
  const { exitCode, result, posted } = await runRunner(lines, {
    wireVersion: 27,
    turns: JSON.stringify(["Never accepted."]),
    notReadyPosts: 1_000_000,
    env: { EVE_AGENT_TIMEOUT_MS: "1500" },
  });
  assert.notEqual(exitCode, 0);
  assert.deepEqual(posted, []);
  assert.ok(result.failure);
  assert.match(result.failure.message, /follow-up message failed: 409/u);
});

test("runner fails the trial as benchmark.runner when turns.json is invalid", async () => {
  for (const turns of ['{"not":"an array"}', '["ok", ""]', "[1]", "not json"]) {
    const { exitCode, result, posted } = await runRunner(
      [commit({ type: "session.started", data: {} })],
      { wireVersion: 27, turns },
    );
    assert.notEqual(exitCode, 0, turns);
    assert.equal(result.failure.type, "benchmark.runner", turns);
    assert.match(result.failure.message, /turns\.json/u);
    assert.deepEqual(posted, []);
  }
});

test("runner records compaction metrics in result.json, also when the run fails", async () => {
  const compactionFacts = [
    commit({ type: "session.started", data: {} }),
    commit({ type: "turn.started", data: { turnId: "t0" } }),
    commit({
      type: "context.started",
      data: { changeId: "c0", kind: "compaction", turnId: "t0", trigger: { inputTokens: 900 } },
    }),
    commit({
      type: "context.settled",
      data: { changeId: "c0", kind: "compaction", outcome: "completed" },
    }),
  ];
  const expected = {
    count: 1,
    failed: 0,
    triggerTokens: [900],
    latencyMs: [0],
    postCompaction: { steps: 0, inputTokens: 0, cachedTokens: 0 },
    overflowErrors: 0,
    malformedEvents: 0,
  };
  const settled = await runRunner([...compactionFacts, ...settledTurn("t0", "Done").slice(1)], {
    wireVersion: 27,
  });
  assert.equal(settled.exitCode, 0);
  assert.deepEqual(settled.result.compaction, expected);
  const timedOut = await runRunner(compactionFacts, {
    wireVersion: 27,
    env: { EVE_AGENT_TIMEOUT_MS: "600" },
  });
  assert.equal(timedOut.result.failure.type, "agent.timeout");
  assert.deepEqual(timedOut.result.compaction, expected);
});
