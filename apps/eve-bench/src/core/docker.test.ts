import assert from "node:assert/strict";
import { test } from "node:test";
import { PassThrough } from "node:stream";
import { finished } from "node:stream/promises";

import {
  composeProjectName,
  createBoundedWritable,
  createComposeOverride,
  effectiveContainerMemoryMb,
  isTransientPullError,
} from "./docker.ts";

const TRUNCATED_LINE = "[eve-bench] log truncated at 64 MiB\n";

test("bounded writable keeps the head and appends one truncation line", async () => {
  const output = new PassThrough();
  const chunks: Buffer[] = [];
  output.on("data", (chunk: Buffer) => chunks.push(chunk));
  const log = createBoundedWritable(output, 5);

  log.write("abc");
  log.write("def");
  log.write("ignored");
  log.end();
  await finished(log);

  assert.equal(Buffer.concat(chunks).toString(), `abcde${TRUNCATED_LINE}`);
});

test("bounded writable does not mark a log within the limit", async () => {
  const output = new PassThrough();
  const chunks: Buffer[] = [];
  output.on("data", (chunk: Buffer) => chunks.push(chunk));
  const log = createBoundedWritable(output, 5);

  log.end("abcde");
  await finished(log);

  assert.equal(Buffer.concat(chunks).toString(), "abcde");
});

test("compose override configures main and labels artifact sidecars", () => {
  const override = JSON.parse(
    createComposeOverride({
      project: "eve-bench-p2-job-task-1",
      composeFile: "/task/environment/docker-compose.yaml",
      overrideFile: "/trial/compose.override.json",
      buildContext: "/task/environment",
      job: "p2-job",
      task: "active-pro-by-country",
      serviceNames: ["d0-fixture"],
      cpus: 1.5,
      memoryMb: 2048,
      allowInternet: true,
      networkMode: "public",
      timeoutMs: 600_000,
    }),
  ) as Record<string, any>;

  assert.deepEqual(override.services.main.build, { context: "/task/environment" });
  assert.deepEqual(override.services.main.command, ["sh", "-c", "sleep infinity"]);
  assert.equal(override.services.main.cpus, 1.5);
  assert.equal(override.services.main.mem_limit, "2048m");
  assert.equal(override.services.main.network_mode, undefined);
  assert.equal(override.services.main.labels["eve-bench.job"], "p2-job");
  assert.deepEqual(override.services["d0-fixture"].labels, override.services.main.labels);
});

test("compose override honors an image and disabled networking", () => {
  const override = JSON.parse(
    createComposeOverride({
      project: "project",
      composeFile: "compose.yaml",
      overrideFile: "override.json",
      image: "example/task:latest",
      buildContext: "environment",
      job: "job",
      task: "task",
      serviceNames: [],
      allowInternet: false,
      networkMode: "public",
      timeoutMs: 1,
    }),
  ) as Record<string, any>;

  assert.equal(override.services.main.image, "example/task:latest");
  assert.equal(override.services.main.build, undefined);
  assert.equal(override.services.main.network_mode, "none");
  assert.equal(composeProjectName("P2 Job", "d0/task", 3), "eve-bench-p2-job-d0-task-3");
});

test("isTransientPullError detects registry rate limits and network flakes but not missing images", () => {
  assert.equal(
    isTransientPullError("docker pull exit 1: error from registry: Data limit exceeded"),
    true,
  );
  assert.equal(
    isTransientPullError(
      "docker pull exit 1: toomanyrequests: You have reached your pull rate limit",
    ),
    true,
  );
  assert.equal(isTransientPullError("docker pull exit 1: net/http: TLS handshake timeout"), true);
  assert.equal(
    isTransientPullError("docker pull exit 1: manifest for example/missing:latest not found"),
    false,
  );
});

test("effectiveContainerMemoryMb clamps container memory to leave host VM headroom", () => {
  const gib = 1024 * 1024 * 1024;
  assert.equal(effectiveContainerMemoryMb(undefined, 8 * gib), undefined);
  assert.equal(effectiveContainerMemoryMb(8192, 16 * gib), 8192);
  assert.equal(effectiveContainerMemoryMb(8192, 8 * gib), 6656);
  assert.equal(effectiveContainerMemoryMb(2048, 8 * gib), 2048);
  assert.equal(effectiveContainerMemoryMb(4096, 1 * gib), 512);
});
