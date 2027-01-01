import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";

import type { JobResult } from "../core/result.ts";
import type { StartJobRequest } from "./backend.ts";
import {
  DEFAULT_IMAGE,
  harnessPreparationRequest,
  remoteWorkerRequest,
  type SandboxAgentSource,
  templateKey,
  VercelSandboxJobBackend,
  type VercelSandboxBackendOptions,
} from "./vercel-sandbox.ts";

type CreateSandbox = NonNullable<VercelSandboxBackendOptions["createSandbox"]>;
type SandboxInput = Parameters<CreateSandbox>[0];
type CommandInput = Parameters<Awaited<ReturnType<CreateSandbox>>["runCommand"]>[0];

const revision = "0123456789012345678901234567890123456789";
const sourceUrl = "https://github.com/vercel-labs/eve-bench.git";
const tasks = ["fix-git", "fix-shell"];
/** The key the fixture backend computes; the task selection is part of it. */
const keyFor = (parent: StartJobRequest) =>
  templateKey({
    runnerRevision: revision,
    vcpus: 2,
    image: DEFAULT_IMAGE,
    preparation: harnessPreparationRequest(remoteWorkerRequest(parent, sourceUrl)),
  });
const fixtureKey = keyFor(request({ tasks: ["fix-git"] }));

test("provisions one template, snapshots once, and fans trials out through the worker pool", async (t) => {
  const f = fixture(t, { holdTrials: [0, 1, 2, 3] });
  const parent = request();
  await f.backend.start(parent);
  await until(
    () => f.trials.length === 2 && f.trials.every((trial) => trial.workerStarts === 1),
    "two snapshot trials",
  );

  assert.equal(f.templates.length, 1);
  assert.equal(f.templates[0]!.snapshotCalls, 1);
  assert.equal(f.templates[0]!.deleteCalls, 1);
  assert.equal(f.snapshotDeletes(), 0);
  assert.equal(f.peak(), 2);
  // Live status: the template phase clears once trials start, and each active sandbox reports
  // its phase plus the last streamed worker line (ANSI stripped, split chunks reassembled).
  await until(
    async () =>
      ((await f.backend.status(parent.job))?.trials ?? []).every(
        (trial) => trial.line === "partial tail",
      ),
    "streamed worker lines",
  );
  const status = await f.backend.status(parent.job);
  assert.equal(status?.state, "running");
  assert.equal(status?.done, 0);
  assert.equal(status?.total, 4);
  assert.equal(status?.phase, undefined);
  // Attempt-major wave scheduling runs attempt 1 of every task before starting attempt 2.
  assert.deepEqual(status?.running, ["fix-git#1", "fix-shell#1"]);
  assert.deepEqual(
    status?.trials?.map(({ task, attempt, phase, line, lines }) => ({
      task,
      attempt,
      phase,
      line,
      lines,
    })),
    ["fix-git", "fix-shell"].map((task, index) => ({
      task,
      attempt: 1,
      // The worker's marker lines drive the phase and never show up in the output tail.
      phase: "agent running",
      line: "partial tail",
      // The split "ag" + "ent step N" chunk is one line, not two; ANSI codes are gone.
      lines: [`eve-bench: running 0/1 ${index}`, `agent step ${index}`, "partial tail"],
    })),
  );
  assert.ok(status?.trials?.every((trial) => typeof trial.startedAt === "string"));

  f.trials[0]!.worker.resolve(0);
  f.trials[1]!.worker.resolve(0);
  await until(
    () =>
      f.trials.length === 4 && f.trials[2]!.workerStarts === 1 && f.trials[3]!.workerStarts === 1,
    "queued trials",
  );
  f.trials[2]!.worker.resolve(0);
  f.trials[3]!.worker.resolve(0);
  await until(
    async () => (await f.backend.status(parent.job))?.state === "completed",
    "job completion",
  );

  assert.equal(f.snapshotDeletes(), 1);
  assert.equal(f.trials.length, 4);
  assert.ok(
    f.trials.every(
      (trial) =>
        trial.input.source?.type === "snapshot" && trial.input.source.snapshotId === "snap_fixture",
    ),
  );
  assert.ok(
    f.trials.every((trial) =>
      trial.commands.some((command) => command.cmd === "bash" && command.args?.[1] === "boot"),
    ),
  );
  // /vercel/sandbox is created once in the template (install script) and travels with the snapshot;
  // trials only run the per-boot script, dockerd, the readiness probe, and the worker.
  assert.ok(f.trials.every((trial) => !trial.commands.some((command) => command.cmd === "mkdir")));
  assert.ok(
    f.trials.every((trial) =>
      trial.commands.some(
        (command) => command.cmd === "dockerd" && command.cwd === "/vercel/eve-bench",
      ),
    ),
  );
  assert.ok(
    f.trials.every((trial) => trial.commands.every((command) => command.cwd?.startsWith("/"))),
  );
  assert.ok(
    f.trials.every(
      (trial) =>
        !trial.commands.some((command) => command.cmd === "npm" || command.args?.[1] === "install"),
    ),
  );
  assert.ok(f.trials.every((trial) => trial.deleteCalls === 1));
  assert.ok(f.templates[0]!.commands.some((command) => command.args?.[1] === "install"));
  assert.ok(f.templates[0]!.commands.some((command) => command.args?.[1] === "boot"));
  assert.ok(f.templates[0]!.commands.some((command) => command.cmd === "npm"));

  const result = await f.backend.result(parent.job);
  assert.ok(result);
  assert.equal(result.trials.length, 4);
  assert.deepEqual(result.provenance?.execution, {
    attempts: 2,
    concurrency: 2,
    nativeBuild: false,
    topology: "sandbox-per-trial",
    snapshot: true,
    vcpus: 2,
    template: { snapshotId: "snap_fixture", key: keyFor(parent), reused: false, kept: false },
  });
});

const keptTemplate =
  (key: string | undefined, sandbox = "eve-bench-kept-template") =>
  async (snapshotId: string) =>
    snapshotId === "snap_kept" ? { sandbox, key } : undefined;

test("a reused template validates the key recorded on its kept sandbox, skips provisioning, and never deletes it", async (t) => {
  const f = fixture(t, {
    backend: { template: { snapshotId: "snap_kept" }, lookupTemplate: keptTemplate(fixtureKey) },
    holdTrials: [0],
  });
  const parent = request({ tasks: ["fix-git"], attempts: 1, concurrency: 1 });
  await f.backend.start(parent);
  await until(
    () => f.trials.length === 1 && f.trials[0]!.workerStarts === 1,
    "trial from reused snapshot",
  );
  const running = await f.backend.status(parent.job);
  assert.equal(running?.state, "running");
  assert.equal(running?.phase, undefined);
  assert.equal(f.templates.length, 0, "no template sandbox is created");
  assert.equal(
    f.trials[0]!.input.source?.type === "snapshot" && f.trials[0]!.input.source.snapshotId,
    "snap_kept",
  );
  f.trials[0]!.worker.resolve(0);
  await until(
    async () => (await f.backend.status(parent.job))?.state === "completed",
    "job completion",
  );
  assert.equal(f.snapshotDeletes(), 0);
  assert.equal(f.all.length, 1);
  assert.deepEqual((await f.backend.result(parent.job))?.provenance?.execution?.template, {
    snapshotId: "snap_kept",
    key: fixtureKey,
    reused: true,
    kept: true,
    sandbox: "eve-bench-kept-template",
  });
});

test("a template recorded for another configuration fails before any sandbox is created", async (t) => {
  const f = fixture(t, {
    backend: {
      template: { snapshotId: "snap_kept" },
      lookupTemplate: keptTemplate("f".repeat(64)),
    },
  });
  const parent = request({ tasks: ["fix-git"], attempts: 1, concurrency: 1 });
  await f.backend.start(parent);
  await until(async () => (await f.backend.status(parent.job))?.state === "failed", "rejection");
  const status = await f.backend.status(parent.job);
  assert.equal(
    status?.error,
    `Template snap_kept was built for a different configuration (recorded key ${"f".repeat(64)}, this run needs ${fixtureKey}). The key covers the runner revision, agent source, harness, eve, model, reasoning, compaction, task selection, vCPUs, and image; one of them differs. Drop --template, or pass a template kept for this configuration.`,
  );
  assert.equal(f.all.length, 0);
  assert.equal(f.snapshotDeletes(), 0);
});

test("a template whose sandbox is gone or untagged cannot be validated", async (t) => {
  for (const [lookup, sandbox] of [
    [keptTemplate(undefined), "eve-bench-kept-template"],
    [keptTemplate(fixtureKey), "(unknown)"],
  ] as const) {
    const snapshotId = sandbox === "(unknown)" ? "snap_missing" : "snap_kept";
    const f = fixture(t, { backend: { template: { snapshotId }, lookupTemplate: lookup } });
    const parent = request({ tasks: ["fix-git"], attempts: 1, concurrency: 1 });
    await f.backend.start(parent);
    await until(async () => (await f.backend.status(parent.job))?.state === "failed", "rejection");
    assert.equal(
      (await f.backend.status(parent.job))?.error,
      `Template ${snapshotId} cannot be validated: its template sandbox ${sandbox} is gone or untagged. Re-create it with --keep-template.`,
    );
    assert.equal(f.all.length, 0);
  }
});

test("keep-template leaves the snapshot and its stopped, tagged sandbox in place and reports both", async (t) => {
  const f = fixture(t, { backend: { keepTemplate: true } });
  const parent = request({ tasks: ["fix-git"], attempts: 1, concurrency: 1 });
  await f.backend.start(parent);
  await until(
    async () => (await f.backend.status(parent.job))?.state === "completed",
    "job completion",
  );
  assert.equal(f.templates.length, 1);
  const template = f.templates[0]!;
  assert.equal(template.snapshotCalls, 1);
  assert.equal(template.deleteCalls, 0, "the kept template sandbox is not deleted");
  assert.equal(
    template.input.tags["eve-bench-template-key"],
    fixtureKey,
    "the key is tagged at creation",
  );
  assert.deepEqual(template.tags, {
    ...template.input.tags,
    "eve-bench-template-snapshot": "snap_fixture",
  });
  assert.equal(f.snapshotDeletes(), 0);
  assert.ok(f.trials.every((trial) => trial.deleteCalls === 1));
  assert.deepEqual((await f.backend.result(parent.job))?.provenance?.execution?.template, {
    snapshotId: "snap_fixture",
    key: fixtureKey,
    reused: false,
    kept: true,
    sandbox: template.input.name,
  });
});

test("templates that are not kept carry no key tag and are deleted with their snapshot", async (t) => {
  const f = fixture(t, {});
  const parent = request({ tasks: ["fix-git"], attempts: 1, concurrency: 1 });
  await f.backend.start(parent);
  await until(
    async () => (await f.backend.status(parent.job))?.state === "completed",
    "job completion",
  );
  assert.equal(f.templates[0]!.input.tags["eve-bench-template-key"], undefined);
  assert.equal(f.templates[0]!.deleteCalls, 1);
  assert.equal(f.snapshotDeletes(), 1);
});

test("template keys change with every input that shapes the prepared bundle and ignore trial-only ones", () => {
  const agentSource = {
    repository: "o/r",
    url: "https://github.com/o/r.git",
    revision: "a".repeat(40),
    path: "agent",
  } satisfies SandboxAgentSource;
  const base = {
    ...request(),
    harness: "eve",
    model: "anthropic/claude-sonnet-4.5",
    reasoning: "high" as const,
  };
  const key = (
    overrides: Partial<StartJobRequest> = {},
    source: SandboxAgentSource | null = agentSource,
    backend: { runnerRevision?: string; vcpus?: number; image?: string } = {},
  ) =>
    templateKey({
      runnerRevision: backend.runnerRevision ?? revision,
      agentSource: source ?? undefined,
      vcpus: backend.vcpus ?? 4,
      image: backend.image ?? DEFAULT_IMAGE,
      preparation: harnessPreparationRequest(
        remoteWorkerRequest({ ...base, ...overrides }, sourceUrl, source ?? undefined),
      ),
    });
  assert.equal(key(), key());
  assert.match(key(), /^[0-9a-f]{64}$/u);
  const variants = {
    model: key({ model: "openai/gpt-5" }),
    reasoning: key({ reasoning: "low" }),
    compaction: key({ compaction: { strategy: "text" } }),
    compactionStrategy: key({ compaction: { strategy: "reference" } }),
    compactionWindow: key({ compaction: { strategy: "text", contextWindowTokens: 64_000 } }),
    compactionThreshold: key({ compaction: { strategy: "text", threshold: 0.5 } }),
    harness: key({ harness: "pi" }),
    eve: key({ eve: "1.5.0" }),
    tasks: key({ selection: { ...base.selection, tasks: ["fix-git"] } }),
    dataset: key({ dataset: "other-dataset" }),
    repository: key({}, { ...agentSource, repository: "o/other" }),
    revision: key({}, { ...agentSource, revision: "c".repeat(40) }),
    path: key({}, { ...agentSource, path: "other" }),
    noAgentSource: key({ harness: "opencode" }, null),
    runnerRevision: key({}, agentSource, { runnerRevision: "b".repeat(40) }),
    vcpus: key({}, agentSource, { vcpus: 8 }),
    image: key({}, agentSource, { image: "custom:image" }),
  };
  const seen = new Map<string, string>([[key(), "base"]]);
  for (const [name, value] of Object.entries(variants)) {
    assert.equal(seen.get(value), undefined, `${name} keys like ${seen.get(value)}`);
    seen.set(value, name);
  }
  // Trials receive these in their own worker request, so one template serves any of them.
  assert.equal(key({ job: "other-job", attempts: 5, concurrency: 8, nativeBuild: true }), key());
});

test("the template hands prepare-harness exactly the keyed request, and rejects a template kept for other inputs", async (t) => {
  const built = fixture(t, { backend: { keepTemplate: true } });
  const parent = request({ tasks: ["fix-git"], attempts: 1, concurrency: 1 });
  await built.backend.start(parent);
  await until(
    async () => (await built.backend.status(parent.job))?.state === "completed",
    "job completion",
  );
  const written = JSON.parse(
    String(built.templates[0]!.writes.get("/tmp/eve-bench-harness-request.json")),
  );
  assert.deepEqual(
    written,
    JSON.parse(JSON.stringify(harnessPreparationRequest(remoteWorkerRequest(parent, sourceUrl)))),
  );
  const keptKey = built.templates[0]!.input.tags["eve-bench-template-key"];
  assert.equal(keptKey, built.backend.templateKeyFor(parent));

  const reused = fixture(t, {
    backend: { template: { snapshotId: "snap_kept" }, lookupTemplate: keptTemplate(keptKey) },
  });
  const lower = { ...parent, job: "trial-sandboxes-low", reasoning: "low" as const };
  await reused.backend.start(lower);
  await until(
    async () => (await reused.backend.status(lower.job))?.state === "failed",
    "rejection",
  );
  assert.match(
    (await reused.backend.status(lower.job))?.error ?? "",
    new RegExp(
      `^Template snap_kept was built for a different configuration \\(recorded key ${keptKey}, this run needs ${reused.backend.templateKeyFor(lower)}\\)\\. The key covers .*reasoning`,
      "u",
    ),
  );
  assert.equal(reused.all.length, 0);
});

test("worker failure becomes an incomplete measurement and the pool continues", async (t) => {
  const f = fixture(t, { workerFailures: [0], holdTrials: [1] });
  const parent = request({ attempts: 1, concurrency: 1 });
  await f.backend.start(parent);
  await until(() => f.trials[1]?.workerStarts === 1, "second trial after incomplete first");
  const {
    trials: active,
    finished,
    template: _template,
    ...status
  } = (await f.backend.status(parent.job))!;
  assert.deepEqual(status, {
    job: parent.job,
    harness: "oracle",
    state: "running",
    done: 1,
    failed: 1,
    total: 2,
    running: ["fix-shell#1"],
  });
  // The failed trial stays visible as a finished row with its reason.
  assert.deepEqual(
    finished?.map(({ task, reward, agentStatus, error }) => ({ task, reward, agentStatus, error })),
    [
      {
        task: "fix-git",
        reward: null,
        agentStatus: "failed",
        error: "agent running: Sandbox benchmark worker exited 23: fake worker failure",
      },
    ],
  );
  assert.deepEqual(
    active?.map((trial) => `${trial.task}#${trial.attempt}`),
    ["fix-shell#1"],
  );
  f.trials[1]!.worker.resolve(0);
  await until(
    async () => (await f.backend.status(parent.job))?.state === "completed",
    "aggregate completion",
  );

  const result = await f.backend.result(parent.job);
  assert.ok(result);
  assert.equal(result.trials.length, 2);
  const incomplete = result.trials.find((trial) => trial.task === "fix-git");
  assert.equal(incomplete?.reward, null);
  assert.equal(incomplete?.agent.status, "failed");
  assert.equal(incomplete?.verifier.status, "skipped");
  assert.match(
    incomplete?.error ?? "",
    /agent running: Sandbox benchmark worker exited 23: fake worker failure/u,
  );
  // The worker failure is a gap, counted apart from the mean rather than as a zero.
  assert.deepEqual(result.summary, { tasks: 2, attempts: 2, resolved: 1, gaps: 1, meanReward: 1 });
  assert.equal((await f.backend.status(parent.job))?.done, 2);
});

test("a dropped long-poll re-attaches to the running worker instead of losing the trial", async (t) => {
  const f = fixture(t, { dropWait: [0], holdTrials: [0] });
  const parent = request({ attempts: 1, concurrency: 1 });
  await f.backend.start(parent);
  await until(() => f.trials[0]?.reattaches === 1, "re-attach after transport failure");
  assert.equal((await f.backend.status(parent.job))?.state, "running");
  f.trials[0]!.worker.resolve(0);
  await until(
    async () => (await f.backend.status(parent.job))?.state === "completed",
    "completion after re-attach",
  );
  const result = await f.backend.result(parent.job);
  assert.ok(result);
  assert.ok(
    result.trials.every((trial) => trial.agent.status === "completed" && trial.reward !== null),
  );
  assert.equal(f.trials[0]!.kills, 0);
});

test("a non-transport wait() failure still fails the trial immediately", async (t) => {
  const f = fixture(t, {
    dropWait: [0],
    dropWaitError: "Status code 403 is not ok: forbidden",
    holdTrials: [1],
  });
  const parent = request({ attempts: 1, concurrency: 1 });
  await f.backend.start(parent);
  await until(() => f.trials[1]?.workerStarts === 1, "second trial after the failed first");
  assert.equal(f.trials[0]!.reattaches, 0);
  f.trials[1]!.worker.resolve(0);
  await until(
    async () => (await f.backend.status(parent.job))?.state === "completed",
    "completion",
  );
  const result = await f.backend.result(parent.job);
  assert.match(result!.trials.find((trial) => trial.task === "fix-git")!.error ?? "", /403/u);
});

test("pre-worker trial failure with no completed measurement fails the job", async (t) => {
  const f = fixture(t, { bootFailures: [0] });
  const parent = request({ attempts: 1, concurrency: 1 });
  await f.backend.start(parent);
  await until(
    async () => (await f.backend.status(parent.job))?.state === "failed",
    "deterministic failure",
  );
  const status = await f.backend.status(parent.job);
  assert.equal(status?.done, 0);
  assert.match(
    status?.error ?? "",
    /fix-git#1: configure trial boot: bash exited 23: fake boot failure/u,
  );
  assert.equal(await f.backend.result(parent.job), undefined);
  assert.equal(f.trials.length, 1);
  assert.equal(f.snapshotDeletes(), 1);
});

test("pre-worker failure after a completed measurement is incomplete and does not abort", async (t) => {
  const f = fixture(t, { bootFailures: [1] });
  const parent = request({ attempts: 1, concurrency: 1 });
  await f.backend.start(parent);
  await until(
    async () => (await f.backend.status(parent.job))?.state === "completed",
    "continued aggregate",
  );
  const result = await f.backend.result(parent.job);
  assert.ok(result);
  assert.equal(result.trials[0]?.reward, 1);
  assert.equal(result.trials[1]?.reward, null);
  assert.equal(result.trials[1]?.agent.status, "skipped");
  assert.match(result.trials[1]?.error ?? "", /configure trial boot/u);
});

test("rate-limited trial sandbox creation backs off and retries instead of failing the job", async (t) => {
  const f = fixture(t, { rateLimitedCreates: 3 });
  const parent = request({ attempts: 2, concurrency: 2 });
  await f.backend.start(parent);
  await until(
    async () => (await f.backend.status(parent.job))?.state === "completed",
    "job completion after 429s",
  );
  const result = await f.backend.result(parent.job);
  assert.ok(result);
  assert.equal(result.trials.length, 4);
  assert.ok(result.trials.every((trial) => trial.reward === 1 && !trial.error));
  assert.equal(f.trials.length, 4);
});

test("rate limiting that outlasts the retry budget still fails the trial with the API error", async (t) => {
  const f = fixture(t, { rateLimitedCreates: Number.POSITIVE_INFINITY });
  const parent = request({ attempts: 1, concurrency: 1 });
  await f.backend.start(parent);
  await until(
    async () => (await f.backend.status(parent.job))?.state === "failed",
    "rate-limit failure",
  );
  assert.match(
    (await f.backend.status(parent.job))?.error ?? "",
    /create trial sandbox from snapshot: Status code 429/u,
  );
  assert.equal(f.trials.length, 0);
});

test("template preparation failure is fail-fast before trial allocation", async (t) => {
  const f = fixture(t, { templateInstallFailure: true });
  await f.backend.start(request());
  await until(
    async () => (await f.backend.status(request().job))?.state === "failed",
    "template failure",
  );
  assert.equal(f.trials.length, 0);
  assert.match(
    (await f.backend.status(request().job))?.error ?? "",
    /install docker: bash exited 23: fake install failure/u,
  );
  assert.equal(f.templates[0]?.deleteCalls, 1);
});

test("cancellation while snapshot creation is pending deletes the late snapshot", async (t) => {
  const f = fixture(t, { blockSnapshot: true });
  await f.backend.start(request());
  await until(() => f.templates[0]?.snapshotCalls === 1, "pending snapshot");
  assert.equal(await f.backend.cancel(request().job), true);
  f.snapshotGate.resolve();
  await until(() => f.snapshotDeletes() === 1, "late snapshot cleanup");
  assert.equal((await f.backend.status(request().job))?.state, "cancelled");
  assert.equal(f.trials.length, 0);
});

test("cancellation deletes the active trial and prepared snapshot", async (t) => {
  const f = fixture(t, { holdTrials: [0] });
  const parent = request({ concurrency: 1 });
  await f.backend.start(parent);
  await until(() => f.trials[0]?.workerStarts === 1, "active worker");
  assert.equal(await f.backend.cancel(parent.job), true);
  await until(() => f.trials[0]?.deleteCalls === 1 && f.snapshotDeletes() === 1, "cancel cleanup");
  assert.equal(f.trials[0]?.kills, 1);
  const { template: _template, ...cancelled } = (await f.backend.status(parent.job))!;
  assert.deepEqual(cancelled, {
    job: parent.job,
    harness: "oracle",
    state: "cancelled",
    done: 0,
    failed: 0,
    finished: [],
    total: 4,
    running: [],
    trials: [],
  });
  assert.equal(await f.backend.result(parent.job), undefined);
});

test("dedicated concurrency cap defaults to 16 and is configurable", async (t) => {
  const defaults = fixture(t);
  await assert.rejects(
    defaults.backend.start(request({ concurrency: 17 })),
    /1 to 16 active Sandboxes/u,
  );
  assert.equal(defaults.all.length, 0);

  const custom = fixture(t, { backend: { maxConcurrency: 2 } });
  await assert.rejects(
    custom.backend.start(request({ concurrency: 3 })),
    /1 to 2 active Sandboxes/u,
  );
  assert.equal(custom.all.length, 0);
});

interface FakeSandbox {
  readonly kind: "template" | "trial";
  readonly trialIndex?: number;
  readonly input: SandboxInput;
  readonly commands: CommandInput[];
  readonly writes: Map<string, string | Buffer | Uint8Array>;
  readonly worker: ReturnType<typeof deferred<number>>;
  workerStarts: number;
  kills: number;
  reattaches: number;
  waitDrops: number;
  deleteCalls: number;
  snapshotCalls: number;
  deleted: boolean;
  /** Tags as the fake SDK would hold them after create/update. */
  tags: Record<string, string>;
}

test("a 104-trial job at concurrency 16 completes every trial from one shared snapshot", async (t) => {
  const tasks = Array.from({ length: 8 }, (_, index) => `task-${index}`);
  const f = fixture(t, { backend: { maxTrials: 110, maxConcurrency: 16 } });
  const parent = {
    ...request(),
    tasks,
    selection: { ...request().selection, tasks },
    attempts: 13,
    concurrency: 16,
  };
  await f.backend.start(parent);
  await until(
    async () => ["completed", "failed"].includes((await f.backend.status(parent.job))?.state ?? ""),
    "stress completion",
    30_000,
  );
  const result = await f.backend.result(parent.job);
  assert.equal((await f.backend.status(parent.job))?.state, "completed");
  assert.equal(f.templates.length, 1);
  assert.equal(f.trials.length, 104);
  assert.ok(f.peak() <= 16, `peak active trial Sandboxes ${f.peak()} exceeded 16`);
  assert.equal(result?.trials.length, 104);
  const incomplete =
    result?.trials.filter((trial) => trial.reward === null || trial.reward === undefined) ?? [];
  assert.deepEqual(
    incomplete.map((trial) => trial.error),
    [],
    "every trial must be restored from the shared snapshot",
  );
  assert.ok(f.trials.every((trial) => trial.deleteCalls >= 1 && trial.deleted));
  assert.equal(f.snapshotDeletes(), 1);
});

function fixture(
  t: TestContext,
  options: {
    readonly backend?: Omit<VercelSandboxBackendOptions, "createSandbox">;
    readonly workerFailures?: readonly number[];
    /** Verbatim stderr the fake worker reports on failure. */
    readonly workerStderr?: string;
    readonly bootFailures?: readonly number[];
    readonly holdTrials?: readonly number[];
    readonly templateInstallFailure?: boolean;
    readonly blockSnapshot?: boolean;
    /** Trials whose first wait() dies with a transport error (the ~15 minute long-poll drop). */
    readonly dropWait?: readonly number[];
    readonly dropWaitError?: string;
    /** Bytes returned for the trial archive read; the fake also records the tar command that produced it. */
    readonly archive?: Uint8Array;
    /** The first N trial sandbox creations fail the way the Sandbox API rejects a vCPU allocation burst. */
    readonly rateLimitedCreates?: number;
    /** Optional per-trial-index overrides for the worker's recorded trial outcome. */
    readonly trialOutcomes?: Readonly<Record<number, Partial<JobResult["trials"][number]>>>;
  } = {},
) {
  const all: FakeSandbox[] = [];
  const templates: FakeSandbox[] = [];
  const trials: FakeSandbox[] = [];
  let rateLimited = 0;
  let active = 0;
  let peak = 0;
  let snapshotDeletes = 0;
  // Models the Sandbox API: a snapshot is shared by every Sandbox restored from it, and
  // deleting a Sandbox with `deleteOrphanSnapshots: true` reaps that snapshot for everyone.
  const reapedSnapshots = new Set<string>();
  const snapshotGate = deferred<void>();
  if (!options.blockSnapshot) snapshotGate.resolve();
  const backend = new VercelSandboxJobBackend({
    sourceUrl,
    sourceRevision: revision,
    installCommand: "install",
    bootCommand: "boot",
    vcpus: 2,
    env: {},
    reattachDelayMs: 0,
    rateLimitRetryDelayMs: 0,
    incompleteTrialRetries: 0,
    ...options.backend,
    createSandbox: async (input) => {
      const kind = input.source?.type === "snapshot" ? "trial" : "template";
      if (kind === "trial" && rateLimited < (options.rateLimitedCreates ?? 0)) {
        rateLimited++;
        throw Object.assign(
          new Error(
            "Status code 429 is not ok: vCPUs allocation rate limit exceeded (275 vCPUs/min). Allocation rate is ramping up to 775 vCPUs/min, retry shortly.",
          ),
          { response: { status: 429 } },
        );
      }
      const emptyFilesystem =
        input.source?.type === "snapshot" && reapedSnapshots.has(input.source.snapshotId);
      const trialIndex = kind === "trial" ? trials.length : undefined;
      const sandbox: FakeSandbox = {
        kind,
        trialIndex,
        input,
        commands: [],
        writes: new Map(),
        worker: deferred<number>(),
        workerStarts: 0,
        kills: 0,
        reattaches: 0,
        waitDrops: 0,
        deleteCalls: 0,
        snapshotCalls: 0,
        deleted: false,
        tags: { ...input.tags },
      };
      all.push(sandbox);
      if (kind === "template") templates.push(sandbox);
      else {
        trials.push(sandbox);
        active++;
        peak = Math.max(peak, active);
        if (!options.holdTrials?.includes(trialIndex!)) {
          sandbox.worker.resolve(options.workerFailures?.includes(trialIndex!) ? 23 : 0);
        }
      }
      return {
        fs: {
          async writeFile(path, content) {
            sandbox.writes.set(path, content);
            if (kind === "template" && path === "/tmp/eve-bench-harness-request.json") {
              sandbox.writes.set(
                "/vercel/eve-bench/.generated/prepared-harness-bundle.json",
                JSON.stringify({ dir: "/prepared/harness" }),
              );
            }
          },
          async readFile(path) {
            if (path === "/vercel/eve-bench/.generated/prepared-harness-bundle.json") {
              return JSON.stringify({ dir: "/prepared/harness" });
            }
            assert.equal(kind, "trial");
            if (path === "/tmp/eve-bench-trial.tgz") return options.archive ?? Buffer.alloc(0);
            // The agent's session cwd differs between fresh and restored Sandboxes; only absolute paths are safe.
            assert.equal(path, `/vercel/eve-bench/.generated/jobs/${request().job}/result.json`);
            return JSON.stringify(workerResult(sandbox, options.trialOutcomes?.[trialIndex!]));
          },
        },
        async snapshot(options?: { readonly expiration?: number }) {
          assert.equal(kind, "template");
          // The Sandbox API rejects expirations between 1 ms and one day.
          assert.ok(
            options?.expiration === 0 || (options?.expiration ?? 0) >= 24 * 60 * 60 * 1000,
            "snapshot expiration must be 0 or >= 1 day",
          );
          sandbox.snapshotCalls++;
          await snapshotGate.promise;
          return {
            snapshotId: "snap_fixture",
            async delete() {
              snapshotDeletes++;
            },
          };
        },
        async update(params: { readonly tags: Record<string, string> }) {
          assert.equal(kind, "template");
          assert.ok(Object.keys(params.tags).length <= 5, "the Sandbox API allows at most 5 tags");
          sandbox.tags = { ...params.tags };
        },
        async runCommand(input) {
          sandbox.commands.push(input);
          assert.ok(
            input.cwd === undefined || input.cwd.startsWith("/"),
            `Sandbox command cwd must be absolute: ${input.cwd}`,
          );
          if (emptyFilesystem) {
            throw new Error(
              "Status code 400 is not ok: [internal] failed to start command: failed to receive started event: invalid_argument: failed to start process: chdir /vercel/sandbox: no such file or directory",
            );
          }
          if (kind === "template" && input.cmd === "bash" && input.args?.[1] === "install") {
            return finished(options.templateInstallFailure ? 23 : 0, "fake install failure");
          }
          if (kind === "trial" && input.cmd === "bash" && input.args?.[1] === "boot") {
            return finished(
              options.bootFailures?.includes(trialIndex!) ? 23 : 0,
              "fake boot failure",
            );
          }
          if (kind === "trial" && input.cmd === "node" && input.detached) {
            sandbox.workerStarts++;
            return {
              cmdId: `worker-${trialIndex}`,
              exitCode: null,
              async wait() {
                if (options.dropWait?.includes(trialIndex!) && sandbox.waitDrops++ === 0) {
                  throw options.dropWaitError
                    ? new Error(options.dropWaitError)
                    : new TypeError("fetch failed", {
                        cause: new Error("UND_ERR_SOCKET: other side closed"),
                      });
                }
                return finished(
                  await sandbox.worker.promise,
                  options.workerStderr ?? "fake worker failure",
                );
              },
              async stderr() {
                return options.workerStderr ?? "fake worker failure";
              },
              async kill() {
                sandbox.kills++;
                sandbox.worker.resolve(137);
              },
              async *logs() {
                // Chunks split mid-line, carry ANSI noise, and end without a newline, like real SDK output.
                yield {
                  stream: "stdout" as const,
                  data: `eve-bench-phase: pulling task image\neve-bench-phase: agent running\neve-bench: running 0/1 ${sandbox.trialIndex}\n\u001b[32mag`,
                };
                yield {
                  stream: "stderr" as const,
                  data: `ent step ${sandbox.trialIndex}\u001b[0m\n`,
                };
                yield { stream: "stdout" as const, data: "partial tail" };
                await sandbox.worker.promise;
              },
            };
          }
          if (input.detached) {
            return {
              cmdId: `daemon-${trialIndex}`,
              exitCode: null,
              async wait() {
                return finished(0);
              },
              async stderr() {
                return "";
              },
              async kill() {},
            };
          }
          return finished(0);
        },
        async getCommand(cmdId: string) {
          sandbox.reattaches++;
          assert.equal(cmdId, `worker-${trialIndex}`);
          return {
            cmdId,
            exitCode: null,
            async wait() {
              return finished(
                await sandbox.worker.promise,
                options.workerStderr ?? "fake worker failure",
              );
            },
            async stderr() {
              return options.workerStderr ?? "fake worker failure";
            },
            async kill() {
              sandbox.kills++;
              sandbox.worker.resolve(137);
            },
          };
        },
        async delete(deleteOptions?: { readonly deleteOrphanSnapshots?: boolean }) {
          sandbox.deleteCalls++;
          if (deleteOptions?.deleteOrphanSnapshots && input.source?.type === "snapshot") {
            reapedSnapshots.add(input.source.snapshotId);
          }
          if (!sandbox.deleted) {
            sandbox.deleted = true;
            if (kind === "trial") active--;
          }
        },
      };
    },
  });
  t.after(async () => {
    await backend.cancel(request().job);
    for (const sandbox of trials) sandbox.worker.resolve(137);
    await settle();
  });
  return {
    backend,
    all,
    templates,
    trials,
    snapshotGate,
    peak: () => peak,
    snapshotDeletes: () => snapshotDeletes,
  };
}

function stagedRequest(sandbox: FakeSandbox): { job: string; tasks: string[] } {
  const content = sandbox.writes.get("/tmp/eve-bench-request.json");
  assert.ok(content);
  return JSON.parse(String(content)).request;
}

function workerResult(
  sandbox: FakeSandbox,
  trialOverride?: Partial<JobResult["trials"][number]>,
): JobResult {
  const staged = stagedRequest(sandbox);
  const task = staged.tasks[0]!;
  const trial: JobResult["trials"][number] = {
    task,
    attempt: 1,
    harness: "oracle",
    model: "none",
    reward: 1,
    agent: { status: "completed", exitCode: 0, durationMs: 1 },
    verifier: { status: "completed", exitCode: 0, durationMs: 1 },
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
    ...trialOverride,
  };
  return {
    job: staged.job,
    dataset: { name: "terminal-bench", version: "2.0", commit: "abc" },
    harness: "oracle",
    model: "none",
    trials: [trial],
    summary: {
      tasks: 1,
      attempts: 1,
      resolved: trial.reward === 1 ? 1 : 0,
      meanReward: trial.reward,
    },
    provenance: {
      execution: { attempts: 1, concurrency: 1, nativeBuild: false },
      harness: { version: "fake-harness-1" },
      verifiers: { [task]: `hash-${task}` },
    },
  };
}

function request(
  overrides: { tasks?: string[]; attempts?: number; concurrency?: number } = {},
): StartJobRequest {
  const selected = overrides.tasks ?? tasks;
  return {
    job: "trial-sandboxes-job",
    harness: "oracle",
    model: "none",
    eve: "latest",
    dataset: "terminal-bench-2.0",
    tasks: selected,
    attempts: overrides.attempts ?? 2,
    concurrency: overrides.concurrency ?? 2,
    nativeBuild: false,
    reasoning: "high",
    selection: {
      lock: {
        name: "terminal-bench",
        version: "2.0",
        sources: [
          {
            kind: "git",
            url: "https://example.com/tasks.git",
            commit: "abc",
            category: "terminal",
            tasks: selected,
          },
        ],
      },
      tasks: selected,
      taskDirs: [],
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function finished(exitCode: number, error = "") {
  return {
    exitCode,
    async stderr() {
      return error;
    },
  };
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await setImmediate();
}

async function until(
  predicate: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await setImmediate();
  }
  assert.fail(`condition was not reached: ${description}`);
}

async function trialArchive(t: TestContext, task = "fix-git"): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), "eve-trial-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, task, "1", "agent"), { recursive: true });
  await writeFile(join(dir, task, "1", "agent.log"), "agent line 1\nagent line 2\n");
  await writeFile(
    join(dir, task, "1", "agent", "events.ndjson"),
    `${JSON.stringify({ type: "turn.failed", error: { message: "model refused" } })}\n`,
  );
  await promisify(execFile)("tar", ["-czf", join(dir, "trial.tgz"), "-C", dir, task]);
  return readFile(join(dir, "trial.tgz"));
}

test("trial archives are handed to the sink after success and after worker failure, without changing the measurement", async (t) => {
  const archive = await trialArchive(t);
  const received: Array<{ task: string; attempt: number; bytes: number }> = [];
  const f = fixture(t, {
    archive,
    workerFailures: [1],
    backend: {
      trialArchiveSink: async (trial, bytes) => {
        received.push({ ...trial, bytes: bytes.byteLength });
      },
    },
  });
  const parent = request({ tasks: ["fix-git"], attempts: 2, concurrency: 1 });
  await f.backend.start(parent);
  await until(
    async () => (await f.backend.status(parent.job))?.state === "completed",
    "job completion",
  );
  assert.deepEqual(received, [
    { harness: "oracle", task: "fix-git", attempt: 1, bytes: archive.byteLength },
    { harness: "oracle", task: "fix-git", attempt: 2, bytes: archive.byteLength },
  ]);
  for (const trial of f.trials) {
    const tar = trial.commands.find((command) => command.cmd === "tar");
    assert.deepEqual(tar?.args, [
      "-czf",
      "/tmp/eve-bench-trial.tgz",
      "-C",
      `/vercel/eve-bench/.generated/jobs/${parent.job}`,
      "fix-git",
    ]);
    assert.ok(
      trial.commands.indexOf(tar!) > trial.commands.findIndex((command) => command.cmd === "node"),
      "archived after the worker ran",
    );
    assert.equal(trial.deleteCalls, 1);
  }
  const result = await f.backend.result(parent.job);
  assert.equal(result?.trials.length, 2);
  assert.deepEqual(result?.trials[0]?.diagnostics, { archived: true });
  assert.equal(result?.trials[0]?.reward, 1);
  assert.deepEqual(result?.trials[1]?.diagnostics, { archived: true });
  assert.equal(result?.trials[1]?.reward, null);
  assert.equal(result?.trials[1]?.agent.status, "failed");
  assert.match(result?.trials[1]?.error ?? "", /worker exited 23/u);
});

test("oversized or failing trial archives are skipped with a diagnostics note and never fail the trial", async (t) => {
  const received: unknown[] = [];
  const huge = fixture(t, {
    archive: Buffer.alloc(64 * 1024 * 1024 + 1),
    backend: {
      trialArchiveSink: async (trial) => {
        received.push(trial);
      },
    },
  });
  const parent = request({ tasks: ["fix-git"], attempts: 1, concurrency: 1 });
  await huge.backend.start(parent);
  await until(
    async () => (await huge.backend.status(parent.job))?.state === "completed",
    "job completion",
  );
  const oversized = (await huge.backend.result(parent.job))?.trials[0];
  assert.equal(oversized?.reward, 1);
  assert.equal(received.length, 0);
  assert.equal(oversized?.diagnostics?.archived, false);
  assert.match(
    oversized?.diagnostics?.note ?? "",
    /trial archive skipped: 67108865 bytes exceeds the 67108864-byte limit/u,
  );

  const failing = fixture(t, {
    archive: Buffer.alloc(0),
    backend: {
      trialArchiveSink: async () => {
        throw new Error("disk full");
      },
    },
  });
  await failing.backend.start(parent);
  await until(
    async () => (await failing.backend.status(parent.job))?.state === "completed",
    "job completion",
  );
  const trial = (await failing.backend.result(parent.job))?.trials[0];
  assert.equal(trial?.reward, 1);
  assert.deepEqual(trial?.diagnostics, {
    archived: false,
    note: "trial archive failed: disk full",
  });

  const silent = fixture(t, {});
  await silent.backend.start(parent);
  await until(
    async () => (await silent.backend.status(parent.job))?.state === "completed",
    "job completion",
  );
  assert.equal((await silent.backend.result(parent.job))?.trials[0]?.diagnostics, undefined);
  assert.ok(
    !silent.trials[0]!.commands.some((command) => command.cmd === "tar"),
    "no archive work without a sink",
  );
});

const EVE_BUILD_CRASH = [
  "file:///vercel/eve-bench/src/sandbox-worker.ts:56",
  '  if (status.state === "failed") throw new Error(status.error ?? `Job ${job} failed`);',
  "                                  ^",
  "",
  "Error: Command failed: /vercel/eve-bench/.generated/agent/node_modules/.bin/eve build",
  'Expected sandbox "sandbox.ts" to default-export defineSandbox().',
  "    at genericNodeError (node:internal/errors:983:15)",
  "    at ChildProcess.exithandler (node:child_process:414:12)",
  "",
  "Node.js v24.19.0",
].join("\n");

test("a crashed worker reports the thrown cause, not Node's source excerpt, and keeps the full stderr in the trial directory", async (t) => {
  const f = fixture(t, {
    workerFailures: [0],
    workerStderr: EVE_BUILD_CRASH,
    backend: { trialArchiveSink: async () => {} },
  });
  const parent = request({ tasks: ["fix-git"], attempts: 1, concurrency: 1 });
  await f.backend.start(parent);
  await until(
    async () => (await f.backend.status(parent.job))?.state === "completed",
    "job completion",
  );
  const trial = (await f.backend.result(parent.job))?.trials[0];
  assert.equal(
    trial?.error,
    'agent running: Sandbox benchmark worker exited 23: eve build failed: Expected sandbox "sandbox.ts" to default-export defineSandbox().',
  );
  const stderrPath = `/vercel/eve-bench/.generated/jobs/${parent.job}/fix-git/1/worker-stderr.log`;
  assert.equal(f.trials[0]?.writes.get(stderrPath), EVE_BUILD_CRASH);
  const mkdir = f.trials[0]?.commands.find((command) => command.cmd === "mkdir");
  assert.deepEqual(mkdir?.args, [
    "-p",
    `/vercel/eve-bench/.generated/jobs/${parent.job}/fix-git/1`,
  ]);
});

test("maxActiveSandboxes caps active trial sandboxes across concurrent harness jobs", async (t) => {
  const f = fixture(t, { holdTrials: [0, 1, 2, 3], backend: { maxActiveSandboxes: 2 } });
  const jobA = {
    ...request({ tasks: ["fix-git"], attempts: 2, concurrency: 2 }),
    job: "job-a",
    harness: "opencode",
  };
  const jobB = {
    ...request({ tasks: ["fix-git"], attempts: 2, concurrency: 2 }),
    job: "job-b",
    harness: "pi",
  };
  await Promise.all([f.backend.start(jobA), f.backend.start(jobB)]);
  await until(
    () => f.trials.length === 2 && f.trials.every((trial) => trial.workerStarts === 1),
    "two capped active trials",
  );
  assert.equal(f.peak(), 2, "peak active trials stay within maxActiveSandboxes across both jobs");
  f.trials[0]!.worker.resolve(0);
  f.trials[1]!.worker.resolve(0);
  await until(
    () =>
      f.trials.length === 4 && f.trials[2]!.workerStarts === 1 && f.trials[3]!.workerStarts === 1,
    "remaining trials",
  );
  assert.equal(f.peak(), 2, "peak never exceeds cap during handoff");
  f.trials[2]!.worker.resolve(0);
  f.trials[3]!.worker.resolve(0);
  await until(
    async () =>
      (await f.backend.status("job-a"))?.state === "completed" &&
      (await f.backend.status("job-b"))?.state === "completed",
    "both jobs complete",
  );
});

test("worker crash retries in a fresh sandbox with a distinct name until measured or retries exhaust", async (t) => {
  const recovered = fixture(t, {
    workerFailures: [0],
    backend: { incompleteTrialRetries: 2 },
  });
  const parent = request({ tasks: ["fix-git"], attempts: 1, concurrency: 1 });
  await recovered.backend.start(parent);
  await until(
    async () => (await recovered.backend.status(parent.job))?.state === "completed",
    "recovery after worker crash",
  );
  assert.equal(recovered.trials.length, 2);
  assert.notEqual(recovered.trials[0]!.input.name, recovered.trials[1]!.input.name);
  assert.ok(recovered.trials.every((trial) => trial.deleteCalls === 1));
  const recoveredResult = await recovered.backend.result(parent.job);
  assert.equal(recoveredResult?.trials.length, 1);
  assert.equal(recoveredResult?.trials[0]?.reward, 1);
  assert.equal((await recovered.backend.status(parent.job))?.failed, 0);

  const exhausted = fixture(t, {
    workerFailures: [0, 1],
    backend: { incompleteTrialRetries: 1 },
  });
  await exhausted.backend.start(parent);
  await until(
    async () => (await exhausted.backend.status(parent.job))?.state === "completed",
    "exhausted retries",
  );
  assert.equal(exhausted.trials.length, 2);
  const exhaustedResult = await exhausted.backend.result(parent.job);
  assert.equal(exhaustedResult?.trials.length, 1);
  assert.equal(exhaustedResult?.trials[0]?.reward, null);
  assert.equal((await exhausted.backend.status(parent.job))?.failed, 1);
});

test("unmeasured worker result retries while measured zero-reward and unsupported-MCP trials do not", async (t) => {
  const f = fixture(t, {
    backend: { incompleteTrialRetries: 2 },
    trialOutcomes: {
      // Trial 0 (fix-git): unmeasured collect timeout -> retried as trial 2 and succeeds.
      0: {
        reward: null,
        verifier: { status: "skipped", exitCode: null, durationMs: 0 },
        error: "verifier.collect[0] timed out after 300000 ms; see collect.log",
      },
      // Trial 1 (fix-shell): measured reward 0 -> never retried.
      1: { reward: 0 },
    },
  });
  const parent = request({ tasks: ["fix-git", "fix-shell"], attempts: 1, concurrency: 1 });
  await f.backend.start(parent);
  await until(
    async () => (await f.backend.status(parent.job))?.state === "completed",
    "retry unmeasured only",
  );
  assert.equal(f.trials.length, 3);
  const result = await f.backend.result(parent.job);
  assert.equal(result?.trials.find((trial) => trial.task === "fix-git")?.reward, 1);
  assert.equal(result?.trials.find((trial) => trial.task === "fix-shell")?.reward, 0);

  const unsupported = fixture(t, {
    backend: { incompleteTrialRetries: 2 },
    trialOutcomes: {
      0: {
        reward: null,
        agent: { status: "skipped", exitCode: null, durationMs: 0 },
        verifier: { status: "skipped", exitCode: null, durationMs: 0 },
        error: "Harness oracle does not configure task MCP servers, so task fix-git was not run.",
      },
    },
  });
  const single = request({ tasks: ["fix-git"], attempts: 1, concurrency: 1 });
  await unsupported.backend.start(single);
  await until(
    async () => (await unsupported.backend.status(single.job))?.state === "completed",
    "unsupported MCP skip does not retry",
  );
  assert.equal(unsupported.trials.length, 1);
});
