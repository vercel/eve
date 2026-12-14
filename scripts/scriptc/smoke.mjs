import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { text } from "node:stream/consumers";

const ex = resolve(import.meta.dirname, "../../dist/scriptc/ex");
const requests = [];
const server = createServer(async (req, res) => {
  const { messages, tools, model } = JSON.parse(await text(req));
  requests.push({ messages, tools, model, auth: req.headers.authorization, path: req.url });
  const prompt = messages[0].content;
  if (prompt === "unavailable") return res.writeHead(503).end();
  if (prompt === "large") return res.end("x".repeat(1024 * 1024 + 1));
  const useTool = prompt === "loop" || (prompt !== "plain" && messages.length === 1);
  const args = prompt === "redirect" ? '{"path":"other.txt"}' : "{}";
  const message = useTool
    ? {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "r1", type: "function", function: { name: "read_file", arguments: args } },
        ],
      }
    : { role: "assistant", content: messages.at(-1).content };
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({ choices: [{ message, finish_reason: useTool ? "tool_calls" : "stop" }] }),
  );
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
try {
  const invoke = (...args) =>
    promisify(execFile)(ex, args, {
      timeout: 5000,
      env: {
        PATH: "",
        EX_MODEL: "test",
        EX_PORT: String(server.address().port),
        AI_GATEWAY_API_KEY: "must-not-leave-process",
      },
    });
  const run = (...args) => invoke("ask", ...args);
  const plain = await run("plain");
  assert.equal(plain.stdout, "plain\n");
  assert.equal(plain.stderr, "");
  assert.equal(requests[0].tools, undefined);
  const file = resolve(import.meta.dirname, "../../packages/eve-core/package.json");
  const answer = await run("--json", "--file", file, "read");
  const result = JSON.parse(answer.stdout);
  assert.equal(JSON.parse(result.output).name, "@eve/core");
  assert.equal(result.requests, 2);
  assert.equal(requests[1].tools[0].function.name, "read_file");
  assert.equal(requests[2].messages[1].tool_calls[0].id, "r1");
  assert.equal(requests[2].messages[2].tool_call_id, "r1");
  await assert.rejects(run("unauthorized"), { code: 1, stderr: "Tool request not allowed.\n" });
  await assert.rejects(run("unavailable"), {
    code: 1,
    stderr: "Model request failed (HTTP 503).\n",
  });
  const chat = invoke("chat", "--json");
  chat.child.stdin.end("plain\nfollow-up\n");
  const { stdout } = await chat;
  assert.deepEqual(
    stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).output),
    ["plain", "follow-up"],
  );
  assert.deepEqual(requests.at(-1).messages, [
    { role: "user", content: "plain" },
    { role: "assistant", content: "plain" },
    { role: "user", content: "follow-up" },
  ]);
  await assert.rejects(run("--file", file, "redirect"), {
    code: 1,
    stderr: "read_file takes no arguments.\n",
  });
  await assert.rejects(run("large"), { code: 1, stderr: "Model response exceeds 1 MiB.\n" });
  const beforeLoop = requests.length;
  await assert.rejects(run("--file", file, "loop"), {
    code: 1,
    stderr: "Model exceeded 8 requests.\n",
  });
  assert.equal(requests.length - beforeLoop, 8);
  for (const request of requests) {
    assert.equal(request.auth, undefined);
    assert.equal(request.model, "test");
    assert.equal(request.path, "/v1/chat/completions");
  }
  console.log("ex: ask, chat history, file access, HTTP errors, and request limits passed");
} finally {
  server.close();
}
