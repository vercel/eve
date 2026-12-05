import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { loadTask, mcpServiceHosts } from "./task.ts";

const root = await mkdtemp(join(tmpdir(), "eve-bench-task-"));
after(() => rm(root, { recursive: true, force: true }));

const TASK_TOML = `schema_version = "1.1"
artifacts = []

[task]
name = "terminal-bench/adaptive-rejection-sampler"
keywords = ["applied-statistics", "simulation"]
[[task.authors]]
name = "Fixture Author"
email = "author@example.invalid"

[agent]
timeout_sec = 1.234

[verifier]
timeout_sec = 2.789

[environment]
build_timeout_sec = 3.456
docker_image = "alexgshaw/adaptive-rejection-sampler:20251031"
cpus = 1.5
memory_mb = 2048
allow_internet = true
mcp_servers = []

[verifier.env]

[environment.env]
`;

async function writeTask(dir: string, toml = TASK_TOML): Promise<void> {
  await mkdir(join(dir, "tests"), { recursive: true });
  await writeFile(join(dir, "task.toml"), toml);
  await writeFile(join(dir, "instruction.md"), "Solve the task.\n");
  await writeFile(join(dir, "tests", "test.sh"), "#!/bin/sh\n");
}

test("loads Terminal-Bench task fields and converts timeout seconds to milliseconds", async () => {
  const dir = join(root, "complete");
  await writeTask(dir);

  const task = await loadTask(dir);

  assert.equal(task.name, "adaptive-rejection-sampler");
  assert.equal(task.dir, dir);
  assert.equal(task.instruction, "Solve the task.\n");
  assert.equal(task.agentTimeoutMs, 1234);
  assert.equal(task.verifierTimeoutMs, 2789);
  assert.equal(task.buildTimeoutMs, 3456);
  assert.equal(task.environment.dockerImage, "alexgshaw/adaptive-rejection-sampler:20251031");
  assert.equal(task.environment.cpus, 1.5);
  assert.equal(task.environment.memoryMb, 2048);
  assert.equal(task.environment.allowInternet, true);
});

test('converts older-schema memory = "2G" to 2048 MB', async () => {
  const dir = join(root, "memory-2g");
  await writeTask(dir, TASK_TOML.replace("memory_mb = 2048", 'memory = "2G"'));

  const task = await loadTask(dir);

  assert.equal(task.environment.memoryMb, 2048);
});

test('converts older-schema memory = "512M" to 512 MB', async () => {
  const dir = join(root, "memory-512m");
  await writeTask(dir, TASK_TOML.replace("memory_mb = 2048", 'memory = "512M"'));

  const task = await loadTask(dir);

  assert.equal(task.environment.memoryMb, 512);
});

test("prefers memory_mb when both memory fields are present", async () => {
  const dir = join(root, "memory-precedence");
  await writeTask(dir, TASK_TOML.replace("memory_mb = 2048", 'memory_mb = 768\nmemory = "2G"'));

  const task = await loadTask(dir);

  assert.equal(task.environment.memoryMb, 768);
});

test("uses 15-minute defaults when agent and verifier timeouts are missing", async () => {
  const dir = join(root, "default-timeouts");
  const toml = TASK_TOML.replace("[agent]\ntimeout_sec = 1.234\n\n", "").replace(
    "[verifier]\ntimeout_sec = 2.789\n\n",
    "",
  );
  await writeTask(dir, toml);

  const task = await loadTask(dir);

  assert.equal(task.agentTimeoutMs, 900_000);
  assert.equal(task.verifierTimeoutMs, 900_000);
});

test("allows internet when allow_internet is absent", async () => {
  const dir = join(root, "internet-default");
  await writeTask(dir, TASK_TOML.replace("allow_internet = true\n", ""));

  const task = await loadTask(dir);

  assert.equal(task.environment.allowInternet, true);
});

test("loads [environment.env] literally, without host expansion", async () => {
  const dir = join(root, "environment-env");
  process.env.EVE_BENCH_TASK_TEST_SECRET = "host-value";
  await writeTask(
    dir,
    `${TASK_TOML}GIT_AUTHOR_NAME = "eve-bench"\nFROM_HOST = "\${EVE_BENCH_TASK_TEST_SECRET}"\n`,
  );

  const task = await loadTask(dir);

  assert.deepEqual(task.environment.env, {
    GIT_AUTHOR_NAME: "eve-bench",
    FROM_HOST: "${EVE_BENCH_TASK_TEST_SECRET}",
  });
  delete process.env.EVE_BENCH_TASK_TEST_SECRET;
});

test("disallows internet when allow_internet is false", async () => {
  const dir = join(root, "internet-false");
  await writeTask(dir, TASK_TOML.replace("allow_internet = true", "allow_internet = false"));

  const task = await loadTask(dir);

  assert.equal(task.environment.allowInternet, false);
});

test("rejects a task with neither docker_image nor environment/Dockerfile", async () => {
  const dir = join(root, "missing-image");
  await writeTask(
    dir,
    TASK_TOML.replace('docker_image = "alexgshaw/adaptive-rejection-sampler:20251031"\n', ""),
  );

  await assert.rejects(loadTask(dir), { code: "ENOENT" });
});

test("loads environment/Dockerfile when docker_image is absent", async () => {
  const dir = join(root, "dockerfile");
  await writeTask(
    dir,
    TASK_TOML.replace('docker_image = "alexgshaw/adaptive-rejection-sampler:20251031"\n', ""),
  );
  await mkdir(join(dir, "environment"));
  await writeFile(join(dir, "environment", "Dockerfile"), "FROM scratch\n");

  const task = await loadTask(dir);

  assert.equal(task.environment.dockerImage, undefined);
  assert.equal(task.environment.dockerfileDir, join(dir, "environment"));
});

test("loads Harbor 1.4 compose, MCP, verifier env, and artifact fields", async () => {
  const dir = join(root, "harbor-1.4");
  const previousToken = process.env.P2_TASK_TOKEN;
  process.env.P2_TASK_TOKEN = "host-secret";
  await writeTask(
    dir,
    `schema_version = "1.4"
artifacts = [
  { source = "/logs/calls.jsonl", destination = "fixture/calls.jsonl", service = "d0-fixture" },
]

[task]
name = "d0/active-pro-by-country"

[verifier]
timeout_sec = 60.0

[verifier.env]
TOKEN = "\${P2_TASK_TOKEN}"
OPTION = "\${P2_TASK_MISSING:-fallback}"

[agent]
timeout_sec = 1200.0

[environment]
network_mode = "public"
build_timeout_sec = 600.0
cpus = 1
memory_mb = 2048

[[environment.mcp_servers]]
name = "d0-fixture"
transport = "streamable-http"
url = "http://d0-fixture:8000/mcp"
args = ["--verbose"]
`,
  );
  await mkdir(join(dir, "environment"));
  await writeFile(join(dir, "environment", "Dockerfile"), "FROM node:22-bookworm-slim\n");
  await writeFile(join(dir, "environment", "docker-compose.yaml"), "services:\n  main: {}\n");

  try {
    const task = await loadTask(dir);
    assert.equal(task.schemaVersion, "1.4");
    assert.equal(task.environment.composeFile, join(dir, "environment", "docker-compose.yaml"));
    assert.equal(task.environment.networkMode, "public");
    assert.deepEqual(task.mcpServers, [
      {
        name: "d0-fixture",
        transport: "streamable-http",
        url: "http://d0-fixture:8000/mcp",
        args: ["--verbose"],
      },
    ]);
    assert.deepEqual(task.verifierEnv, { TOKEN: "host-secret", OPTION: "fallback" });
    assert.deepEqual(task.artifacts, [
      { source: "/logs/calls.jsonl", destination: "fixture/calls.jsonl", service: "d0-fixture" },
    ]);
  } finally {
    if (previousToken === undefined) delete process.env.P2_TASK_TOKEN;
    else process.env.P2_TASK_TOKEN = previousToken;
  }
});

test("rejects a task missing tests/test.sh", async () => {
  const dir = join(root, "missing-test");
  await writeTask(dir);
  await rm(join(dir, "tests", "test.sh"));

  await assert.rejects(loadTask(dir), { code: "ENOENT" });
});

const verifierToml = (keys: string, tail = "") =>
  `${TASK_TOML.replace("[verifier]\ntimeout_sec = 2.789\n", `[verifier]\ntimeout_sec = 2.789\n${keys}`)}${tail}`;

test("verifiers are shared unless [verifier.environment] or environment_mode asks for a separate container", async () => {
  const shared = join(root, "verifier-shared");
  await writeTask(shared);
  assert.deepEqual((await loadTask(shared)).verifier, { mode: "shared", collect: [] });

  const own = join(root, "verifier-own-environment");
  await writeTask(
    own,
    verifierToml(
      'network_mode = "no-network"\n',
      "\n[verifier.environment]\ncpus = 2\nmemory_mb = 8192\n",
    ),
  );
  await writeFile(join(own, "tests", "Dockerfile"), "FROM scratch\n");
  assert.deepEqual((await loadTask(own)).verifier.environment, {
    dockerfileDir: join(own, "tests"),
    cpus: 2,
    memoryMb: 8192,
    network: false,
  });

  const copy = join(root, "verifier-copied-environment");
  await writeTask(copy, verifierToml('environment_mode = "separate"\n'));
  const copied = await loadTask(copy);
  assert.equal(copied.verifier.mode, "separate");
  assert.deepEqual(copied.verifier.environment, {
    dockerImage: "alexgshaw/adaptive-rejection-sampler:20251031",
    dockerfileDir: join(copy, "tests"),
    cpus: 1.5,
    memoryMb: 2048,
    network: true,
  });
});

test("separate verifier declarations that cannot run as written are rejected", async () => {
  const cases: [string, string, RegExp][] = [
    [
      verifierToml('environment_mode = "shared"\n', "\n[verifier.environment]\ncpus = 2\n"),
      "conflict",
      /requires verifier\.environment_mode = "separate"/u,
    ],
    [verifierToml('environment_mode = "remote"\n'), "mode", /must be "shared" or "separate"/u],
    [
      verifierToml(
        'network_mode = "allowlist"\n',
        '\n[verifier.environment]\ndocker_image = "x"\n',
      ),
      "allowlist",
      /allowlist.*not supported/u,
    ],
    [
      verifierToml("", '\n[[verifier.collect]]\ncommand = "true"\nservice = "db"\n'),
      "service",
      /service "db" is not supported/u,
    ],
  ];
  for (const [toml, name, message] of cases) {
    const dir = join(root, `verifier-reject-${name}`);
    await writeTask(dir, toml);
    await assert.rejects(loadTask(dir), { message });
  }
  const noDockerfile = join(root, "verifier-reject-dockerfile");
  await writeTask(noDockerfile, verifierToml("", "\n[verifier.environment]\ncpus = 2\n"));
  await assert.rejects(loadTask(noDockerfile), { code: "ENOENT" });
});

test("collect hooks default to 60 seconds and string artifacts mirror their container path", async () => {
  const dir = join(root, "verifier-collect-artifacts");
  await writeTask(
    dir,
    verifierToml(
      "",
      '\n[[verifier.collect]]\ncommand = "git diff > /logs/artifacts/model.patch"\n\n[[verifier.collect]]\ncommand = "true"\ntimeout_sec = 5\n',
    ).replace(
      "artifacts = []",
      'artifacts = ["/logs/artifacts/model.patch", { source = "/app/out", destination = "out" }]',
    ),
  );
  const task = await loadTask(dir);
  assert.deepEqual(task.verifier.collect, [
    { command: "git diff > /logs/artifacts/model.patch", timeoutMs: 60_000 },
    { command: "true", timeoutMs: 5_000 },
  ]);
  assert.deepEqual(task.artifacts, [
    { source: "/logs/artifacts/model.patch", destination: "logs/artifacts/model.patch" },
    { source: "/app/out", destination: "out" },
  ]);

  const relative = join(root, "verifier-relative-artifact");
  await writeTask(relative, TASK_TOML.replace("artifacts = []", 'artifacts = ["logs/../etc"]'));
  await assert.rejects(loadTask(relative), { message: /must be an absolute path/u });
});

test("MCP servers that share one compose service resolve to that service once", () => {
  const server = (name: string, url: string) => ({
    name,
    transport: "streamable-http",
    url,
    args: [],
  });
  assert.deepEqual(
    mcpServiceHosts([
      server("snowflake", "http://loca:8000/mcp"),
      server("email", "http://loca:8001/mcp"),
      server("calendar", "http://calendar:8000/mcp"),
    ]),
    ["loca", "calendar"],
  );
});
