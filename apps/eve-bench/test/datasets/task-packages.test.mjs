import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  datasetTaskNames,
  readDatasetLock,
  syncDataset,
  taskDirs,
} from "../../src/core/dataset.ts";
import { loadTask } from "../../src/core/task.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const text = (path) => readFile(path, "utf8");

async function checkDockerfile(context) {
  const contents = await text(join(context, "Dockerfile"));
  assert.match(contents, /^FROM /mu);
  for (const [, inputs] of contents.matchAll(/^COPY (?!.*--from=)(.+)$/gmu)) {
    const sources = inputs.trim().split(/\s+/u).slice(0, -1);
    await Promise.all(sources.map((file) => access(join(context, file))));
  }
}

for (const [lockName, localFolder] of [
  ["authoring", "authoring"],
  ["swe-lean", "data-o11n"],
]) {
  test(`${localFolder}: all dataset tasks materialize Docker and verifier inputs`, async (t) => {
    const workspace = await mkdtemp(join(tmpdir(), "eve-bench-task-packages-"));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const dataset = await readDatasetLock(join(repo, "datasets", `${lockName}.json`));
    const sources = dataset.sources.filter((source) => source.kind === "path");
    assert.ok(sources.length > 0);
    const lock = { ...dataset, sources };
    const synced = await syncDataset(workspace, lock, { repoRoot: repo });
    for (const dir of await taskDirs(synced, datasetTaskNames(lock))) {
      const task = await loadTask(dir);
      assert.ok(task.instruction.trim());
      await checkDockerfile(task.environment.dockerfileDir);
      const testScript = join(dir, "tests/test.sh");
      execFileSync("bash", ["-n", testScript]);
      const verifierCommand = (await text(testScript))
        .split("\n")
        .find((line) => /\bnode /u.test(line));
      assert.ok(verifierCommand, `${task.name}: has a verifier command`);
      for (const [, root, file] of verifierCommand.matchAll(/\/(tests|graders)\/([\w.-]+)/gu)) {
        await access(join(root === "tests" ? dir : repo, root, file));
      }

      if (task.environment.composeFile) {
        const compose = await text(task.environment.composeFile);
        const project = dirname(task.environment.composeFile);
        const buildContext = compose.match(/^\s+context: (\.\S+)$/mu)?.[1];
        assert.ok(buildContext, `${task.name}: sidecar has a build context`);
        const sidecar = resolve(project, buildContext);
        await checkDockerfile(sidecar);
        if (task.name === "customer-health-dossier") {
          const ciInstall = join(project, "mcp-server");
          for (const manifest of ["package.json", "package-lock.json"]) {
            assert.deepEqual(
              JSON.parse(await text(join(ciInstall, manifest))),
              JSON.parse(await text(join(sidecar, manifest))),
            );
          }
        }
        const fixture = compose.match(/^\s+- (\.\S+):\/app\/fixture\.json:ro$/mu)?.[1];
        assert.ok(fixture, `${task.name}: sidecar mounts the task fixture`);
        JSON.parse(await text(resolve(project, fixture)));
        JSON.parse(await text(join(dir, "tests/oracle.json")));
        const solution = join(dir, "solution/solve.sh");
        execFileSync("bash", ["-n", solution]);
        for (const [, file] of (await text(solution)).matchAll(/\/solution\/([\w.-]+)/gu)) {
          await access(join(dir, "solution", file));
        }
      } else {
        const { setupScript } = task.environment;
        assert.ok(setupScript);
        execFileSync("bash", ["-n", setupScript]);
        await access(join(dir, "../_shared/bootstrap.mjs"));
        await access(join(dir, "../_shared/eve-bin.mjs"));
        const args = await text(join(dirname(setupScript), "setup.args"));
        assert.match(args, /^--(?:scaffolded|empty)\n/u);
        const evalPath = join(dir, "tests/EVAL.ts");
        for (const [, file] of (await text(evalPath)).matchAll(/from "(\.\/support\/[^"\n]+)"/gu)) {
          const support = resolve(dirname(evalPath), file);
          await access(file.endsWith(".ts") ? support : `${support}.ts`);
        }
      }
    }
  });
}

test("sync refreshes edited or moved shared files without changing existing task packages", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "eve-bench-overlay-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const sharedTests = join(workspace, "tasks/_shared/task/tests");
  const task = join(workspace, "tasks/example");
  await mkdir(sharedTests, { recursive: true });
  await mkdir(task, { recursive: true });
  await writeFile(join(task, "task.toml"), '[task]\nname = "example"\n');
  const script = join(sharedTests, "test.sh");
  await writeFile(script, "exit 0\n");
  const lock = {
    name: "shared",
    version: "v1",
    sources: [{ kind: "path", dir: "tasks", tasks: ["example"], category: "fixture" }],
  };
  const sync = async () => {
    const dir = await syncDataset(join(workspace, "generated"), lock, { repoRoot: workspace });
    const [task] = await taskDirs(dir, ["example"]);
    return task;
  };
  const original = await sync();
  await writeFile(script, "exit 1\n");
  const updated = await sync();
  assert.equal(await text(join(original, "tests/test.sh")), "exit 0\n");
  assert.equal(await text(join(updated, "tests/test.sh")), "exit 1\n");

  const helper = "task-helper.mjs";
  const sharedHelper = join(workspace, "tasks/_shared", helper);
  await writeFile(sharedHelper, "export const enabled = true;\n");
  const sharedPackage = await sync();
  await rename(sharedHelper, join(task, helper));
  const taskPackage = await sync();
  assert.equal(
    await text(join(taskPackage, helper)),
    await text(join(sharedPackage, "../_shared", helper)),
  );
});
