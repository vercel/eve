import assert from "node:assert/strict";
import { test } from "node:test";

import { EVE_FAMILY, HARNESSES, isEveFamily, isHarnessName } from "./harness-names.ts";

test("known harnesses and eve-family membership", () => {
  assert.ok(isHarnessName("eve"));
  assert.ok(isHarnessName("opencode"));
  assert.equal(isHarnessName("nope"), false);
  assert.deepEqual([...EVE_FAMILY], ["eve"]);
  assert.deepEqual(HARNESSES.filter(isEveFamily), ["eve"]);
  assert.equal(isEveFamily("opencode"), false);
});
