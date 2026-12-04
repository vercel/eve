import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  AGENT_BUDGET_ENV,
  agentBudgetEnv,
  agentBudgetMs,
  agentDeadline,
  agentTimeoutFailure,
  msUntilDeadline,
  supervisedExitCode,
  SUPERVISE_MJS,
} from "./agent-deadline.ts";
import { exited, running } from "./test-processes.ts";

test("the budget keeps a tenth of the agent timeout, from 1 s to 30 s, for writing the result", () => {
  assert.equal(agentBudgetMs(900_000), 870_000);
  assert.equal(agentBudgetMs(1_200_000), 1_170_000);
  assert.equal(agentBudgetMs(100_000), 90_000);
  assert.equal(agentBudgetMs(5_000), 4_000);
  assert.equal(agentBudgetMs(3_000), 2_000);
  // A timeout shorter than the minimum margin leaves no budget: the CLI is stopped at once.
  assert.equal(agentBudgetMs(500), 0);
  for (const none of [undefined, 0, -1, Number.NaN]) assert.equal(agentBudgetMs(none), undefined);
  const ctx = {
    model: "openai/gpt-5.4",
    installDir: "/i",
    instructionPath: "/i/x",
    taskWorkdir: "/w",
    logsDir: "/l",
    mcpServers: [],
  };
  assert.deepEqual(agentBudgetEnv({ ...ctx, agentTimeoutMs: 900_000 }), {
    [AGENT_BUDGET_ENV]: "870000",
  });
  assert.deepEqual(agentBudgetEnv(ctx), {});
});

test("the budget env is relative, so the deadline counts on the reader's own clock from when it reads it", () => {
  const budget = agentBudgetEnv({
    model: "m",
    installDir: "/i",
    instructionPath: "/i/x",
    taskWorkdir: "/w",
    logsDir: "/l",
    mcpServers: [],
    agentTimeoutMs: 60_000,
  })[AGENT_BUDGET_ENV];
  // The same env gives the same remaining time whatever the reader's clock reads, skewed or not.
  for (const readerNow of [0, 1_000, 1e12]) {
    assert.equal(agentDeadline(budget, readerNow), readerNow + 54_000);
    assert.equal(msUntilDeadline(agentDeadline(budget, readerNow), readerNow), 54_000);
  }
  assert.equal(msUntilDeadline(5_000, 1_000), 4_000);
  assert.equal(msUntilDeadline(500, 1_000), 0);
  assert.equal(agentDeadline("0", 7), 7);
  assert.equal(msUntilDeadline(undefined, 1_000), undefined);
  for (const none of [undefined, "", "-1", "soon"])
    assert.equal(agentDeadline(none, 1_000), undefined);
});

test("a CLI stopped at its deadline exits 124 even when it exited 0 as it was being stopped", () => {
  assert.equal(supervisedExitCode(true, 0), 124);
  assert.equal(supervisedExitCode(true, null, 9), 124);
  assert.equal(supervisedExitCode(false, 0), 0);
  assert.equal(supervisedExitCode(false, 3), 3);
  assert.equal(supervisedExitCode(false, null, 9), 137);
});

async function supervisor(
  t: TestContext,
): Promise<{ root: string; supervise: string; timeoutPath: string }> {
  const root = await mkdtemp(join(tmpdir(), "agent-deadline-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "supervise.mjs"), SUPERVISE_MJS);
  return {
    root,
    supervise: join(root, "supervise.mjs"),
    timeoutPath: join(root, "agent-timeout.json"),
  };
}

// Stands in for a CLI: starts a tool process (and, like a detached tool, one in its own session), then hangs.
const HANGING_CLI = (pidsPath: string) => `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const hang = ["-e", "setInterval(() => {}, 1000)"];
const tool = spawn(process.execPath, hang, { stdio: "ignore" });
const detached = spawn(process.execPath, hang, { stdio: "ignore", detached: true });
writeFileSync(${JSON.stringify(pidsPath)}, JSON.stringify({ cli: process.pid, tools: [tool.pid, detached.pid] }));
setInterval(() => {}, 1000);
`;

test("supervise.mjs passes the CLI's exit status through and clears a stale timeout file", async (t) => {
  const { supervise, timeoutPath } = await supervisor(t);
  for (const env of [{}, { [AGENT_BUDGET_ENV]: "60000" }]) {
    await writeFile(timeoutPath, "stale");
    const child = spawnSync(
      process.execPath,
      [
        supervise,
        timeoutPath,
        process.execPath,
        "-e",
        "process.stdout.write('out'); process.exit(3)",
      ],
      { encoding: "utf8", env: { PATH: process.env.PATH, ...env } },
    );
    assert.equal(child.status, 3, child.stderr);
    assert.equal(child.stdout, "out");
    assert.equal(existsSync(timeoutPath), false);
  }
});

test(
  "supervise.mjs kills the CLI and its descendants at the deadline and records an agent timeout",
  { timeout: 20_000 },
  async (t) => {
    const { root, supervise, timeoutPath } = await supervisor(t);
    const pidsPath = join(root, "pids.json");
    await writeFile(join(root, "cli.mjs"), HANGING_CLI(pidsPath));
    const started = Date.now();
    const child = spawnSync(
      process.execPath,
      [supervise, timeoutPath, process.execPath, join(root, "cli.mjs")],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH, [AGENT_BUDGET_ENV]: "3000" },
        timeout: 15_000,
      },
    );
    assert.equal(child.status, 124, child.stderr);
    assert.ok(Date.now() - started >= 2_900);
    assert.deepEqual(JSON.parse(await readFile(timeoutPath, "utf8")), agentTimeoutFailure());
    const { cli, tools } = JSON.parse(await readFile(pidsPath, "utf8")) as {
      cli: number;
      tools: number[];
    };
    for (const pid of [cli, ...tools])
      assert.equal(await exited(pid), true, `process ${pid} survived the deadline`);
  },
);

test(
  "the trial's hard kill of the supervisor's process group also kills the CLI",
  { timeout: 20_000 },
  async (t) => {
    const { root, supervise, timeoutPath } = await supervisor(t);
    const pidsPath = join(root, "pids.json");
    await writeFile(join(root, "cli.mjs"), HANGING_CLI(pidsPath));
    // Like the trial's agent step, the supervisor leads a process group; its deadline is far away.
    const wrapper = spawn(
      process.execPath,
      [supervise, timeoutPath, process.execPath, join(root, "cli.mjs")],
      {
        detached: true,
        stdio: "ignore",
        env: { PATH: process.env.PATH, [AGENT_BUDGET_ENV]: "60000" },
      },
    );
    const closed = new Promise((resolve) => wrapper.on("close", resolve));
    let pids: { cli: number; tools: number[] } | undefined;
    t.after(() => {
      for (const target of [-wrapper.pid!, ...(pids ? [pids.cli, ...pids.tools] : [])]) {
        try {
          process.kill(target, "SIGKILL");
        } catch {
          /* Already gone. */
        }
      }
    });
    for (let attempt = 0; attempt < 100 && !existsSync(pidsPath); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    pids = JSON.parse(await readFile(pidsPath, "utf8")) as { cli: number; tools: number[] };
    const { cli, tools } = pids;
    assert.equal(running(cli), true);
    process.kill(-wrapper.pid!, "SIGKILL");
    await closed;
    assert.equal(
      await exited(cli),
      true,
      "the CLI survived the hard kill of its supervisor's group",
    );
    assert.equal(await exited(tools[0]!), true, "a tool in the CLI's group survived the hard kill");
    // A tool that started its own session is outside the group: the deadline kill reaches it, the hard kill cannot.
  },
);
