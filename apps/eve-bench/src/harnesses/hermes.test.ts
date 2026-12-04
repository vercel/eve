import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { AGENT_BUDGET_ENV, agentTimeoutFailure } from "./agent-deadline.ts";
import {
  createHermesHarness,
  HERMES_CONFIG,
  hermesSettings,
  mapHermesModel,
  RESULT_PY,
  RUN_SH,
  SETUP_SH,
  SUPERVISE_PY,
} from "./hermes.ts";
import { exited, running } from "./test-processes.ts";

const python = spawnSync("python3", ["--version"]).status === 0;
const needsPython = { skip: !python && "needs python3" };
const WHEEL = "hermes_agent-0.19.0-py3-none-any.whl";
const LAUNCHER = `import sys; sys.argv[0] = "hermes-eve-bench"; from hermes_cli.main import main; sys.exit(main())`;

async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// Stands in for uv: logs each call with its settings and installs stub binaries into the venv.
const FAKE_UV = `#!/bin/sh
printf 'uv %s|%s|%s|%s\\n' "$*" "\${UV_CACHE_DIR:-}" "\${UV_PYTHON_INSTALL_DIR:-}" "\${UV_PYTHON_PREFERENCE:-}" >>"$TEST_LOG"
case "$1" in
  venv) mkdir -p "$5/bin" && cp "$STUBS/python" "$5/bin/python" ;;
  pip) [ -z "\${TEST_FAIL_INSTALL:-}" ] || exit 3; for name in hermes hermes-acp hermes-agent; do cp "$STUBS/python" "$(dirname "$4")/$name"; done ;;
esac
`;
// Logs its arguments, PATH, and which credentials it can see.
const FAKE_PYTHON = `#!/bin/sh
printf 'python %s|%s|%s\\n' "$*" "$PATH" "\${AI_GATEWAY_API_KEY-unset},\${OPENAI_API_KEY-unset},\${VERCEL_OIDC_TOKEN-unset}" >>"$TEST_LOG"
`;

test("Hermes installs Python and its wheel during setup, removes its console scripts, and the agent step reuses them", async (t) => {
  const root = await tempDir(t, "eve-bench-hermes-");
  const bundle = join(root, "bundle");
  const stubs = join(root, "stubs");
  const logsDir = join(root, "logs");
  const taskWorkdir = join(root, "work");
  const log = join(root, "calls.log");
  await Promise.all([
    mkdir(join(bundle, "arch"), { recursive: true }),
    mkdir(stubs),
    mkdir(taskWorkdir),
  ]);
  await Promise.all([
    writeFile(join(bundle, "setup.sh"), SETUP_SH),
    writeFile(join(bundle, "run.sh"), RUN_SH),
    writeFile(join(bundle, "config.yaml"), "toolsets: []\n"),
    writeFile(join(bundle, WHEEL), ""),
    writeFile(join(bundle, "arch", "uv"), FAKE_UV, { mode: 0o755 }),
    writeFile(join(stubs, "python"), FAKE_PYTHON, { mode: 0o755 }),
    writeFile(join(root, "instruction.md"), "Fix the bug"),
  ]);
  const harness = createHermesHarness();
  const ctx = {
    model: "openai/gpt-5.4",
    installDir: bundle,
    instructionPath: join(root, "instruction.md"),
    taskWorkdir,
    logsDir,
    mcpServers: [],
  };
  assert.equal(harness.setupCommand?.(ctx), `sh ${bundle}/setup.sh`);
  const env = { PATH: "/usr/bin:/bin", STUBS: stubs, TEST_LOG: log };
  const calls = async () => (await readFile(log, "utf8")).trimEnd().split("\n");

  const failing = spawnSync("/bin/sh", [join(bundle, "setup.sh")], {
    cwd: taskWorkdir,
    encoding: "utf8",
    env: { ...env, TEST_FAIL_INSTALL: "1" },
  });
  assert.equal(failing.status, 3, "a failed install fails setup");
  await rm(log);

  const setup = spawnSync("/bin/sh", [join(bundle, "setup.sh")], {
    cwd: taskWorkdir,
    encoding: "utf8",
    env,
  });
  assert.equal(setup.status, 0, setup.stderr);
  const settings = `|${bundle}/uv-cache|${bundle}/python|only-managed`;
  assert.deepEqual(await calls(), [
    `uv venv --no-project --python 3.13 ${bundle}/venv${settings}`,
    `uv pip install --python ${bundle}/venv/bin/python --exclude-newer 2026-09-11T00:00:00Z ${bundle}/${WHEEL}${settings}`,
  ]);
  // Without its console scripts, Hermes finds no `hermes` next to its interpreter to put on the terminal's PATH.
  for (const name of ["hermes", "hermes-acp", "hermes-agent"])
    assert.equal(existsSync(join(bundle, "venv", "bin", name)), false);
  await rm(log);

  const run = spawnSync("/bin/sh", [join(bundle, "run.sh")], {
    cwd: taskWorkdir,
    encoding: "utf8",
    env: {
      ...env,
      ...harness.env(ctx),
      AI_GATEWAY_API_KEY: "fake-test-key",
      VERCEL_OIDC_TOKEN: "fake-oidc",
    },
  });
  assert.equal(run.status, 0, run.stderr);
  // Hermes and its helpers run by absolute path, so the agent's shell keeps the image's PATH, and
  // Hermes sees only the key its provider reads.
  const seen = "|/usr/bin:/bin|unset,fake-test-key,unset";
  const py = `${bundle}/venv/bin/python -I`;
  assert.deepEqual(await calls(), [
    `python -I -c import os, shlex, sys; open(sys.argv[1], "w").write("export PATH=" + shlex.quote(os.environ["PATH"]) + "\\n") ${logsDir}/hermes-home/terminal-path.sh${seen}`,
    `python -I ${bundle}/supervise.py ${logsDir}/agent-timeout.json ${py} -c ${LAUNCHER} -z Fix the bug --provider custom:gateway --model openai/gpt-5.4 --toolsets hermes-cli --usage-file ${logsDir}/usage.json${seen}`,
    `python -I ${bundle}/result.py ${logsDir}/usage.json ${logsDir}/hermes.txt ${logsDir}/hermes.stderr.txt ${logsDir}/transcript.json ${logsDir}/result.json ${taskWorkdir}/answer.json 0 ${logsDir}/agent-timeout.json${seen}`,
  ]);
});

test("records no reasoning level, which the adapter does not pass to Hermes", () => {
  assert.deepEqual(hermesSettings("0.19.0"), {
    version: "0.19.0",
    release: "v2026.7.20",
    pythonVersion: "3.13",
    usageSemantics: 2,
  });
});

test("the terminal tool's login-shell snapshot sources a file that restores the run's PATH", () => {
  assert.match(
    HERMES_CONFIG,
    /^terminal:\n(?: {2}.*\n)* {2}shell_init_files:\n {4}- \$\{HERMES_HOME\}\/terminal-path\.sh\n/m,
  );
});

test("mapHermesModel preserves AI Gateway provider/model ids", () => {
  assert.equal(mapHermesModel("openai/gpt-5.4"), "openai/gpt-5.4");
  assert.equal(mapHermesModel("anthropic/claude-sonnet-4-6"), "anthropic/claude-sonnet-4-6");
  assert.throws(() => mapHermesModel("gpt-5.4"), /provider\/model/u);
  assert.throws(() => mapHermesModel("openai/"), /provider\/model/u);
});

/** Runs the shipped result.py on one Hermes run's outputs. */
async function resultPy(
  t: TestContext,
  input: {
    usage?: object;
    stdout?: string;
    exitCode: number;
    timedOut?: boolean;
    answerIsDirectory?: boolean;
  },
) {
  const root = await tempDir(t, "hermes-result-");
  const path = (name: string) => join(root, name);
  await writeFile(path("result.py"), RESULT_PY);
  if (input.answerIsDirectory) await mkdir(path("answer.json"));
  if (input.usage) await writeFile(path("usage.json"), JSON.stringify(input.usage));
  await writeFile(path("hermes.txt"), input.stdout ?? "");
  await writeFile(path("hermes.stderr.txt"), "");
  if (input.timedOut)
    await writeFile(path("agent-timeout.json"), JSON.stringify(agentTimeoutFailure()));
  const child = spawnSync(
    "python3",
    [
      path("result.py"),
      path("usage.json"),
      path("hermes.txt"),
      path("hermes.stderr.txt"),
      path("transcript.json"),
      path("result.json"),
      path("answer.json"),
      String(input.exitCode),
      path("agent-timeout.json"),
    ],
    { encoding: "utf8" },
  );
  return {
    status: child.status,
    stderr: child.stderr,
    result: JSON.parse(await readFile(path("result.json"), "utf8")),
    answer: input.answerIsDirectory ? undefined : await readFile(path("answer.json"), "utf8"),
  };
}

// Hermes 0.19.0 hermes_cli/oneshot.py _write_usage_file for a priced chat_completions run with caching and reasoning.
const USAGE_REPORT = {
  estimated_cost_usd: 0.031,
  cost_status: "estimated",
  cost_source: "models.dev",
  input_tokens: 1_250,
  output_tokens: 175,
  cache_read_tokens: 400,
  cache_write_tokens: 25,
  reasoning_tokens: 50,
  total_tokens: 1_850,
  api_calls: 3,
  model: "openai/gpt-5.4",
  provider: "custom",
  session_id: "20260927_120000_abcdef",
  completed: true,
  failed: false,
  service_tier: null,
};

test(
  "result.py counts cache reads and writes as input and keeps reasoning inside output",
  needsPython,
  async (t) => {
    const run = await resultPy(t, { usage: USAGE_REPORT, stdout: '{"n":1}\n', exitCode: 0 });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.result, {
      status: "completed",
      exitCode: 0,
      usage: { inputTokens: 1_675, outputTokens: 175, cachedTokens: 400, costUsd: 0.031 },
      reachedModel: true,
    });
    // Hermes' output_tokens are the provider's completion tokens, which include the 50 reasoning tokens.
    assert.equal(
      run.result.usage.inputTokens + run.result.usage.outputTokens,
      USAGE_REPORT.total_tokens,
    );
    assert.equal(run.answer, '{"n":1}');
  },
);

test("result.py records no cost Hermes could not price", needsPython, async (t) => {
  for (const [cost_status, estimated_cost_usd] of [
    ["unknown", 0],
    ["included", 0],
    [null, null],
    [undefined, undefined],
  ] as const) {
    const run = await resultPy(t, {
      usage: { ...USAGE_REPORT, cost_status, estimated_cost_usd },
      exitCode: 0,
    });
    assert.deepEqual(run.result.usage, {
      inputTokens: 1_675,
      outputTokens: 175,
      cachedTokens: 400,
    });
  }
  assert.equal(
    (
      await resultPy(t, {
        usage: { ...USAGE_REPORT, cost_status: "actual", estimated_cost_usd: 0 },
        exitCode: 0,
      })
    ).result.usage.costUsd,
    0,
  );
});

test(
  "result.py fails a reported failure and claims a model response only from tokens",
  needsPython,
  async (t) => {
    // A rejected first request: Hermes counts the call as it starts, but no tokens came back.
    const rejected = {
      ...USAGE_REPORT,
      estimated_cost_usd: 0,
      cost_status: "unknown",
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      total_tokens: 0,
      api_calls: 1,
      completed: false,
      failed: true,
      failure: "Unauthorized",
    };
    const run = await resultPy(t, { usage: rejected, exitCode: 0 });
    assert.equal(run.status, 1);
    assert.deepEqual(run.result, {
      status: "failed",
      exitCode: 1,
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
    });
    // A failure raised past the agent leaves every count null.
    const nulls = Object.fromEntries(Object.keys(USAGE_REPORT).map((key) => [key, null]));
    assert.deepEqual(
      (await resultPy(t, { usage: { ...nulls, failed: true, failure: "boom" }, exitCode: 1 }))
        .result,
      { status: "failed", exitCode: 1 },
    );
    assert.deepEqual((await resultPy(t, { exitCode: 3 })).result, {
      status: "failed",
      exitCode: 3,
    });
    const stopped = await resultPy(t, { exitCode: 124, timedOut: true });
    assert.deepEqual(stopped.result, {
      status: "failed",
      exitCode: 124,
      failure: agentTimeoutFailure(),
    });
    assert.equal(stopped.answer, "");
  },
);

test(
  "result.py keeps usage and the timeout in result.json when answer.json cannot be written",
  needsPython,
  async (t) => {
    // The agent left a directory where the answer goes.
    const run = await resultPy(t, {
      usage: USAGE_REPORT,
      stdout: '{"n":1}\n',
      exitCode: 124,
      timedOut: true,
      answerIsDirectory: true,
    });
    assert.equal(run.status, 124);
    assert.deepEqual(run.result, {
      status: "failed",
      exitCode: 124,
      usage: { inputTokens: 1_675, outputTokens: 175, cachedTokens: 400, costUsd: 0.031 },
      reachedModel: true,
      failure: agentTimeoutFailure(),
    });
    assert.match(run.stderr, /\[eve-bench\] could not write .*answer\.json/);
  },
);

// Stands in for Hermes under supervise.py: starts a tool process, records pids, then hangs.
const HANGING_CLI = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const tool = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(process.env.PIDS_PATH, JSON.stringify({ cli: process.pid, tool: tool.pid }));
setInterval(() => {}, 1000);
`;

async function supervisePy(t: TestContext) {
  const root = await tempDir(t, "hermes-supervise-");
  await writeFile(join(root, "supervise.py"), SUPERVISE_PY);
  await writeFile(join(root, "cli.mjs"), HANGING_CLI);
  return { root, pidsPath: join(root, "pids.json"), timeoutPath: join(root, "agent-timeout.json") };
}

test(
  "supervise.py passes the exit status through and, at the deadline, kills the tree and exits 124",
  { ...needsPython, timeout: 20_000 },
  async (t) => {
    const { root, pidsPath, timeoutPath } = await supervisePy(t);
    await writeFile(timeoutPath, "stale");
    const passed = spawnSync(
      "python3",
      [join(root, "supervise.py"), timeoutPath, process.execPath, "-e", "process.exit(3)"],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH, [AGENT_BUDGET_ENV]: "60000" },
      },
    );
    assert.equal(passed.status, 3, passed.stderr);
    assert.equal(existsSync(timeoutPath), false);

    const started = Date.now();
    const stopped = spawnSync(
      "python3",
      [join(root, "supervise.py"), timeoutPath, process.execPath, join(root, "cli.mjs")],
      {
        encoding: "utf8",
        timeout: 15_000,
        env: { PATH: process.env.PATH, PIDS_PATH: pidsPath, [AGENT_BUDGET_ENV]: "3000" },
      },
    );
    assert.equal(stopped.status, 124, stopped.stderr);
    assert.ok(Date.now() - started >= 2_900);
    assert.deepEqual(JSON.parse(await readFile(timeoutPath, "utf8")), agentTimeoutFailure());
    const { cli, tool } = JSON.parse(await readFile(pidsPath, "utf8")) as {
      cli: number;
      tool: number;
    };
    for (const pid of [cli, tool])
      assert.equal(await exited(pid), true, `process ${pid} survived the deadline`);
  },
);

test(
  "the trial's hard kill of supervise.py's process group also kills Hermes",
  { ...needsPython, timeout: 20_000 },
  async (t) => {
    const { root, pidsPath, timeoutPath } = await supervisePy(t);
    const wrapper = spawn(
      "python3",
      [join(root, "supervise.py"), timeoutPath, process.execPath, join(root, "cli.mjs")],
      {
        detached: true,
        stdio: "ignore",
        env: { PATH: process.env.PATH, PIDS_PATH: pidsPath, [AGENT_BUDGET_ENV]: "60000" },
      },
    );
    const closed = new Promise((resolve) => wrapper.on("close", resolve));
    let pids: { cli: number; tool: number } | undefined;
    t.after(() => {
      for (const target of [-wrapper.pid!, ...(pids ? [pids.cli, pids.tool] : [])]) {
        try {
          process.kill(target, "SIGKILL");
        } catch {
          /* Already gone. */
        }
      }
    });
    for (let attempt = 0; attempt < 100 && !existsSync(pidsPath); attempt++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    pids = JSON.parse(await readFile(pidsPath, "utf8")) as { cli: number; tool: number };
    assert.equal(running(pids.cli), true);
    process.kill(-wrapper.pid!, "SIGKILL");
    await closed;
    assert.equal(
      await exited(pids.cli),
      true,
      "Hermes survived the hard kill of its supervisor's group",
    );
    assert.equal(await exited(pids.tool), true, "a tool in Hermes' group survived the hard kill");
  },
);

// Stands in for the venv interpreter, whose site-packages (FAKE_SITE) holds the fake hermes_cli.
const FAKE_VENV_PYTHON = `#!/bin/sh
[ "$1" = "-I" ] && shift
PYTHONPATH="$FAKE_SITE" exec python3 "$@"
`;
// Emulates `hermes -z` from hermes_cli.main:main, recording how it was started.
const FAKE_HERMES_MAIN = `import json, os, subprocess, sys, time

def main():
    args = sys.argv[1:]
    with open(os.environ["FAKE_RECORD"], "w") as record:
        json.dump({"argv0": sys.argv[0], "args": args, "env": {name: os.environ.get(name) for name in ("AI_GATEWAY_API_KEY", "OPENAI_API_KEY", "PATH")}}, record)
    if os.environ.get("FAKE_HANG_PID"):
        tool = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        with open(os.environ["FAKE_HANG_PID"], "w") as file:
            file.write(str(tool.pid))
        time.sleep(60)
    if os.environ.get("FAKE_USAGE"):
        with open(args[args.index("--usage-file") + 1], "w") as file:
            file.write(os.environ["FAKE_USAGE"])
    sys.stdout.write(os.environ.get("FAKE_STDOUT", ""))
    sys.stderr.write(os.environ.get("FAKE_STDERR", ""))
    return int(os.environ.get("FAKE_EXIT", "0"))
`;

test(
  "shipped run.sh starts Hermes under a new name and writes result.json and the final answer",
  { ...needsPython, timeout: 30_000 },
  async (t) => {
    const root = await tempDir(t, "eve-bench-hermes-");
    const installDir = join(root, "installed-agent");
    const site = join(root, "site-packages");
    await mkdir(join(installDir, "venv", "bin"), { recursive: true });
    await mkdir(join(site, "hermes_cli"), { recursive: true });
    await writeFile(join(installDir, "run.sh"), RUN_SH, { mode: 0o755 });
    await writeFile(join(installDir, "result.py"), RESULT_PY);
    await writeFile(join(installDir, "supervise.py"), SUPERVISE_PY);
    await writeFile(join(installDir, "config.yaml"), HERMES_CONFIG);
    await writeFile(join(installDir, "venv", "bin", "python"), FAKE_VENV_PYTHON, { mode: 0o755 });
    await writeFile(join(site, "hermes_cli", "__init__.py"), "");
    await writeFile(join(site, "hermes_cli", "main.py"), FAKE_HERMES_MAIN);
    const instructionPath = join(root, "instruction.md");
    await writeFile(instructionPath, "Return JSON.");
    // A PATH entry that needs quoting survives the terminal's snapshot restore.
    const path = `${join(root, "it's bin")}:${process.env.PATH}`;
    const harness = createHermesHarness();
    const usage = { ...USAGE_REPORT, cost_status: "unknown", estimated_cost_usd: 0 };
    const cases = [
      {
        stdout: '{"answer": 42}\n',
        usage,
        exitCode: 0,
        answer: '{"answer": 42}',
        status: 0,
        result: {
          status: "completed",
          exitCode: 0,
          usage: { inputTokens: 1_675, outputTokens: 175, cachedTokens: 400 },
          reachedModel: true,
        },
      },
      {
        stdout: "",
        usage: { completed: false, failed: true, failure: "Unauthorized" },
        exitCode: 0,
        answer: "",
        status: 1,
        result: { status: "failed", exitCode: 1 },
      },
      {
        stdout: "",
        usage: undefined,
        exitCode: 3,
        answer: "",
        status: 3,
        result: { status: "failed", exitCode: 3 },
      },
    ];
    const run = (name: string, env: Record<string, string>, agentTimeoutMs?: number) => {
      const logsDir = join(root, `logs-${name}`);
      const taskWorkdir = join(root, `app-${name}`);
      const ctx: {
        model: string;
        installDir: string;
        instructionPath: string;
        logsDir: string;
        taskWorkdir: string;
        mcpServers: never[];
        agentTimeoutMs?: number;
      } = {
        model: "openai/gpt-5.4",
        installDir,
        instructionPath,
        logsDir,
        taskWorkdir,
        mcpServers: [],
      };
      if (agentTimeoutMs) ctx.agentTimeoutMs = agentTimeoutMs;
      return {
        logsDir,
        taskWorkdir,
        spawn: async () => {
          await mkdir(taskWorkdir);
          return spawnSync("/bin/sh", [join(installDir, "run.sh")], {
            cwd: taskWorkdir,
            encoding: "utf8",
            timeout: 15_000,
            env: {
              PATH: path,
              FAKE_SITE: site,
              FAKE_RECORD: join(root, `record-${name}.json`),
              ...harness.env(ctx),
              AI_GATEWAY_API_KEY: "fake-test-key",
              ...env,
            },
          });
        },
      };
    };
    for (const [index, { stdout, usage, exitCode, answer, status, result }] of cases.entries()) {
      const trial = run(String(index), {
        FAKE_STDOUT: stdout,
        FAKE_USAGE: usage ? JSON.stringify(usage) : "",
        FAKE_EXIT: String(exitCode),
      });
      const child = await trial.spawn();
      assert.equal(child.status, status, child.stderr);
      assert.deepEqual(
        JSON.parse(await readFile(join(trial.logsDir, "result.json"), "utf8")),
        result,
      );
      assert.deepEqual(JSON.parse(await readFile(join(trial.logsDir, "transcript.json"), "utf8")), {
        output: stdout,
        stderr: "",
      });
      assert.equal(await readFile(join(trial.taskWorkdir, "answer.json"), "utf8"), answer);
    }
    const record = JSON.parse(await readFile(join(root, "record-0.json"), "utf8"));
    assert.equal(record.argv0, "hermes-eve-bench");
    assert.deepEqual(record.args.slice(0, 2), ["-z", "Return JSON."]);
    assert.deepEqual(record.env, {
      AI_GATEWAY_API_KEY: null,
      OPENAI_API_KEY: "fake-test-key",
      PATH: path,
    });
    const restore = spawnSync(
      "/bin/sh",
      [
        "-c",
        `PATH=/bin; . "$0"; printf %s "$PATH"`,
        join(root, "logs-0", "hermes-home", "terminal-path.sh"),
      ],
      { encoding: "utf8" },
    );
    assert.equal(restore.stdout, path);

    // Hermes writes its usage file only when it exits, so a run stopped at its deadline records the timeout without usage.
    const helperPidPath = join(root, "helper.pid");
    const stopped = run("stopped", { FAKE_HANG_PID: helperPidPath }, 4_000);
    const child = await stopped.spawn();
    assert.equal(child.status, 124, child.stderr);
    assert.deepEqual(JSON.parse(await readFile(join(stopped.logsDir, "result.json"), "utf8")), {
      status: "failed",
      exitCode: 124,
      failure: agentTimeoutFailure(),
    });
    assert.equal(await readFile(join(stopped.taskWorkdir, "answer.json"), "utf8"), "");
    assert.equal(await exited(Number(await readFile(helperPidPath, "utf8"))), true);
  },
);
