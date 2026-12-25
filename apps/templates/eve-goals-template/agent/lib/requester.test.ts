import assert from "node:assert/strict";
import { test } from "node:test";
import { formatRequester, parseRequester } from "./requester.ts";

test("a requester round-trips", () => {
  const requester = { teamId: "T0123", channelId: "D0456", threadTs: "1796774113.202099" };
  assert.deepEqual(parseRequester(formatRequester(requester)), requester);
});

test("anything else is refused", () => {
  assert.equal(parseRequester("slack:T0123/D0456"), null);
  assert.equal(parseRequester("https://example.com"), null);
  assert.equal(parseRequester("slack:T0123/X0456/1796774113.202099"), null);
});
