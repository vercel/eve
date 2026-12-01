import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { verifierIdentities } from "./job.ts";

const files = [
  ["tasks/first/tests/test.sh", "pytest\n"],
  ["tasks/first/tests/nested/contract.json", '{"expected":1}\n'],
  ["tasks/second/tests/test.sh", "pytest\n"],
  ["tasks/second/tests/contract.json", '{"expected":0}\n'],
] as const;

async function fixture(t: TestContext, reverse = false) {
  const root = await mkdtemp(join(tmpdir(), "eve-bench-verifiers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, contents] of reverse ? [...files].reverse() : files) {
    const destination = join(root, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, contents);
  }
  return {
    root,
    tasks: ["first", "second"].map((name) => ({ name, dir: join(root, "tasks", name) })),
  };
}

async function snapshot(root: string): Promise<Record<string, string>> {
  const contents: Record<string, string> = {};
  const visit = async (dir: string) => {
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else contents[path] = (await readFile(join(root, path))).toString("hex");
    }
  };
  await visit("");
  return contents;
}

test("task test changes affect only that task and unrelated runner changes affect neither", async (t) => {
  const f = await fixture(t);
  const before = await verifierIdentities(f.tasks);
  assert.match(before.first!, /^sha256:[a-f0-9]{64}$/u);
  await writeFile(join(f.root, "tasks/first/tests/nested/contract.json"), '{"expected":2}\n');
  const after = await verifierIdentities(f.tasks);
  assert.notEqual(after.first, before.first);
  assert.equal(after.second, before.second);
  await writeFile(join(f.root, "runner.ts"), "export const unrelated = true;\n");
  assert.deepEqual(await verifierIdentities(f.tasks), after);
});

test("verifier identities are deterministic across roots, creation order, and task order without source writes", async (t) => {
  const first = await fixture(t);
  const second = await fixture(t, true);
  const firstBefore = await snapshot(first.root);
  const secondBefore = await snapshot(second.root);
  const expected = await verifierIdentities(first.tasks);
  assert.deepEqual(await verifierIdentities(first.tasks), expected);
  assert.deepEqual(await verifierIdentities([...second.tasks].reverse()), expected);
  assert.deepEqual(await snapshot(first.root), firstBefore);
  assert.deepEqual(await snapshot(second.root), secondBefore);
});

test("test path renames, additions, and deletions contribute to verifier identity", async (t) => {
  const f = await fixture(t);
  const original = await verifierIdentities(f.tasks);
  await rename(
    join(f.root, "tasks/first/tests/nested/contract.json"),
    join(f.root, "tasks/first/tests/nested/other.json"),
  );
  const renamed = await verifierIdentities(f.tasks);
  assert.notEqual(renamed.first, original.first);
  await writeFile(join(f.root, "tasks/first/tests/extra.mjs"), "export const extra = true;\n");
  const added = await verifierIdentities(f.tasks);
  assert.notEqual(added.first, renamed.first);
  await rm(join(f.root, "tasks/first/tests/extra.mjs"));
  assert.deepEqual(await verifierIdentities(f.tasks), renamed);
});

test("missing task tests trees fail closed", async (t) => {
  const f = await fixture(t);
  await rm(join(f.tasks[0]!.dir, "tests"), { recursive: true });
  await assert.rejects(verifierIdentities(f.tasks), { code: "ENOENT" });
});

test("verifier trees reject symbolic links rather than silently omitting grading inputs", async (t) => {
  const f = await fixture(t);
  await symlink(
    join(f.root, "tasks/first/tests/test.sh"),
    join(f.root, "tasks/first/tests/linked.sh"),
  );
  await assert.rejects(verifierIdentities(f.tasks), /unsupported entry/u);
});

test("shared graders, setup scripts, and _shared helpers contribute to verifier identity only when opted in", async (t) => {
  const f = await fixture(t);
  const gradersDir = join(f.root, "graders");
  const sharedDir = join(f.root, "tasks", "_shared");
  const envDir = join(f.tasks[0]!.dir, "environment");
  await mkdir(gradersDir, { recursive: true });
  await mkdir(sharedDir, { recursive: true });
  await mkdir(envDir, { recursive: true });
  await writeFile(join(gradersDir, "authoring-vitest.mjs"), "export const v = 1;\n");
  await writeFile(join(sharedDir, "bootstrap.mjs"), "export const b = 1;\n");
  await writeFile(join(envDir, "setup.sh"), "#!/bin/bash\nexit 0\n");

  const plain = await verifierIdentities(f.tasks, { sharedGradersDir: gradersDir });
  const optedInTasks = [
    {
      ...f.tasks[0]!,
      environment: { dockerfileDir: envDir, setupScript: join(envDir, "setup.sh") },
      verifier: { sharedGraders: true },
    },
    f.tasks[1]!,
  ];
  const initial = await verifierIdentities(optedInTasks, { sharedGradersDir: gradersDir });
  assert.notEqual(initial.first, plain.first);
  assert.equal(initial.second, plain.second);

  await writeFile(join(gradersDir, "authoring-vitest.mjs"), "export const v = 2;\n");
  const afterGrader = await verifierIdentities(optedInTasks, { sharedGradersDir: gradersDir });
  assert.notEqual(afterGrader.first, initial.first);
  assert.equal(afterGrader.second, plain.second);

  await writeFile(join(sharedDir, "bootstrap.mjs"), "export const b = 2;\n");
  const afterShared = await verifierIdentities(optedInTasks, { sharedGradersDir: gradersDir });
  assert.notEqual(afterShared.first, afterGrader.first);
  assert.equal(afterShared.second, plain.second);

  await writeFile(join(envDir, "setup.sh"), "#!/bin/bash\necho changed\n");
  const afterSetup = await verifierIdentities(optedInTasks, { sharedGradersDir: gradersDir });
  assert.notEqual(afterSetup.first, afterShared.first);
  assert.equal(afterSetup.second, plain.second);
});
