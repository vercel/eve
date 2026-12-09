import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { useTemporaryDirectories } from "#internal/testing/use-temporary-app-roots.js";

const createScratchDirectory = useTemporaryDirectories();

interface TargetlessReport {
  readonly gate?: { readonly passed: boolean; readonly reason?: string };
  readonly spend?: { readonly capExceeded: boolean; readonly totalUsd: number };
  readonly target: { readonly kind: string };
}

it("passes a gate with no agent directory and no server", async () => {
  const appRoot = await createTargetlessApp({ gate: "{ passed: true }", spendUsd: 0 });

  const result = await runEvalCli(appRoot, ["--json"]);

  expect(result.exitCode, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout) as TargetlessReport;
  expect(report.target.kind).toBe("none");
  expect(report.gate).toEqual({ passed: true });
});

it("exits 1 when the gate fails even though every eval passed", async () => {
  const appRoot = await createTargetlessApp({
    gate: '{ passed: false, reason: "below the bar" }',
    spendUsd: 0,
  });

  const result = await runEvalCli(appRoot, ["--json"]);

  expect(result.exitCode, result.stderr).toBe(1);
  expect((JSON.parse(result.stdout) as TargetlessReport).gate?.reason).toBe("below the bar");
});

it("exits 2 when --url is passed with target none", async () => {
  const appRoot = await createTargetlessApp({ gate: "{ passed: true }", spendUsd: 0 });

  const result = await runEvalCli(appRoot, ["--url", "https://agent.example"]);

  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain('--url cannot be used when evals.config.ts sets target: "none"');
});

it("exits 3 and records the cap in summary.json when spend reaches --max-spend", async () => {
  const appRoot = await createTargetlessApp({ gate: "{ passed: true }", spendUsd: 2 });

  const result = await runEvalCli(appRoot, ["--json", "--max-spend", "1"]);

  expect(result.exitCode, result.stderr).toBe(3);
  const report = JSON.parse(result.stdout) as TargetlessReport;
  expect(report.spend).toMatchObject({ capExceeded: true, totalUsd: 2, skippedDueToCap: 0 });
  expect(report.gate).toBeUndefined();

  const runsDir = join(appRoot, ".eve", "evals");
  const [runDir] = await readdir(runsDir);
  const summary = JSON.parse(
    await readFile(join(runsDir, runDir!, "summary.json"), "utf8"),
  ) as TargetlessReport;
  expect(summary.spend?.capExceeded).toBe(true);
});

it("fails an eval that opens a session when there is no agent", async () => {
  const appRoot = await createTargetlessApp({
    gate: "undefined",
    spendUsd: 0,
    configGate: "undefined",
    testBody: "await t.session();",
  });

  const result = await runEvalCli(appRoot, ["--json"]);

  expect(result.exitCode, result.stderr).toBe(1);
  const report = JSON.parse(result.stdout) as {
    readonly results: readonly { readonly error?: string }[];
  };
  expect(report.results[0]?.error).toContain('target: "none"');
});

it("reads .env files before it evaluates the config", async () => {
  const appRoot = await createTargetlessApp({
    gate: '{ passed: process.env.EVE_TARGETLESS_GATE === "open" }',
    spendUsd: 0,
    configPrelude: "const probe = process.env.EVE_TARGETLESS_GATE;",
    configGate: '() => ({ passed: probe === "open" })',
  });
  await writeFile(join(appRoot, ".env"), "EVE_TARGETLESS_GATE=open\n");

  const result = await runEvalCli(appRoot, ["--json"]);

  expect(result.exitCode, result.stderr).toBe(0);
});

it.each([
  ["one agent", ["alpha"]],
  ["several agents", ["alpha", "beta"]],
])("runs targetless evals at an agents/ workspace root with %s", async (_label, agents) => {
  const appRoot = await createTargetlessApp({
    gate: "{ passed: true }",
    spendUsd: 0,
    workspaceAgents: agents,
  });

  const result = await runEvalCli(appRoot, ["--json"]);

  expect(result.exitCode, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout) as TargetlessReport;
  expect(report.target.kind).toBe("none");
});

it("asks for --agent when targeted evals sit at an agents/ workspace root", async () => {
  const appRoot = await createTargetlessApp({
    gate: "undefined",
    spendUsd: 0,
    configGate: "undefined",
    workspaceAgents: ["alpha", "beta"],
  });
  await writeFile(
    join(appRoot, "evals", "evals.config.ts"),
    'export default { _tag: "EveEvalConfig" };\n',
  );

  const result = await runEvalCli(appRoot, ["--json"]);

  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("--agent");
});

it("reads evals and config from --evals-dir", async () => {
  const appRoot = await createTargetlessApp({
    dir: "suites/custom",
    gate: "{ passed: true }",
    spendUsd: 0,
  });

  const result = await runEvalCli(appRoot, ["--json", "--evals-dir", "suites/custom"]);

  expect(result.exitCode, result.stderr).toBe(0);
});

async function createTargetlessApp(input: {
  readonly dir?: string;
  readonly gate: string;
  readonly spendUsd: number;
  readonly testBody?: string;
  readonly configPrelude?: string;
  readonly configGate?: string;
  readonly workspaceAgents?: readonly string[];
}): Promise<string> {
  const appRoot = await createScratchDirectory("eve-eval-targetless-");
  for (const name of input.workspaceAgents ?? []) {
    await mkdir(join(appRoot, "agents", name, "agent"), { recursive: true });
  }
  const evalsDir = join(appRoot, input.dir ?? "evals");
  await mkdir(evalsDir, { recursive: true });
  const packageJson: Record<string, unknown> = {
    name: "eval-targetless-test",
    private: true,
    type: "module",
  };
  if (input.workspaceAgents !== undefined) packageJson.dependencies = { eve: "*" };
  await writeFile(join(appRoot, "package.json"), `${JSON.stringify(packageJson)}\n`);
  await writeFile(
    join(evalsDir, "spender.eval.ts"),
    [
      "export default {",
      '  _tag: "EveEval",',
      "  async test(t) {",
      `    t.recordSpend(${input.spendUsd});`,
      ...(input.testBody === undefined ? [] : [`    ${input.testBody}`]),
      "  },",
      "};",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(evalsDir, "evals.config.ts"),
    [
      input.configPrelude ?? "",
      "export default {",
      '  _tag: "EveEvalConfig",',
      '  target: "none",',
      `  gate: ${input.configGate ?? `() => (${input.gate})`},`,
      "};",
      "",
    ].join("\n"),
  );
  return appRoot;
}

async function runEvalCli(
  appRoot: string,
  args: readonly string[],
): Promise<{ exitCode: number | null; stderr: string; stdout: string }> {
  const cliEntrypointUrl = new URL("../../../dist/src/cli/run.js", import.meta.url).href;
  const script = `const { runCli } = await import(${JSON.stringify(cliEntrypointUrl)}); await runCli(${JSON.stringify(["eval", ...args])});`;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", script], {
    cwd: appRoot,
    env: { ...process.env, EVE_EVAL_AUTH_TOKEN: undefined },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("eve eval did not exit"));
    }, 30_000);
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timeout);
      resolve(code);
    });
  });
  return {
    exitCode,
    stderr: Buffer.concat(stderr).toString("utf8"),
    stdout: Buffer.concat(stdout).toString("utf8"),
  };
}
