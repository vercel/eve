import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { datasetTaskNames, readDatasetLock, syncDataset, taskDirs } from "./dataset.ts";
import { isAllowedEveCanaryUrl, isRemoteEveSpec, resolveSubjectEve } from "./subject-eve.ts";
import { loadTask } from "./task.ts";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

test("isAllowedEveCanaryUrl accepts pinned pkg.eve.dev tarballs and blocks traversal or other hosts", () => {
  assert.equal(isAllowedEveCanaryUrl("https://pkg.eve.dev/main/eve.tgz"), true);
  assert.equal(
    isAllowedEveCanaryUrl("https://pkg.eve.dev/0123456789abcdef0123456789abcdef01234567/eve.tgz"),
    true,
  );
  assert.equal(isAllowedEveCanaryUrl("https://evil.example/main/eve.tgz"), false);
  assert.equal(isAllowedEveCanaryUrl("https://pkg.eve.dev/main/../other/eve.tgz"), false);
  assert.equal(isAllowedEveCanaryUrl("https://pkg.eve.dev/main/eve.tgz?token=1"), false);
  assert.equal(isAllowedEveCanaryUrl("http://pkg.eve.dev/main/eve.tgz"), false);
});

test("isRemoteEveSpec validates installed, latest, semver, and pkg.eve.dev URLs", () => {
  for (const spec of [
    "installed",
    "latest",
    "1.6.0",
    "1.6.0-rc.1",
    "https://pkg.eve.dev/main/eve.tgz",
  ]) {
    assert.equal(isRemoteEveSpec(spec), true, spec);
  }
  for (const bad of ["/tmp/eve.tgz", "prebuilt", "https://example.com/eve.tgz", "../eve.tgz"]) {
    assert.equal(isRemoteEveSpec(bad), false, bad);
  }
});

test("resolveSubjectEve handles releases, canary URLs, and local tarballs", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eve-subject-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tarball = join(dir, "eve-local.tgz");
  await writeFile(tarball, "stub");

  assert.deepEqual(await resolveSubjectEve("1.6.0", dir), { spec: "1.6.0" });
  assert.deepEqual(await resolveSubjectEve("https://pkg.eve.dev/main/eve.tgz", dir), {
    spec: "https://pkg.eve.dev/main/eve.tgz",
  });
  assert.deepEqual(await resolveSubjectEve(tarball, dir), {
    spec: "file:/tmp/eve-subject/eve.tgz",
    tarballPath: tarball,
    sha256: createHash("sha256").update("stub").digest("hex"),
  });
  await assert.rejects(resolveSubjectEve("https://evil.example/eve.tgz", dir), /Unsupported --eve/);
});

test("authoring dataset lock syncs and loads all 14 tasks with setup scripts and graders", async (t) => {
  const generated = await mkdtemp(join(tmpdir(), "eve-authoring-sync-"));
  t.after(() => rm(generated, { recursive: true, force: true }));
  const lock = await readDatasetLock(join(packageRoot, "datasets", "authoring.json"));
  const names = datasetTaskNames(lock);
  assert.equal(names.length, 14);
  assert.ok(!names.includes("author-000-imessage"));

  await syncDataset(generated, lock, { repoRoot: packageRoot });
  const resolved = await taskDirs(lock, names, generated);
  assert.equal(resolved.length, 14);
  for (const entry of resolved) {
    const task = await loadTask(entry.dir);
    assert.equal(task.name, entry.name);
    assert.ok(task.instruction.trim().length > 20, `${task.name} has instruction`);
    assert.ok(task.environment.setupScript, `${task.name} declares environment.setup_script`);
    assert.equal(
      task.environment.subjectEve,
      true,
      `${task.name} declares environment.subject_eve`,
    );
    assert.equal(
      task.verifier.sharedGraders,
      true,
      `${task.name} declares verifier.shared_graders`,
    );
  }
});

test("undeclared environment/setup.sh files in upstream tasks are ignored by loadTask", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eve-upstream-task-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "environment"), { recursive: true });
  await mkdir(join(dir, "tests"), { recursive: true });
  await writeFile(join(dir, "task.toml"), '[task]\nname = "fix-git"\n');
  await writeFile(join(dir, "instruction.md"), "Fix git.\n");
  await writeFile(join(dir, "environment", "Dockerfile"), "FROM node:24-bookworm-slim\n");
  await writeFile(join(dir, "environment", "setup.sh"), "#!/bin/bash\nexit 0\n");
  await writeFile(join(dir, "tests", "test.sh"), "#!/bin/bash\nexit 0\n");

  const task = await loadTask(dir);
  assert.equal(task.environment.setupScript, undefined);
  assert.equal(task.environment.subjectEve, undefined);
  assert.equal(task.verifier.sharedGraders, undefined);
});
