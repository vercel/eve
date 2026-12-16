import assert from "node:assert/strict";
import test from "node:test";

import {
  formatModelVersion,
  MODEL_CATALOG_URL,
  modelVersionKey,
  resolveModelVersion,
} from "./model-version.ts";

const catalog = (data: unknown[], status = 200) =>
  (async (url: string | URL | Request) => {
    assert.equal(String(url), MODEL_CATALOG_URL);
    return new Response(JSON.stringify({ data }), { status });
  }) as typeof fetch;

test("a model resolves to its catalog release and knowledge cutoff", async () => {
  const fetchImpl = catalog([
    { id: "google/gemini-3.8-flash", released: 1788307200 },
    { id: "openai/gpt-6-luna", released: 1790035200, knowledge: "2026-05-18" },
  ]);
  assert.deepEqual(await resolveModelVersion("openai/gpt-6-luna", fetchImpl), {
    id: "openai/gpt-6-luna",
    released: "2026-09-22",
    knowledge: "2026-05-18",
  });
  assert.deepEqual(await resolveModelVersion("google/gemini-3.8-flash", fetchImpl), {
    id: "google/gemini-3.8-flash",
    released: "2026-09-02",
  });
});

test("a run cannot start without a recorded model version", async () => {
  await assert.rejects(
    resolveModelVersion("acme/unknown", catalog([])),
    /acme\/unknown is not in the AI Gateway model catalog/u,
  );
  await assert.rejects(
    resolveModelVersion("acme/model", catalog([{ id: "acme/model" }])),
    /no release date for acme\/model/u,
  );
  await assert.rejects(resolveModelVersion("acme/model", catalog([], 503)), /returned HTTP 503/u);
});

test("the same ID at another release is a different model", () => {
  const luna = { id: "openai/gpt-6-luna", released: "2026-09-22", knowledge: "2026-05-18" };
  assert.equal(modelVersionKey(luna), modelVersionKey({ ...luna }));
  assert.notEqual(modelVersionKey(luna), modelVersionKey({ ...luna, released: "2026-11-01" }));
  assert.notEqual(modelVersionKey(luna), modelVersionKey({ ...luna, knowledge: "2026-08-01" }));
  assert.equal(modelVersionKey(undefined), undefined);
  assert.equal(
    formatModelVersion(luna, luna.id),
    "openai/gpt-6-luna (released 2026-09-22, knowledge 2026-05-18)",
  );
  assert.equal(formatModelVersion(undefined, "openai/gpt-6-luna"), "openai/gpt-6-luna");
});
