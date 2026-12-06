import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { config, evidence, BASE } from "./fixtures.js";

const c = config();
const records = new Map<string, unknown>();
let lastPurgeOptions: { recordsOnly?: boolean } | undefined;
const db = {
  async put(key: string, value: unknown) {
    records.set(key, value);
  },
  async hasRecord(key: string) {
    return records.has(key);
  },
  async purge(options?: { recordsOnly?: boolean }) {
    lastPurgeOptions = options;
    records.clear();
  },
  async get() {
    return null;
  },
  async list() {
    return [];
  },
};
mock.module("../../extension/lib/store.js", {
  exports: { store: () => db, storageBackend: () => "blob" },
});
mock.module("../../extension/lib/agent-runs.js", {
  exports: { readAgentRuns: async () => evidence() },
});
const { GitHub, Vercel } = await import("../../extension/lib/providers.js");
let repoPermissions: Record<string, boolean> | undefined = { push: true };
let installationRepositories: string[] | undefined;
mock.method(GitHub.prototype, "api", async (path: string) => {
  if (path.endsWith("/repos/fixture/agent")) {
    const repo: Record<string, unknown> = { id: 1, full_name: "fixture/agent" };
    if (repoPermissions !== undefined) repo.permissions = repoPermissions;
    return repo;
  }
  if (path.startsWith("/installation/repositories")) {
    if (!installationRepositories) throw new Error("Not an installation token");
    const page = Number(new URL(path, "https://api.github.com").searchParams.get("page") ?? 1);
    return {
      repositories: installationRepositories
        .slice((page - 1) * 100, page * 100)
        .map((full_name) => ({ full_name })),
    };
  }
  if (path.includes("/git/ref/heads/")) return { object: { sha: BASE } };
  if (path.includes("/contents/package.json"))
    return {
      encoding: "base64",
      content: Buffer.from(JSON.stringify({ name: "fixture" })).toString("base64"),
    };
  throw new Error(`Unexpected GitHub call: ${path}`);
});
mock.method(Vercel.prototype, "api", async () => ({
  id: c.project.projectId,
  accountId: c.project.teamId,
  link: { repoId: 1 },
}));
const { checkReadiness } = await import("../../extension/lib/readiness.js");

test("GitHub source access verifies push authority when reported and accepts omitted permissions on app installation tokens", async () => {
  repoPermissions = { push: true };
  let check = (await checkReadiness(c)).find((entry) => entry.name === "GitHub source access")!;
  assert.equal(check.status, "passed");
  assert.match(check.reason, /reported push authority verified/);

  repoPermissions = undefined;
  check = (await checkReadiness(c)).find((entry) => entry.name === "GitHub source access")!;
  assert.equal(check.status, "passed");
  assert.match(check.reason, /GitHub omitted permissions/);

  repoPermissions = { push: false };
  check = (await checkReadiness(c)).find((entry) => entry.name === "GitHub source access")!;
  assert.equal(check.status, "failed");
  assert.match(check.reason, /push permission/);

  installationRepositories = ["other/repo"];
  check = (await checkReadiness(c)).find((entry) => entry.name === "GitHub source access")!;
  assert.equal(check.status, "failed");

  installationRepositories = [
    ...Array.from({ length: 150 }, (_, i) => `fixture/other-${i}`),
    "Fixture/Agent",
  ];
  check = (await checkReadiness(c)).find((entry) => entry.name === "GitHub source access")!;
  assert.equal(check.status, "passed");
  assert.match(check.reason, /installation token that includes this repository/);
  installationRepositories = undefined;
});

test("durable storage readiness probe purges control records without scanning observations", async () => {
  lastPurgeOptions = undefined;
  repoPermissions = { push: true };
  const check = (await checkReadiness(c)).find(
    (entry) => entry.name === "durable storage and retention deletion",
  )!;
  assert.equal(check.status, "passed");
  assert.deepEqual(lastPurgeOptions, { recordsOnly: true });
});

test("schedule configuration validates and reports optional IANA timezone", async () => {
  const { configSchema } = await import("../../extension/lib/config.js");
  const valid = configSchema.parse({
    instance: "fixture",
    project: c.project,
    repository: c.repository,
    owner: c.owner,
    models: c.models,
    cron: "0 * * * *",
    timezone: "America/Los_Angeles",
  });
  const check = (await checkReadiness(valid)).find(
    (entry) => entry.name === "schedule configuration",
  )!;
  assert.equal(check.status, "passed");
  assert.match(check.reason, /0 \* \* \* \* America\/Los_Angeles/);

  assert.throws(
    () =>
      configSchema.parse({
        instance: "fixture",
        project: c.project,
        repository: c.repository,
        owner: c.owner,
        models: c.models,
        timezone: "Mars/Olympus_Mons",
      }),
    /valid IANA timezone/,
  );
});
