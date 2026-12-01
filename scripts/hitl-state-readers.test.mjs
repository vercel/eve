import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { HUMAN_INPUT_DIR, lineRules } from "./guard-invariants.mjs";

test("rule 50 keeps requests storage private with only the save and migration exceptions", async () => {
  const source = await readFile(new URL("./guard-invariants.mjs", import.meta.url), "utf8");
  // The retired HITL accessor scanner stays gone; rule 52 now guards tracing imports.
  for (const retired of [
    "hitlStateAccessors",
    "hitl-state-readers.mjs",
    "HitlStateAccessorsByFile",
  ])
    assert.ok(!source.includes(retired), retired);

  const rule = lineRules({}).filter((candidate) => candidate.id === 50);
  assert.equal(rule.length, 1);
  const [requests] = rule;
  assert.ok(requests.files?.("packages/eve/src/execution/new-step.ts"));
  assert.ok(!requests.files?.("apps/fixtures/weather-agent/agent/tools.ts"));
  assert.ok(requests.exclude?.("packages/eve/src/harness/hitl/commit.ts"));
  assert.ok(requests.exclude?.("packages/eve/src/internal/testing/app-harness.ts"));
  assert.ok(requests.exclude?.("packages/eve/src/harness/step.test.ts"));

  const matches = (line, file) => {
    if (!requests.files?.(file)) return false;
    if (requests.exclude?.(file) === true) return false;
    if (requests.allow?.(line, file) === true) return false;
    return /** @type {RegExp} */ (requests.pattern).test(line);
  };
  for (const file of [
    "packages/eve/src/execution/new-step.ts",
    "packages/eve/src/harness/other.ts",
  ]) {
    assert.ok(matches('import { writeHitlState as save } from "#harness/hitl/requests.js";', file));
    assert.ok(matches('import { readHitlState } from "../hitl/requests.js";', file));
    assert.ok(!matches('import { readHitlState } from "#harness/hitl/index.js";', file));
    assert.ok(!matches('import { holdsHitlRequests } from "#harness/hitl/view.js";', file));
    assert.ok(!matches('import { z } from "#harness/hitl/approval-prompt.js";', file));
  }
  for (const file of [
    "packages/eve/src/harness/session-machine/commit.ts",
    "packages/eve/src/execution/session/checkpoint-migrations.ts",
  ])
    assert.ok(!matches('import * as requests from "#harness/hitl/requests.js";', file));

  assert.equal(HUMAN_INPUT_DIR, "packages/eve/src/harness/hitl/");
});
