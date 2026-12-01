import { jobResultSchema } from "../src/app.ts";
import { createResultStore, entryDirectory } from "../src/core/result-store.ts";

// Shared fixtures for the release test modules.
const sha = "a".repeat(40);

/** Catalog release the tests' `openai/test` model resolves to. */
export const FIXTURE_MODEL_VERSION = { id: "openai/test", released: "2026-01-01" };

/** Stands in for the AI Gateway catalog lookup so tests never reach the network. */
export async function fixtureModelVersion(model) {
  return { ...FIXTURE_MODEL_VERSION, id: model };
}

/** Bundle provenance as the real harnesses record it, plus the declared settings baselines compare. */
export function harnessProvenance(harness, revision = sha) {
  if (harness === "eve") {
    return {
      harness: {
        key: `bundle-${revision.slice(0, 8)}`,
        source: { gitSha: revision },
        reasoning: "high",
        nodeVersion: "24.19.0",
        adapterSha256: "adapter",
      },
      harnessSettings: { eve: "installed@1.5.0", reasoning: "high", nodeVersion: "24.19.0" },
    };
  }
  return {
    harness: {
      key: `${harness}-bundle`,
      name: harness,
      version: "0.85.1",
      sourceSha256: "src",
      hostPrepareMs: 1234,
      containerInstallMs: 0,
      nodeVersion: "24.19.0",
      reasoning: "high",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      protocol: "chat-completions",
    },
    harnessSettings: {
      version: "0.85.1",
      reasoning: "high",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      protocol: "chat-completions",
      nodeVersion: "24.19.0",
    },
  };
}

class FakeBlobClient {
  objects = new Map();
  writes = [];
  reads = [];
  failWrites = false;

  url(pathname) {
    return `https://store.test/${pathname}`;
  }

  async *list(prefix) {
    for (const [pathname, body] of [...this.objects].sort()) {
      if (pathname.startsWith(prefix))
        yield { pathname, url: this.url(pathname), size: Buffer.byteLength(body) };
    }
  }

  // Mimics the SDK: a listed URL resolves; a raw pathname containing escapes is re-encoded and misses.
  async get(urlOrPathname, maxBytes) {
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

  async put(pathname, body) {
    if (this.failWrites)
      throw new Error("PRIVATE_PROVIDER_MESSAGE https://store.test/?token=SECRET_BLOB_TOKEN");
    if (this.objects.has(pathname)) throw new Error("exists");
    this.objects.set(pathname, body);
    this.writes.push(pathname);
    return { url: this.url(pathname) };
  }
}

export function fakeStore(seed = [], client = new FakeBlobClient()) {
  const store = createResultStore(client, {
    parseResult: (value) => {
      const parsed = jobResultSchema.safeParse(value);
      return parsed.success ? parsed.data : undefined;
    },
  });
  for (const [meta, saved] of seed) {
    client.objects.set(
      `${entryDirectory(meta)}result.json`,
      typeof saved === "string" ? saved : JSON.stringify(saved),
    );
    client.objects.set(`${entryDirectory(meta)}entry.json`, JSON.stringify(meta));
  }
  return { client, store };
}

export const RUNNER_INPUT = {
  harness: "eve",
  agentRef: sha,
  agentRepository: "example/agents",
  agentPaths: '["agent"]',
  model: FIXTURE_MODEL_VERSION.id,
  dataset: "terminal-bench-2.0",
  task: "fix-git",
  attempts: "1",
  output: "results",
  runnerRevision: sha,
};

export function fixtureResult({
  harness,
  reward,
  job,
  sourceRevision = sha,
  model = FIXTURE_MODEL_VERSION.id,
  attempts = 1,
  durationMs = 20,
  usage,
}) {
  return {
    job,
    harness,
    model,
    dataset: { name: "terminal-bench", version: "2.0", commit: "fixture" },
    trials: Array.from({ length: attempts }, (_, index) => ({
      task: "fix-git",
      attempt: index + 1,
      harness,
      model,
      reward,
      agent: { status: "completed", exitCode: 0, durationMs },
      verifier: { status: "completed", exitCode: 0, durationMs: 1 },
      ...(usage ? { usage } : {}),
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:01.000Z",
    })),
    summary: { tasks: 1, attempts, resolved: reward === 1 ? attempts : 0, meanReward: reward },
    provenance: {
      runner: { repository: "example/bench", revision: sha },
      source: { repository: "example/agents", revision: sourceRevision, path: "agent" },
      run: {
        repository: "example/agents",
        id: "12",
        attempt: 1,
        url: "https://github.com/example/agents/actions/runs/12",
      },
      execution: {
        attempts,
        concurrency: 4,
        nativeBuild: false,
        topology: "sandbox-per-trial",
        snapshot: true,
        vcpus: 4,
      },
      modelVersion: { ...FIXTURE_MODEL_VERSION, id: model },
      ...harnessProvenance(harness, sourceRevision),
      verifiers: { "fix-git": "sha256:fixture" },
    },
  };
}

export function fixtureEntry(harness, overrides = {}) {
  return {
    schemaVersion: "1",
    repository: "example/agents",
    harness,
    model: FIXTURE_MODEL_VERSION.id,
    dataset: { name: "terminal-bench", version: "2.0", commit: "fixture" },
    source: { revision: "c".repeat(40), path: "agent" },
    run: {
      id: "12",
      attempt: 1,
      url: "https://github.com/example/agents/actions/runs/12",
      event: "push",
      ref: "refs/heads/main",
    },
    runnerRevision: sha,
    task: null,
    attempts: 1,
    publishedAt: "2026-02-01T00:00:00.000Z",
    resultUrl: "pending",
    ...overrides,
  };
}
