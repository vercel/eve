// End-to-end smoke test: drives the example server's routes against a real
// @workflow/world-local World with the zero-API-key mock model.
//
//   node examples/world-actor/smoke.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "eve-world-actor-smoke-"));
process.env.EVE_WORLD_DATA_DIR = dataDir;
delete process.env.EVE_EXAMPLE_MODEL;

const { handle } = await import("./server.ts");
const { runtime, world } = await import("./runtime.ts");

const post = (path, body) =>
  handle(
    new Request(`http://localhost${path}`, {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
  );

async function chat(sessionId, message) {
  const started = Date.now();
  const response = await post("/api/chat", { message, sessionId });
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const events = [];
  let firstEventMs;
  const text = await response.text();
  for (const block of text.split("\n\n")) {
    const event = /^event: (.+)$/m.exec(block)?.[1];
    const data = /^data: (.+)$/m.exec(block)?.[1];
    if (event === undefined || data === undefined) continue;
    firstEventMs ??= Date.now() - started;
    events.push({ data: JSON.parse(data), type: event });
  }
  const last = events.at(-1);
  const parts = new Map(
    events
      .filter((event) => event.type === "content.completed" && event.data.kind === "text")
      .map((event) => [event.data.partId, event.data.value]),
  );
  return {
    events,
    firstEventMs,
    ms: Date.now() - started,
    reply:
      last?.type === "turn.settled"
        ? (last.data.reply ?? []).map((partId) => parts.get(partId) ?? "").join("")
        : undefined,
    awaiting:
      last?.type === "interaction.opened"
        ? [{ interactionId: last.data.interactionId }]
        : last?.type === "turn.paused"
          ? last.data.awaiting
          : undefined,
  };
}

const sessionId = `smoke-${crypto.randomUUID().slice(0, 8)}`;
const rows = [];
const check = (step, result, detail) => {
  rows.push({ step, ms: result.ms, detail });
  console.log(`ok  ${step.padEnd(28)} ${String(result.ms).padStart(5)} ms  ${detail}`);
};

try {
  const hello = await chat(sessionId, "Hello there");
  assert.equal(hello.reply, "You said: Hello there");
  assert.ok(
    hello.events.some((event) => event.type === "content.delta"),
    "streams content.delta",
  );
  check("chat (SSE, detached)", hello, JSON.stringify(hello.reply));

  const first = await chat(sessionId, "remember the launch is Friday");
  assert.match(first.reply, /1 note\(s\): the launch is Friday/);
  const second = await chat(sessionId, "remember Bob owns QA");
  assert.match(second.reply, /2 note\(s\): the launch is Friday; Bob owns QA/);
  check("defineState + inline tool", second, JSON.stringify(second.reply));

  const paused = await chat(sessionId, "ship staging");
  assert.equal(paused.reply, undefined);
  assert.equal(paused.awaiting?.length, 1, "pauses on one approval");
  check("approval pause", paused, `awaiting ${paused.awaiting[0].interactionId}`);
  const approvedAt = Date.now();
  const approved = await (
    await post("/api/answer", {
      interactionId: paused.awaiting[0].interactionId,
      optionId: "approve",
      sessionId,
    })
  ).json();
  assert.equal(approved.output, "Shipped staging.");
  check("approval resume", { ms: Date.now() - approvedAt }, JSON.stringify(approved.output));

  const nap = await chat(sessionId, "nap for a moment");
  assert.equal(nap.reply, "Back after a durable 1500 ms nap.");
  assert.ok(nap.ms >= 1_000, "the turn waited for the queue alarm");
  check("ctx.sleep() queue wake", nap, JSON.stringify(nap.reply));

  const research = await chat(sessionId, "ask the researcher about eve");
  assert.equal(
    research.reply,
    "The researcher says: eve runs durable sessions natively on Workflow Worlds.",
  );
  check("subagent delegation", research, JSON.stringify(research.reply));

  const history = await runtime.session(sessionId).history();
  console.log(
    `\nall ${rows.length} checks passed; ${history.length} messages in session ${sessionId}`,
  );
} finally {
  await runtime.close();
  await world.close?.();
  rmSync(dataDir, { force: true, recursive: true });
}
