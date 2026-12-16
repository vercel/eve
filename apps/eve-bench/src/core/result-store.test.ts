import assert from "node:assert/strict";
import test from "node:test";

import {
  createResultStore,
  encodeSegment,
  entryDirectory,
  isCompleteMeasuredResult,
  isEligibleEntry,
  isStoreEntry,
  MAX_STORE_OBJECT_BYTES,
  newestFirst,
  scopePrefix,
  type BlobClient,
  type StoreBlob,
  type StoreEntry,
} from "./result-store.ts";
import type { JobResult } from "./result.ts";

const revision = "a".repeat(40);

function result(harness = "eve", overrides: Partial<JobResult> = {}): JobResult {
  const trials = [1, 2].map((attempt) => ({
    task: "fix-git",
    attempt,
    harness,
    model: "openai/test",
    reward: 1,
    agent: { status: "completed" as const, exitCode: 0, durationMs: 5 },
    verifier: { status: "completed" as const, exitCode: 0, durationMs: 1 },
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
  }));
  return {
    job: "candidate",
    dataset: { name: "terminal-bench", version: "2.0", commit: "fixture" },
    harness,
    model: "openai/test",
    trials,
    summary: { tasks: 1, attempts: 2, resolved: 2, meanReward: 1 },
    provenance: {
      runner: { repository: "example/bench", revision },
      source: { repository: "example/agents", revision, path: "agent" },
      run: {
        repository: "example/agents",
        id: "12",
        attempt: 1,
        url: "https://github.com/example/agents/actions/runs/12",
      },
      execution: {
        attempts: 2,
        concurrency: 4,
        nativeBuild: false,
        topology: "sandbox-per-trial",
        snapshot: true,
        vcpus: 4,
      },
      harness: { bundle: harness },
      verifiers: { "fix-git": "sha256:fixture" },
    },
    ...overrides,
  };
}

function entry(
  overrides: Partial<Omit<StoreEntry, "run">> & { run?: Partial<StoreEntry["run"]> } = {},
): StoreEntry {
  return {
    schemaVersion: "1",
    repository: "example/agents",
    harness: "eve",
    model: "openai/test",
    dataset: { name: "terminal-bench", version: "2.0", commit: "fixture" },
    source: { revision, path: "agent" },
    runnerRevision: "b".repeat(40),
    task: null,
    attempts: 2,
    publishedAt: "2026-02-01T00:00:00.000Z",
    resultUrl: "pending",
    ...overrides,
    run: {
      id: "12",
      attempt: 1,
      url: "https://github.com/example/agents/actions/runs/12",
      event: "push",
      ref: "refs/heads/main",
      ...overrides.run,
    },
  };
}

class FakeBlobClient implements BlobClient {
  readonly objects = new Map<string, string>();
  readonly writes: string[] = [];
  readonly reads: string[] = [];

  url(pathname: string) {
    return `https://store.test/${pathname}`;
  }

  async *list(prefix: string): AsyncIterable<StoreBlob> {
    for (const [pathname, body] of [...this.objects].sort()) {
      if (pathname.startsWith(prefix))
        yield { pathname, url: this.url(pathname), size: Buffer.byteLength(body) };
    }
  }

  // Mimics the SDK: a listed URL resolves; a raw pathname containing escapes is re-encoded and misses.
  async get(urlOrPathname: string, maxBytes: number) {
    this.reads.push(urlOrPathname);
    const pathname = urlOrPathname.startsWith("https://store.test/")
      ? urlOrPathname.slice("https://store.test/".length)
      : /[%~]/u.test(urlOrPathname)
        ? undefined
        : urlOrPathname;
    const body = pathname === undefined ? undefined : this.objects.get(pathname);
    if (body === undefined) return undefined;
    const bytes = Buffer.from(body);
    if (bytes.byteLength > maxBytes) throw new Error("too large");
    return bytes;
  }

  async put(pathname: string, body: string) {
    if (this.objects.has(pathname)) throw new Error("exists");
    this.objects.set(pathname, body);
    this.writes.push(pathname);
    return { url: this.url(pathname) };
  }
}

const parseResult = (value: unknown) =>
  value && typeof value === "object" && Array.isArray((value as JobResult).trials)
    ? (value as JobResult)
    : undefined;

async function seeded(entries: readonly [StoreEntry, JobResult | string][]) {
  const client = new FakeBlobClient();
  const store = createResultStore(client, { parseResult });
  for (const [meta, saved] of entries) {
    if (typeof saved === "string") {
      client.objects.set(`${entryDirectory(meta)}result.json`, saved);
      client.objects.set(`${entryDirectory(meta)}entry.json`, JSON.stringify(meta));
    } else {
      await store.publish(saved, meta);
    }
  }
  return { client, store };
}

test("segment encoding is deterministic, collision-free, percent-free, and never emits separators", () => {
  assert.equal(encodeSegment("openai/gpt-5.6"), "openai~2Fgpt-5.6");
  assert.equal(encodeSegment("google/gemini-3.8-flash"), "google~2Fgemini-3.8-flash");
  assert.equal(encodeSegment("a~2Fb"), "a~7E2Fb");
  assert.notEqual(encodeSegment("a~2Fb"), encodeSegment("a/b"));
  assert.equal(encodeSegment("a%2Fb"), "a~252Fb");
  assert.equal(encodeSegment("name@1.0"), "name~401.0");
  assert.equal(encodeSegment(".."), "~2E~2E");
  assert.equal(encodeSegment("ünï"), "~C3~BCn~C3~AF");
  assert.equal(encodeSegment("2026-02-01T00:00:00.000Z-12-1"), "2026-02-01T00~3A00~3A00.000Z-12-1");
  assert.throws(() => encodeSegment(""), /non-empty/u);
  const samples = [
    "a/b",
    "a~2Fb",
    "a%2Fb",
    "a b",
    "a+b",
    "a@b",
    "a~40b",
    "..",
    "~2E~2E",
    "~",
    "~7E",
  ];
  assert.equal(new Set(samples.map(encodeSegment)).size, samples.length);
  for (const encoded of samples.map(encodeSegment)) assert.doesNotMatch(encoded, /[/@%:]/u);
});

test("layout follows results/<repository>/<dataset>@<version>/<model>/<harness>/<timestamp>-<run>-<attempt>/", () => {
  assert.equal(
    scopePrefix({
      repository: "example/agents",
      dataset: { name: "terminal-bench", version: "2.0" },
      model: "openai/gpt-5.6",
    }),
    "results/example/agents/terminal-bench@2.0/openai~2Fgpt-5.6/",
  );
  assert.equal(
    entryDirectory(entry()),
    "results/example/agents/terminal-bench@2.0/openai~2Ftest/eve/2026-02-01T00~3A00~3A00.000Z-12-1/",
  );
  assert.throws(
    () => scopePrefix({ repository: "no-owner", dataset: { name: "d", version: "1" }, model: "m" }),
    /owner\/repository/u,
  );
  assert.throws(() => entryDirectory(entry({ publishedAt: "yesterday" })), /ISO timestamp/u);
});

test("entry validation requires the full provenance contract", () => {
  assert.ok(isStoreEntry(entry()));
  assert.ok(isStoreEntry(entry({ task: "fix-git" })));
  for (const broken of [
    null,
    "x",
    {},
    { ...entry(), schemaVersion: "0" },
    { ...entry(), task: undefined },
    { ...entry(), task: "" },
    { ...entry(), attempts: 0 },
    { ...entry(), publishedAt: "not a date" },
    { ...entry(), run: { ...entry().run, event: "" } },
    { ...entry(), run: { ...entry().run, attempt: 1.5 } },
    { ...entry(), source: { revision: "", path: "agent" } },
    { ...entry(), dataset: { name: "d", version: "1" } },
  ])
    assert.equal(isStoreEntry(broken), false, JSON.stringify(broken));
});

test("automatic eligibility needs a full-dataset result from a trusted event in the same scope", () => {
  const scope = {
    repository: "example/agents",
    dataset: { name: "terminal-bench", version: "2.0" },
    model: "openai/test",
  };
  for (const event of ["push", "workflow_dispatch", "schedule"])
    assert.ok(isEligibleEntry(entry({ run: { event } }), scope), event);
  for (const event of ["pull_request", "issue_comment", "pull_request_target", "release"]) {
    assert.equal(isEligibleEntry(entry({ run: { event } }), scope), false, event);
  }
  assert.equal(isEligibleEntry(entry({ task: "fix-git" }), scope), false);
  assert.equal(isEligibleEntry(entry({ repository: "other/agents" }), scope), false);
  assert.equal(isEligibleEntry(entry({ model: "other/model" }), scope), false);
  assert.equal(
    isEligibleEntry(
      entry({ dataset: { name: "terminal-bench", version: "2.1", commit: "x" } }),
      scope,
    ),
    false,
  );
});

test("complete measured results need full coverage, finite rewards, and measured agents", () => {
  assert.ok(isCompleteMeasuredResult(result()));
  assert.ok(
    isCompleteMeasuredResult(
      result("codex", { trials: result("codex").trials.map((trial) => ({ ...trial, reward: 0 })) }),
    ),
  );
  const mutate = (change: (value: JobResult) => void) => {
    const value = structuredClone(result()) as JobResult;
    change(value);
    return value;
  };
  const cases: [string, JobResult][] = [
    [
      "missing attempt",
      mutate((r) => {
        (r.trials as unknown[]).pop();
      }),
    ],
    [
      "null reward",
      mutate((r) => {
        (r.trials[0] as { reward: number | null }).reward = null;
      }),
    ],
    [
      "failed agent before any model call",
      mutate((r) => {
        const trial = r.trials[0] as { agent: { status: string }; usage?: unknown };
        trial.agent.status = "failed";
        delete trial.usage;
      }),
    ],
    [
      "skipped agent",
      mutate((r) => {
        (r.trials[1] as { agent: { status: string } }).agent.status = "skipped";
      }),
    ],
    [
      "duplicate",
      mutate((r) => {
        (r.trials[1] as { attempt: number }).attempt = 1;
      }),
    ],
    [
      "foreign task",
      mutate((r) => {
        (r.trials[1] as { task: string }).task = "other";
      }),
    ],
    [
      "identity",
      mutate((r) => {
        (r.trials[1] as { model: string }).model = "other";
      }),
    ],
    [
      "no verifiers",
      mutate((r) => {
        (r.provenance as { verifiers: object }).verifiers = {};
      }),
    ],
    ["no provenance", { ...result(), provenance: undefined }],
  ];
  for (const [name, value] of cases) assert.equal(isCompleteMeasuredResult(value), false, name);
  const failedAfterModelCall = mutate((r) => {
    const trial = r.trials[0] as { agent: { status: string }; reward: number; usage?: unknown };
    trial.agent.status = "failed";
    trial.reward = 0;
    trial.usage = { inputTokens: 10, outputTokens: 1, cachedTokens: 0, costUsd: 0 };
  });
  assert.ok(
    isCompleteMeasuredResult(failedAfterModelCall),
    "a failed agent that reached the model is a measured loss",
  );
});

test("publish writes result.json before entry.json and records the stored result URL", async () => {
  const { client, store } = await seeded([]);
  const published = await store.publish(result(), entry());
  const directory = entryDirectory(entry());
  assert.deepEqual(client.writes, [`${directory}result.json`, `${directory}entry.json`]);
  assert.equal(published.pathname, `${directory}result.json`);
  assert.equal(published.url, `https://store.test/${directory}result.json`);
  assert.equal(
    JSON.parse(client.objects.get(`${directory}entry.json`) ?? "{}").resultUrl,
    published.url,
  );
  await assert.rejects(store.publish(result("codex"), entry()), /does not describe/u);
  await assert.rejects(store.publish(result(), { ...entry(), attempts: 0 }), /incomplete/u);
});

test("resolve picks the newest eligible same-harness baseline from another revision and one reference per other harness", async () => {
  const older = entry({
    publishedAt: "2026-01-01T00:00:00.000Z",
    source: { revision: "c".repeat(40), path: "agent" },
    run: { id: "1" },
  });
  const newer = entry({
    publishedAt: "2026-03-01T00:00:00.000Z",
    source: { revision: "d".repeat(40), path: "agent" },
    run: { id: "2" },
  });
  const sameRevision = entry({ publishedAt: "2026-04-01T00:00:00.000Z", run: { id: "3" } });
  const fromPr = entry({
    publishedAt: "2026-05-01T00:00:00.000Z",
    source: { revision: "e".repeat(40), path: "agent" },
    run: { id: "4", event: "pull_request" },
  });
  const singleTask = entry({
    publishedAt: "2026-05-02T00:00:00.000Z",
    task: "fix-git",
    source: { revision: "f".repeat(40), path: "agent" },
    run: { id: "5" },
  });
  const codexOld = entry({
    harness: "codex",
    publishedAt: "2026-01-02T00:00:00.000Z",
    run: { id: "6" },
  });
  const codexNew = entry({
    harness: "codex",
    publishedAt: "2026-02-02T00:00:00.000Z",
    run: { id: "7", event: "schedule" },
  });
  const pi = entry({
    harness: "pi",
    publishedAt: "2026-02-03T00:00:00.000Z",
    run: { id: "8", event: "workflow_dispatch" },
  });
  const otherModel = entry({ harness: "opencode", model: "other/model", run: { id: "9" } });
  const { client, store } = await seeded([
    [older, result()],
    [newer, result()],
    [sameRevision, result()],
    [fromPr, result()],
    [singleTask, result()],
    [codexOld, result("codex")],
    [codexNew, result("codex")],
    [pi, result("pi")],
    [otherModel, result("opencode", { model: "other/model" })],
  ]);
  const resolution = await store.resolve({
    repository: "example/agents",
    dataset: { name: "terminal-bench", version: "2.0" },
    model: "openai/test",
    harness: "eve",
    candidateRevision: revision,
  });
  assert.equal(resolution.baseline?.source.revision, "d".repeat(40));
  assert.equal(resolution.baseline?.resultPathname, `${entryDirectory(newer)}result.json`);
  assert.deepEqual(
    resolution.references.map((reference) => [reference.harness, reference.run.id]),
    [
      ["codex", "7"],
      ["pi", "8"],
    ],
  );
  assert.deepEqual(resolution.issues, []);
  assert.ok(
    client.reads.every((url) =>
      url.startsWith("https://store.test/results/example/agents/terminal-bench@2.0/openai~2Ftest/"),
    ),
    "reads use listed URLs, never raw pathnames",
  );
  assert.equal(
    client.reads.filter((pathname) => pathname.endsWith("result.json")).length,
    3,
    "only selected results are fetched",
  );
});

test("resolve selects an eve baseline only from results that measured the same compaction setup", async () => {
  const withCompaction = (settings: Record<string, string | number>) => {
    const base = result();
    return { ...base, provenance: { ...base.provenance!, harnessSettings: settings } };
  };
  const nativeNewest = entry({
    publishedAt: "2026-03-01T00:00:00.000Z",
    source: { revision: "c".repeat(40), path: "agent" },
    run: { id: "1" },
  });
  const textMiddle = entry({
    publishedAt: "2026-02-01T00:00:00.000Z",
    source: { revision: "c".repeat(40), path: "agent" },
    run: { id: "2" },
  });
  const defaultOldest = entry({
    publishedAt: "2026-01-01T00:00:00.000Z",
    source: { revision: "c".repeat(40), path: "agent" },
    run: { id: "3" },
  });
  const { store } = await seeded([
    [nativeNewest, withCompaction({ compaction: "native", contextWindowTokens: 32000 })],
    [textMiddle, withCompaction({ compaction: "text", contextWindowTokens: 32000 })],
    [defaultOldest, withCompaction({ compaction: "default", contextWindowTokens: 32000 })],
  ]);
  const scope = {
    repository: "example/agents",
    dataset: { name: "terminal-bench", version: "2.0" },
    model: "openai/test",
    harness: "eve",
    candidateRevision: revision,
  };
  const pick = async (compaction?: { strategy: string; contextWindowTokens?: number }) =>
    (await store.resolve({ ...scope, compaction })).baseline?.run.id;
  assert.equal(await pick({ strategy: "default", contextWindowTokens: 32000 }), "3");
  assert.equal(await pick({ strategy: "text", contextWindowTokens: 32000 }), "2");
  assert.equal(await pick({ strategy: "native", contextWindowTokens: 32000 }), "1");
  assert.equal(await pick({ strategy: "native", contextWindowTokens: 8000 }), undefined);
  assert.equal(await pick(), undefined, "a run with no compaction never compares against one");
});

test("resolve reports skipped invalid or incomplete newest entries and resolves up to seven reference harnesses", async () => {
  const brokenNewest = entry({
    publishedAt: "2026-03-01T00:00:00.000Z",
    source: { revision: "c".repeat(40), path: "agent" },
    run: { id: "1" },
  });
  const incompleteNewest = entry({
    harness: "codex",
    publishedAt: "2026-03-01T00:00:00.000Z",
    run: { id: "2" },
  });
  const incompleteResult = result("codex");
  (incompleteResult.trials as unknown[]).pop();
  const olderValid = entry({
    publishedAt: "2026-01-01T00:00:00.000Z",
    source: { revision: "d".repeat(40), path: "agent" },
    run: { id: "3" },
  });
  const others = ["oracle", "codex", "claude-code", "opencode", "pi", "hermes", "fx"];
  const { store } = await seeded([
    [brokenNewest, "PRIVATE not json"],
    [incompleteNewest, incompleteResult],
    [olderValid, result()],
    ...others.map((harness): [StoreEntry, JobResult] => [
      entry({ harness, run: { id: `ref-${harness}` } }),
      result(harness),
    ]),
  ]);
  const resolution = await store.resolve({
    repository: "example/agents",
    dataset: { name: "terminal-bench", version: "2.0" },
    model: "openai/test",
    harness: "eve",
    candidateRevision: revision,
  });
  assert.equal(resolution.baseline?.source.revision, "d".repeat(40));
  assert.equal(resolution.references.length, 7);
  assert.deepEqual(
    resolution.references.map((reference) => reference.harness),
    ["claude-code", "codex", "fx", "hermes", "opencode", "oracle", "pi"],
  );
  assert.match(
    resolution.issues.join("\n"),
    /Skipped a eve store entry published 2026-03-01T00:00:00.000Z: stored result is invalid or could not be read\./u,
  );
  assert.match(
    resolution.issues.join("\n"),
    /Skipped a codex store entry published 2026-03-01T00:00:00.000Z: stored result is not a complete measured JobResult\./u,
  );
  assert.doesNotMatch(resolution.issues.join("\n"), /PRIVATE|SyntaxError|https:/u);
});

test("results named after an agent label are never published and stored ones are not a lineage", async () => {
  const label = "v2[V2_DELEGATION=subagents]";
  const legacy = entry({ harness: label, run: { id: "legacy" } });
  const { store } = await seeded([
    [legacy, JSON.stringify(result(label))],
    [entry({ harness: "eve", run: { id: "eve" } }), result("eve", { contender: "v2" })],
  ]);
  const resolution = await store.resolve({
    repository: "example/agents",
    dataset: { name: "terminal-bench", version: "2.0" },
    model: "openai/test",
    harness: "codex",
    candidateRevision: revision,
  });
  assert.deepEqual(
    resolution.references.map((reference) => reference.harness),
    ["eve"],
  );
  await assert.rejects(
    store.publish(result(label), entry({ harness: label, run: { id: "new" } })),
    /not a known harness name/u,
  );
});

test("resolve ignores orphaned, oversized, and malformed entries and returns none when the store is empty", async () => {
  const { client, store } = await seeded([]);
  const scope = {
    repository: "example/agents",
    dataset: { name: "terminal-bench", version: "2.0" },
    model: "openai/test",
  };
  assert.deepEqual(await store.resolve({ ...scope, harness: "eve", candidateRevision: revision }), {
    baseline: null,
    references: [],
    issues: [],
  });
  const orphan = entryDirectory(entry({ run: { id: "orphan" } }));
  client.objects.set(`${orphan}entry.json`, JSON.stringify(entry({ run: { id: "orphan" } })));
  const malformed = entryDirectory(entry({ run: { id: "malformed" } }));
  client.objects.set(`${malformed}entry.json`, "{not json");
  client.objects.set(`${malformed}result.json`, JSON.stringify(result()));
  const huge = entryDirectory(entry({ run: { id: "huge" } }));
  client.objects.set(`${huge}entry.json`, JSON.stringify(entry({ run: { id: "huge" } })));
  client.objects.set(`${huge}result.json`, "x".repeat(MAX_STORE_OBJECT_BYTES + 1));
  assert.deepEqual(await store.listEntries(scope), []);
  assert.deepEqual(await store.resolve({ ...scope, harness: "eve", candidateRevision: revision }), {
    baseline: null,
    references: [],
    issues: [],
  });
  await assert.rejects(store.findResult(`${huge}result.json`), /size limit/u);
  await assert.rejects(
    store.loadResult(`https://store.test/${huge}result.json`),
    /size limit|too large/u,
  );
  await assert.rejects(store.findResult("results/missing/result.json"), /missing/u);
  await assert.rejects(
    store.loadResult("https://store.test/results/missing/result.json"),
    /missing/u,
  );
});

test("newestFirst orders by publishedAt then run id", () => {
  const a = entry({ publishedAt: "2026-01-01T00:00:00.000Z", run: { id: "1" } });
  const b = entry({ publishedAt: "2026-02-01T00:00:00.000Z", run: { id: "2" } });
  const c = entry({ publishedAt: "2026-02-01T00:00:00.000Z", run: { id: "3" } });
  assert.deepEqual(
    newestFirst([a, b, c]).map((value) => value.run.id),
    ["3", "2", "1"],
  );
});

test("regression: stored objects are read by listed URL because pathname reads miss on escaped segments", async () => {
  const { client, store } = await seeded([[entry(), result()]]);
  const directory = entryDirectory(entry());
  assert.match(directory, /~2F.*~3A/u, "fixture exercises escaped segments");
  assert.equal(
    await client.get(`${directory}result.json`, MAX_STORE_OBJECT_BYTES),
    undefined,
    "the fake mimics the SDK miss",
  );
  client.reads.length = 0;
  assert.deepEqual(await store.findResult(`${directory}result.json`), result());
  const [listed] = await store.listEntries(entry());
  assert.equal(listed?.resultUrl, `https://store.test/${directory}result.json`);
  assert.equal(listed?.entryUrl, `https://store.test/${directory}entry.json`);
  const resolution = await store.resolve({ ...entry(), candidateRevision: "z".repeat(40) });
  assert.equal(resolution.baseline?.resultUrl, listed?.resultUrl);
  assert.ok(
    client.reads.length > 0 && client.reads.every((url) => url.startsWith("https://store.test/")),
  );
});
