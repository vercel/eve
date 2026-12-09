import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  datasetDir,
  datasetTaskNames,
  readCohort,
  readDatasetLock,
  syncDataset,
  taskDirs,
  type DatasetLock,
} from "./dataset.ts";

const root = await mkdtemp(join(tmpdir(), "eve-bench-dataset-"));
after(() => rm(root, { recursive: true, force: true }));

const SOURCES = {
  git: {
    category: "terminal",
    kind: "git",
    url: "https://example.test/tasks.git",
    commit: "0123456789012345678901234567890123456789",
    tasks: ["task-a"],
  },
  path: {
    category: "data-analysis",
    kind: "path",
    dir: "fixtures/tasks",
    tasks: ["task-a"],
  },
} as const;

async function writeJson(name: string, value: unknown): Promise<string> {
  const path = join(root, name);
  await writeFile(path, JSON.stringify(value));
  return path;
}

function lock(source: object): object {
  return { name: "example", version: "v1", sources: [source] };
}

for (const kind of ["git", "path"] as const) {
  test(`parses a valid ${kind} source`, async () => {
    const value = lock(SOURCES[kind]);
    assert.deepEqual(await readDatasetLock(await writeJson(`valid-${kind}.json`, value)), value);
  });
}

for (const field of ["name", "version"] as const) {
  test(`rejects a dataset lock missing ${field}`, async () => {
    const value: Record<string, unknown> = { ...lock(SOURCES.path) };
    delete value[field];
    const path = await writeJson(`missing-${field}.json`, value);
    await assert.rejects(readDatasetLock(path), { message: `${path}: missing "${field}"` });
  });
}

test("rejects a lock without sources", async () => {
  const path = await writeJson("missing-sources.json", { name: "example", version: "v1" });
  await assert.rejects(readDatasetLock(path), {
    message: `${path}: "sources" must be a non-empty array`,
  });
});

for (const [kind, fields] of [
  ["git", ["url", "commit"]],
  ["path", ["dir"]],
] as const) {
  for (const field of fields) {
    test(`rejects a ${kind} source missing ${field}`, async () => {
      const source: Record<string, unknown> = { ...SOURCES[kind] };
      delete source[field];
      const path = await writeJson(`missing-${kind}-${field}.json`, lock(source));
      await assert.rejects(readDatasetLock(path), {
        message: `${path}: sources[0]: missing "${field}"`,
      });
    });
  }
}

test("rejects dataset generators", async () => {
  const path = await writeJson(
    "generator.json",
    lock({ ...SOURCES.path, generator: "build-dataset.mjs" }),
  );
  await assert.rejects(readDatasetLock(path), {
    message: `${path}: sources[0]: "generator" is unsupported; embed task packages in the dataset`,
  });
});

test("rejects an unknown source kind", async () => {
  const path = await writeJson(
    "unknown-kind.json",
    lock({ category: "terminal", kind: "archive", tasks: ["task-a"] }),
  );
  await assert.rejects(readDatasetLock(path), {
    message: `${path}: sources[0]: unknown source kind "archive"`,
  });
});

test("rejects empty source tasks and duplicate task names", async () => {
  const emptyPath = await writeJson("empty-tasks.json", lock({ ...SOURCES.path, tasks: [] }));
  await assert.rejects(readDatasetLock(emptyPath), {
    message: `${emptyPath}: sources[0]: "tasks" must be a non-empty array`,
  });
  const duplicatePath = await writeJson("duplicate-tasks.json", {
    name: "example",
    version: "v1",
    sources: [SOURCES.path, { ...SOURCES.path, category: "other" }],
  });
  await assert.rejects(readDatasetLock(duplicatePath), {
    message: `${duplicatePath}: duplicate task "task-a"`,
  });
});

test("validates correction fields", async () => {
  const path = await writeJson(
    "bad-correction.json",
    lock({
      ...SOURCES.path,
      corrections: [{ task: "task-a", files: { "tests/test.py": { replacement: "fixed.py" } } }],
    }),
  );
  await assert.rejects(readDatasetLock(path), {
    message: `${path}: sources[0].corrections[0].files["tests/test.py"]: missing "sourceSha256"`,
  });
});

test("rejects invalid cohorts", async () => {
  const missing = await writeJson("missing-cohort-dataset.json", { tasks: ["task-a"] });
  await assert.rejects(readCohort(missing), { message: `${missing}: missing "dataset"` });
  const empty = await writeJson("empty-cohort-tasks.json", { dataset: "example", tasks: [] });
  await assert.rejects(readCohort(empty), {
    message: `${empty}: "tasks" must be a non-empty array`,
  });
});

test("builds the versioned dataset directory path", () => {
  const value = lock(SOURCES.path) as DatasetLock;
  assert.equal(datasetDir(root, value), join(root, "example-v1"));
});

test("resolves path tasks and propagates categories", async () => {
  const repo = join(root, "path-repo");
  await mkdir(join(repo, "fixtures/tasks/task-a"), { recursive: true });
  await writeFile(join(repo, "fixtures/tasks/task-a/task.toml"), "");
  const value = lock(SOURCES.path) as DatasetLock;
  await syncDataset(join(root, "generated-path"), value, { repoRoot: repo });

  assert.deepEqual(await taskDirs(value, ["task-a"]), [
    {
      name: "task-a",
      dir: join(repo, "fixtures/tasks/task-a"),
      category: "data-analysis",
    },
  ]);
});

test("path sources require embedded task packages", async () => {
  const value = lock(SOURCES.path) as DatasetLock;
  await assert.rejects(
    syncDataset(join(root, "generated-missing-path"), value, {
      repoRoot: join(root, "missing-path-repo"),
    }),
    { code: "ENOENT" },
  );
});

test("a git task below the repository root is named by its directory", async () => {
  const repo = join(root, "nested-git-repo");
  await mkdir(join(repo, "tasks/task-a/tests"), { recursive: true });
  await writeFile(join(repo, "tasks/task-a/task.toml"), "");
  await writeFile(join(repo, "tasks/task-a/tests/test.sh"), "exit 0\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("add", ".");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    "tasks",
  );
  const value: DatasetLock = {
    name: "nested",
    version: "v1",
    sources: [
      {
        category: "swe",
        kind: "git",
        url: `file://${repo}`,
        commit: git("rev-parse", "HEAD"),
        tasks: ["tasks/task-a"],
      },
    ],
  };

  await syncDataset(join(root, "generated-nested"), value);
  const [resolved] = await taskDirs(value, ["task-a"]);

  assert.equal(resolved!.name, "task-a");
  assert.deepEqual(datasetTaskNames(value), ["task-a"]);
  assert.equal(await readFile(join(resolved!.dir, "tests/test.sh"), "utf8"), "exit 0\n");

  const collidingPath = await writeJson(
    "colliding-git-tasks.json",
    lock({ ...SOURCES.git, tasks: ["a/task-a", "b/task-a"] }),
  );
  await assert.rejects(readDatasetLock(collidingPath), {
    message: `${collidingPath}: duplicate task "task-a"`,
  });
});

test("matching corrections replace files without modifying the source", async () => {
  const repo = join(root, "correction-repo");
  const original = "original verifier\n";
  const replacement = "corrected verifier\n";
  await mkdir(join(repo, "tasks/task-a/tests"), { recursive: true });
  await mkdir(join(repo, "replacements"), { recursive: true });
  await writeFile(join(repo, "tasks/task-a/task.toml"), "");
  await writeFile(join(repo, "tasks/task-a/tests/test.py"), original);
  await writeFile(join(repo, "replacements/test.py"), replacement);
  const value: DatasetLock = {
    name: "corrected",
    version: "v1",
    sources: [
      {
        category: "terminal",
        kind: "path",
        dir: "tasks",
        tasks: ["task-a"],
        corrections: [
          {
            task: "task-a",
            files: {
              "tests/test.py": {
                sourceSha256: createHash("sha256").update(original).digest("hex"),
                replacement: "replacements/test.py",
              },
            },
          },
        ],
      },
    ],
  };
  const generated = join(root, "generated-correction");
  const synced = await syncDataset(generated, value, { repoRoot: repo });
  const [resolved] = await taskDirs(value, ["task-a"]);

  assert.equal(await readFile(join(resolved!.dir, "tests/test.py"), "utf8"), replacement);
  assert.equal(await readFile(join(repo, "tasks/task-a/tests/test.py"), "utf8"), original);
  const provenance = JSON.parse(await readFile(join(synced, "resolved.json"), "utf8")) as {
    corrections: unknown[];
  };
  assert.equal(provenance.corrections.length, 1);
});

test("a correction sha mismatch fails loudly and leaves the source untouched", async () => {
  const repo = join(root, "mismatch-repo");
  await mkdir(join(repo, "tasks/task-a/tests"), { recursive: true });
  await writeFile(join(repo, "tasks/task-a/task.toml"), "");
  await writeFile(join(repo, "tasks/task-a/tests/test.py"), "upstream\n");
  await writeFile(join(repo, "replacement.py"), "replacement\n");
  const value: DatasetLock = {
    name: "mismatch",
    version: "v1",
    sources: [
      {
        category: "terminal",
        kind: "path",
        dir: "tasks",
        tasks: ["task-a"],
        corrections: [
          {
            task: "task-a",
            files: {
              "tests/test.py": {
                sourceSha256: "0".repeat(64),
                replacement: "replacement.py",
              },
            },
          },
        ],
      },
    ],
  };

  await assert.rejects(syncDataset(join(root, "generated-mismatch"), value, { repoRoot: repo }), {
    message: /Unexpected source sha256 for task-a\/tests\/test\.py/u,
  });
  assert.equal(await readFile(join(repo, "tasks/task-a/tests/test.py"), "utf8"), "upstream\n");
});

test("the compatibility resolver rejects task directories without task.toml", async () => {
  const dir = join(root, "tasks-missing-toml");
  await mkdir(join(dir, "missing"), { recursive: true });
  await assert.rejects(taskDirs(dir, ["missing"]), { code: "ENOENT" });
});
