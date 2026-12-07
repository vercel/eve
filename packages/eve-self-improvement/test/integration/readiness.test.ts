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
    for (const key of records.keys()) if (key.startsWith("doctor:")) records.delete(key);
  },
  async get(key: string) {
    return records.get(key) ?? null;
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

test("last completed cycle reports its age and fails in ship mode when stale", async () => {
  const checks = await checkReadiness(c);
  const last = () =>
    checkReadiness(c).then((result) =>
      result.find((entry) => entry.name === "last completed cycle")!,
    );
  const missing = checks.find((entry) => entry.name === "last completed cycle")!;
  assert.equal(missing.status, "pending");
  assert.match(missing.reason, /no built-in schedule/);
  assert.equal(
    checks.some((entry) => entry.name === "schedule configuration"),
    false,
  );
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  try {
    records.set("cycle:last", { status: "no-findings", at: hoursAgo(3) });
    let check = await last();
    assert.equal(check.status, "passed");
    assert.match(check.reason, /completed 3 hour\(s\) ago/);

    records.set("cycle:last", { status: "no-findings", at: hoursAgo(72) });
    check = await last();
    assert.equal(check.status, "passed");
    assert.match(check.reason, /completed 72 hour\(s\) ago/);

    c.policy.mode = "ship";
    check = await last();
    assert.equal(check.status, "failed");
    assert.match(check.reason, /keep a recurring schedule/);

    records.delete("cycle:last");
    check = await last();
    assert.equal(check.status, "pending");
    assert.match(check.reason, /keep a recurring schedule/);
  } finally {
    c.policy.mode = "propose";
    records.delete("cycle:last");
  }
});
