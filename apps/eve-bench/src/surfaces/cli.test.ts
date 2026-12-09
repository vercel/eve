import assert from "node:assert/strict";
import test from "node:test";

import { splitSurfaceArgs } from "./cli.ts";

test("splitSurfaceArgs leaves positional arguments intact without surface flags", () => {
  assert.deepEqual(splitSurfaceArgs(["jobs", "start", "--harness", "oracle"]), {
    argv: ["jobs", "start", "--harness", "oracle"],
    wait: false,
    format: "console",
  });
});

test("splitSurfaceArgs extracts --wait only", () => {
  assert.deepEqual(splitSurfaceArgs(["jobs", "start", "--wait", "--job", "fixture"]), {
    argv: ["jobs", "start", "--job", "fixture"],
    wait: true,
    format: "console",
  });
});

test("splitSurfaceArgs extracts --format and its value in the middle", () => {
  assert.deepEqual(
    splitSurfaceArgs(["jobs", "start", "--format", "json", "--task", "fix-git", "--wait"]),
    {
      argv: ["jobs", "start", "--task", "fix-git"],
      wait: true,
      format: "json",
    },
  );
});

test("splitSurfaceArgs supports --format=value", () => {
  assert.deepEqual(splitSurfaceArgs(["jobs", "start", "--format=junit", "--wait"]), {
    argv: ["jobs", "start"],
    wait: true,
    format: "junit",
  });
});
