import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { promisify } from "node:util";

const binaries = {
  ex: resolve(import.meta.dirname, "../../dist/scriptc/ex"),
  fx: resolve(import.meta.dirname, "../../../fx/zig-out/bin/fx"),
};
const home = mkdtempSync(join(tmpdir(), "ex-compare-"));
const cwd = join(home, "workspace");
const model = "local-model";
const prompt = "Read note.txt";
const contents = "A local test note.";
const reply = "read complete";
const requests = [];
const server = createServer(async (req, res) => {
  const at = performance.now();
  const body = JSON.parse(await text(req));
  requests.push({ at, body });
  const read = body.messages.at(-1).role !== "tool";
  const args = body.stream ? { path: "note.txt" } : {};
  const call = {
    id: "r1",
    type: "function",
    function: { name: "read_file", arguments: JSON.stringify(args) },
  };
  const finish_reason = read ? "tool_calls" : "stop";
  if (body.stream) {
    const delta = read
      ? { tool_calls: [{ index: 0, ...call }] }
      : { role: "assistant", content: reply };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const choice of [
      { delta, finish_reason: null },
      { delta: {}, finish_reason },
    ]) {
      res.write(
        `data: ${JSON.stringify({ id: "local", model, choices: [{ index: 0, ...choice }] })}\n\n`,
      );
    }
    res.end("data: [DONE]\n\n");
  } else {
    const message = read
      ? { role: "assistant", content: null, tool_calls: [call] }
      : { role: "assistant", content: reply };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message, finish_reason }] }));
  }
});

try {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;
  mkdirSync(cwd);
  writeFileSync(join(cwd, "note.txt"), contents);
  mkdirSync(join(home, ".fx"), { mode: 0o700 });
  const local = {
    protocol: "openai-chat-completions",
    base_url: `http://127.0.0.1:${port}/v1`,
    auth: { type: "none" },
    model_metadata: {
      [model]: { context_window: 262144, max_output_tokens: 8192, supports_tool_use: true },
    },
  };
  writeFileSync(
    join(home, ".fx/settings.json"),
    JSON.stringify({
      provider: "local",
      auto_upgrade: false,
      providers: { local },
      models: { local: model },
    }),
    { mode: 0o600 },
  );
  const env = {
    HOME: home,
    PATH: "/usr/bin:/bin",
    NO_COLOR: "1",
    FX_AUTO_UPGRADE: "0",
    FX_SOUND: "0",
    EX_MODEL: model,
    EX_PORT: String(port),
  };
  const results = { ex: [], fx: [] };
  const run = promisify(execFile);
  for (let i = -3; i < 30; i++) {
    for (const name of i % 2 ? ["fx", "ex"] : ["ex", "fx"]) {
      requests.length = 0;
      const args = name === "fx" ? ["--no-save"] : ["--file", "note.txt"];
      const start = performance.now();
      const { stdout } = await run(binaries[name], ["ask", "--json", ...args, prompt], {
        cwd,
        env,
        timeout: 15000,
      });
      const elapsed = performance.now() - start;
      assert.equal(JSON.parse(stdout).output, reply);
      assert.equal(requests.length, 2);
      assert.equal(requests[0].body.model, model);
      assert.ok(requests[1].body.messages.at(-1).content.includes(contents));
      if (i >= 0) results[name].push({ first: requests[0].at - start, total: elapsed });
    }
  }
  for (const [name, samples] of Object.entries(results)) {
    const median = (key) => {
      const values = samples.map((sample) => sample[key]).sort((a, b) => a - b);
      return ((values[14] + values[15]) / 2).toFixed(2);
    };
    console.log(
      `${name}: ${statSync(binaries[name]).size} bytes, ${median("first")} ms to first request, ${median("total")} ms to exit (median of ${samples.length})`,
    );
  }
} finally {
  server.close();
  rmSync(home, { recursive: true, force: true });
}
