import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readDatasetLock, syncDataset, taskDirs } from "../../src/core/dataset.ts";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const datasetRoot = join(repositoryRoot, "datasets/data-o11n");
const dependencyDir = join(
  datasetRoot,
  "customer-health-dossier/environment/mcp-server/node_modules",
);
const swe = await readDatasetLock(join(repositoryRoot, "datasets/swe-lean.json"));
const source = swe.sources.find(
  (entry) => entry.kind === "path" && entry.dir === "datasets/data-o11n",
);
assert.ok(source, "swe-lean includes the local data-o11n source");
const workspace = await mkdtemp(join(tmpdir(), "fixture-contract-"));
after(() => rm(workspace, { recursive: true, force: true }));
const synced = await syncDataset(join(workspace, "datasets"), { ...swe, sources: [source] });
const serverDir = (task) => join(task, "../_shared/mcp-server");
for (const task of await taskDirs(synced, source.tasks)) {
  await symlink(dependencyDir, join(serverDir(task), "node_modules"), "dir");
}

async function fixture(t, name) {
  const path = await mkdtemp(join(workspace, "trial-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  const [task] = await taskDirs(synced, [name]);
  const server = serverDir(task);
  const child = spawn(process.execPath, [join(server, "server.ts")], {
    env: {
      ...process.env,
      PORT: "0",
      FIXTURE_PATH: join(task, "environment/mcp-server/fixture.json"),
      FIXTURE_LOG_PATH: join(path, "calls.jsonl"),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }
  });
  const port = await new Promise((resolve, reject) => {
    let text = "";
    const timeout = setTimeout(() => reject(new Error(text || "Fixture startup timeout")), 10_000);
    child.once("exit", () => {
      clearTimeout(timeout);
      reject(new Error(text));
    });
    child.stderr.on("data", (chunk) => {
      text += chunk;
      const match = text.match(/"port":(\d+)/u);
      if (match) {
        clearTimeout(timeout);
        resolve(Number(match[1]));
      }
    });
  });
  const endpoint = `http://127.0.0.1:${port}`;
  const call = async (tool, input) => {
    const response = await fetch(`${endpoint}/fixture-tools/fixture_${tool}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    return {
      status: response.status,
      value: response.status === 404 ? null : await response.json(),
    };
  };
  return { path, task, server, endpoint, call };
}

for (const name of [
  "customer-health-dossier",
  "customer-sku-breakdown",
  "growth-driver-diagnosis",
]) {
  test(`${name}: embedded reference solution passes through the task HTTP server`, async (t) => {
    const f = await fixture(t, name);
    const child = spawn(process.execPath, [join(f.task, "solution/reference-solution.mjs"), name], {
      env: { ...process.env, FIXTURE_URL: f.endpoint },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const [code] = await once(child, "exit");
    assert.equal(code, 0, stderr);
    const answer = join(f.path, "answer.json");
    await writeFile(answer, stdout);
    const verify = () =>
      spawnSync(
        process.execPath,
        [join(f.task, "tests/test-answer.ts"), join(f.task, "tests/oracle.json"), answer],
        { encoding: "utf8" },
      );
    assert.equal(verify().status, 0, verify().stderr);
    const wrong = JSON.parse(stdout);
    wrong.corrupted = true;
    await writeFile(answer, JSON.stringify(wrong));
    assert.equal(verify().status, 1);
    const calls = (await readFile(join(f.path, "calls.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.ok(calls.some((call) => call.tool === "lookup_metrics"));
    assert.ok(calls.some((call) => call.tool === "execute_sql"));
  });

  test(`${name}: embedded query contracts reject wrong scope and truncation`, async (t) => {
    const f = await fixture(t, name);
    const metric =
      name === "customer-health-dossier"
        ? "customer_daily_burn"
        : name === "customer-sku-breakdown"
          ? "customer_sku_usage"
          : "gcp_claude_token_volume";
    const catalog = await f.call("lookup_metrics", { queries: [metric] });
    assert.doesNotMatch(JSON.stringify(catalog.value), /fixture:\/\//u);
    const input = catalog.value.results[0].supportedQueries[0];
    assert.equal(
      (await f.call("resolve_semantic_sql", { ...input, limit: 5000 })).value.readyForSql,
      true,
    );
    for (const changed of [
      { customer: "team_wrong" },
      { time: { startDate: "2000-01-01", endDate: "2000-01-02" } },
      { limit: 1 },
      { metricIds: ["unknown"] },
    ]) {
      assert.equal(
        (await f.call("resolve_semantic_sql", { ...input, ...changed })).value.readyForSql,
        false,
      );
    }
  });
}

test("embedded identity contract matches its JSON schema", async (t) => {
  const f = await fixture(t, "customer-health-dossier");
  const { fixtureToolDefinitions } = await import(
    pathToFileURL(join(f.server, "tool-contracts.ts"))
  );
  const { z } = await import(pathToFileURL(join(f.server, "node_modules/zod/index.js")));
  const schema = fixtureToolDefinitions.resolve_customer_identity.inputSchema;
  const wire = z.fromJSONSchema(schema["~standard"].jsonSchema.input({ target: "draft-07" }));
  for (const input of [
    { queries: ["beacon.example"] },
    { queries: [] },
    { query: "beacon.example", queries: ["beacon.example"] },
  ]) {
    assert.equal(schema.safeParse(input).success, wire.safeParse(input).success);
  }
  const resolved = await f.call("resolve_customer_identity", { queries: ["beacon.example"] });
  assert.equal(resolved.value.results[0].selected.vercelTeamId, "team_fixture_beacon");
  assert.deepEqual(
    (await f.call("get_customer_summary", { customers: ["team_wrong"] })).value.customers,
    [],
  );
  assert.equal(
    (await f.call("search_semantic_catalog", { mode: "find_attributes", queries: ["customer"] }))
      .status,
    404,
  );
});

test("embedded growth fixture supports separate requested periods", async (t) => {
  const f = await fixture(t, "growth-driver-diagnosis");
  for (const [startDate, endDate, period, tokens] of [
    ["2026-07-01", "2026-07-27", "prior", 10_000_000],
    ["2026-08-01", "2026-08-27", "current", 15_000_000],
  ]) {
    const resolved = await f.call("resolve_semantic_sql", {
      mode: "metric_query",
      metricIds: ["gcp_claude_token_volume"],
      time: { startDate, endDate },
    });
    assert.equal(resolved.value.readyForSql, true);
    const data = await f.call("execute_sql", { sql: resolved.value.sql });
    assert.deepEqual(data.value.rows, [{ PERIOD: period, TOKENS: tokens }]);
  }
});
