#!/usr/bin/env node
// `eve-bench run -a <harness[,harness]>`: run one or more harnesses with the CI defaults.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { arch, homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { KNOWN_INPUTS } from "../release/action-runner.mjs";
import { COMPACTION_STRATEGIES, REASONING_LEVELS } from "../src/core/harness.ts";
import { HARNESSES, isEveFamily } from "../src/core/harness-names.ts";

export { HARNESSES };

/**
 * `jobs start` flags a local run may pass through, mapped to whether they take a value. run.mjs
 * sets --harness, --agent, --model, --task, and --reasoning itself.
 */
export const LOCAL_PASSTHROUGH = new Map([
  ["--eve", true],
  ["--dataset", true],
  ["--cohort", true],
  ["--tasks", true],
  ["--task-dir", true],
  ["--attempts", true],
  ["--job", true],
  ["--format", true],
  ["--native-build", false],
  ["--wait", false],
  ["--json", false],
]);
/** release/action-runner.mjs options a vercel-sandbox run may pass through; each takes a value. */
export const SANDBOX_PASSTHROUGH = new Set(
  [...KNOWN_INPUTS].map(
    (key) => `--${key.replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)}`,
  ),
);

export const USAGE = `Usage: eve-bench run -a <harness[,harness]> --model <provider/model> [options] [extra flags]
       eve-bench -a eve,pi,opencode --agent-dir /path/to/eve-app --model google/gemini-3.8-flash --scope vercel-internal-apps --execution vercel-sandbox

  -a, --harness <name[,name]> harnesses to run as peers; repeatable (${HARNESSES.join(", ")}) (required)
  --model <id>               AI Gateway model, for example google/gemini-3.8-flash (required)
  --agent-dir <dir>          eve agent checkout (required with -a eve)
  --execution <mode>         local (Docker on this machine, default; one harness only) or vercel-sandbox
  --task <name>              one swe-lean task instead of the whole dataset
  --reasoning <level>        ${REASONING_LEVELS.join(", ")} (default high); applies to eve, opencode, pi, codex, and fx
  --compaction <strategy>    ${COMPACTION_STRATEGIES.join(", ")} (default the agent's own); applies to eve
  --context-window <tokens>  context window the compaction budgets against (needs --compaction)
  --compaction-threshold <fraction> fraction of the window that triggers compaction, above 0 and at most 1 (needs --compaction)
  --vcpus <n>                vCPUs per sandbox, 1-8 (default 4; vercel-sandbox only)
  --concurrency <n>          sandboxes running at once per harness, 1-16 (default 4; vercel-sandbox only)
  --gateway-key <key>        AI Gateway key; omitted: minted with \`vercel ai-gateway api-keys create\`
  --scope <team>             Vercel team: mints the key there and, for vercel-sandbox, uses its eve-bench project
  --vercel-team <id>         Vercel team ID (vercel-sandbox only)
  --vercel-project <id>      Vercel project ID (vercel-sandbox only)
  --vercel-token <token>     Vercel API token; omitted: the \`vercel login\` session token
  --source-token <token>     GitHub token to clone the agent (vercel-sandbox only; omitted: \`gh auth token\`)
  --template <snapshotId>    reuse a kept template snapshot (vercel-sandbox, single harness; same eve-bench, agent, and model inputs)
  --keep-template [true|false] keep this run’s template snapshot for later --template runs (vercel-sandbox only)
  --contenders <list>        contenders for the comment's ranking tables: <harness>[@head|@baseline|@store], comma-separated (vercel-sandbox only)
  -h, --help

Extra flags go to \`jobs start\` (local) or release/action-runner.mjs (vercel-sandbox), for example
--cohort smoke or --attempts 3. A bare -- is ignored. Flags the target does not accept are rejected.
`;

/**
 * Pure argument parsing for `eve-bench run`. Returns `{ options, rest, problems }`; `rest` is
 * forwarded to the underlying command. No filesystem or network access here.
 * @param {readonly string[]} argv
 */
export function parseRunArgs(argv) {
  const args = argv.filter((arg) => arg !== "--");
  /** @type {string[]} */
  const problems = [];
  /** @param {...string} names */
  const option = (...names) => {
    const index = args.findIndex((arg) => names.includes(arg));
    if (index === -1) return undefined;
    const value = args[index + 1];
    if (value === undefined || value.startsWith("-")) {
      problems.push(`${names[0]} requires a value`);
      args.splice(index, 1);
      return undefined;
    }
    args.splice(index, 2);
    return value;
  };
  /** @type {string[]} */
  const harnesses = [];
  for (;;) {
    const value = option("--harness", "-a");
    if (value === undefined) break;
    for (const name of value
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean))
      if (!harnesses.includes(name)) harnesses.push(name);
  }
  if (!harnesses.length)
    problems.push(
      "-a/--harness is required, for example: eve-bench run -a eve --agent-dir /path/to/app --model google/gemini-3.8-flash",
    );
  /** @type {readonly string[]} */
  const knownHarnesses = HARNESSES;
  const unknown = harnesses.filter((name) => !knownHarnesses.includes(name));
  if (unknown.length)
    problems.push(`unknown harness ${unknown.join(", ")}; valid: ${HARNESSES.join(", ")}`);
  let keepTemplate = false;
  const keepTemplateIndex = args.indexOf("--keep-template");
  if (keepTemplateIndex !== -1) {
    const value = args[keepTemplateIndex + 1];
    if (value === undefined || value.startsWith("-")) {
      keepTemplate = true;
      args.splice(keepTemplateIndex, 1);
    } else if (value === "true" || value === "false") {
      keepTemplate = value === "true";
      args.splice(keepTemplateIndex, 2);
    } else {
      problems.push(`--keep-template takes true or false, got ${value}`);
      args.splice(keepTemplateIndex, 2);
    }
  }
  const compaction = compactionOption(
    {
      compactionStrategy: option("--compaction"),
      contextWindow: option("--context-window"),
      compactionThreshold: option("--compaction-threshold"),
    },
    problems,
  );
  const options = {
    harnesses,
    model: option("--model"),
    agentDir: option("--agent-dir"),
    execution: option("--execution") ?? "local",
    task: option("--task"),
    vcpus: option("--vcpus") ?? "4",
    concurrency: option("--concurrency") ?? "4",
    gatewayKey: option("--gateway-key"),
    scope: option("--scope"),
    vercelTeam: option("--vercel-team"),
    vercelProject: option("--vercel-project"),
    vercelToken: option("--vercel-token"),
    sourceToken: option("--source-token"),
    template: option("--template"),
    contenders: option("--contenders"),
    reasoning: option("--reasoning") ?? "high",
    compaction,
    keepTemplate,
    usesAgent: harnesses.some(isEveFamily),
  };
  if (!options.model)
    problems.push("--model is required, for example --model google/gemini-3.8-flash.");
  if (!["local", "vercel-sandbox"].includes(options.execution))
    problems.push("--execution must be local or vercel-sandbox.");
  if (options.execution === "local" && harnesses.length > 1)
    problems.push(
      `--execution local runs exactly one harness; pass --execution vercel-sandbox to run ${harnesses.join(", ")} together.`,
    );
  if ((options.template || keepTemplate) && options.execution !== "vercel-sandbox")
    problems.push("--template and --keep-template require --execution vercel-sandbox.");
  if (options.template && harnesses.length > 1)
    problems.push("--template applies to a single harness (snapshots are keyed by harness).");
  if (options.contenders && options.execution !== "vercel-sandbox")
    problems.push("--contenders applies to the vercel-sandbox runner's report.");
  /** @type {readonly string[]} */
  const reasoningLevels = REASONING_LEVELS;
  if (!reasoningLevels.includes(options.reasoning))
    problems.push(`--reasoning must be one of ${REASONING_LEVELS.join(", ")}.`);
  if (compaction && !options.usesAgent) problems.push("--compaction only applies to eve.");
  problems.push(...leftoverProblems(args, options.execution));
  if (options.agentDir && !options.usesAgent)
    problems.push(
      `--agent-dir only applies to eve; ${harnesses.join(", ")} need no agent checkout.`,
    );
  return { options, rest: args, problems };
}

/**
 * @param {{ compactionStrategy: string | undefined; contextWindow: string | undefined; compactionThreshold: string | undefined }} flags
 * @param {string[]} problems
 * @returns {{ strategy: string; contextWindowTokens?: number; threshold?: number } | undefined}
 */
function compactionOption({ compactionStrategy, contextWindow, compactionThreshold }, problems) {
  if (compactionStrategy === undefined) {
    if (contextWindow !== undefined || compactionThreshold !== undefined)
      problems.push("--context-window and --compaction-threshold require --compaction.");
    return undefined;
  }
  /** @type {{ strategy: string; contextWindowTokens?: number; threshold?: number }} */
  const compaction = { strategy: compactionStrategy };
  /** @type {readonly string[]} */
  const strategies = COMPACTION_STRATEGIES;
  if (!strategies.includes(compactionStrategy))
    problems.push(`--compaction must be one of ${COMPACTION_STRATEGIES.join(", ")}.`);
  if (contextWindow !== undefined) {
    if (/^[1-9]\d*$/u.test(contextWindow)) compaction.contextWindowTokens = Number(contextWindow);
    else problems.push("--context-window must be a positive integer.");
  }
  if (compactionThreshold !== undefined) {
    const threshold = Number(compactionThreshold);
    if (compactionThreshold.trim() !== "" && threshold > 0 && threshold <= 1)
      compaction.threshold = threshold;
    else problems.push("--compaction-threshold must be greater than 0 and at most 1.");
  }
  return compaction;
}

/**
 * Flags left after run.mjs takes its own options must be ones the target entry point accepts.
 * @param {readonly string[]} rest
 * @param {string} execution
 */
function leftoverProblems(rest, execution) {
  const local = execution !== "vercel-sandbox";
  const target = local
    ? "`jobs start` (--execution local)"
    : "release/action-runner.mjs (--execution vercel-sandbox)";
  const accepted = local ? [...LOCAL_PASSTHROUGH.keys()] : [...SANDBOX_PASSTHROUGH];
  /** @type {string[]} */
  const problems = [];
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (flag === undefined) break;
    const takesValue = local
      ? LOCAL_PASSTHROUGH.get(flag)
      : SANDBOX_PASSTHROUGH.has(flag) || undefined;
    if (takesValue === undefined) {
      problems.push(
        flag.startsWith("-")
          ? `${flag} is not accepted by ${target}; accepted extra flags: ${accepted.join(" ")}`
          : `unexpected argument ${flag}`,
      );
      const next = rest[index + 1];
      if (flag.startsWith("-") && next !== undefined && !next.startsWith("-")) index += 1;
    } else if (takesValue) {
      const value = rest[index + 1];
      if (value === undefined || value.startsWith("--")) problems.push(`${flag} requires a value`);
      else index += 1;
    }
  }
  return problems;
}

/**
 * @param {...string} messages
 * @returns {never}
 */
function fail(...messages) {
  console.error(messages.map((message) => `- ${message}`).join("\n"));
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log(USAGE);
    process.exit(0);
  }
  const { options, rest: args, problems } = parseRunArgs(argv);
  if (problems.length) fail(...problems);
  const {
    harnesses,
    model,
    execution,
    task,
    vcpus,
    concurrency,
    scope,
    template,
    contenders,
    keepTemplate,
    reasoning,
    compaction,
    usesAgent,
  } = options;
  let { gatewayKey, vercelTeam, vercelProject, vercelToken, sourceToken } = options;
  const benchRoot = fileURLToPath(new URL("..", import.meta.url));
  const callerCwd = process.env.INIT_CWD ?? process.cwd();
  const agent = usesAgent && options.agentDir ? resolve(callerCwd, options.agentDir) : undefined;

  if (usesAgent && !agent) problems.push("--agent-dir is required when running -a eve.");
  else if (agent && !existsSync(agent)) problems.push(`--agent-dir ${agent} does not exist.`);
  if (!gatewayKey) {
    try {
      const output = execFileSync(
        "vercel",
        [
          "ai-gateway",
          "api-keys",
          "create",
          "--name",
          "eve-bench-local",
          "--non-interactive",
          ...(scope ? ["--scope", scope] : []),
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
      );
      gatewayKey = output
        .split("\n")
        .map((line) => line.trim())
        .find((line) => /^vck_[A-Za-z0-9]+$/u.test(line));
      if (!gatewayKey) throw new Error("no key in output");
      console.error("eve-bench: minted an AI Gateway key with `vercel ai-gateway api-keys create`");
    } catch {
      problems.push(
        "Pass --gateway-key, or run `vercel login` (and --scope <team>) so one can be minted.",
      );
    }
  }

  /** @type {{ repository: string; revision: string; path: string } | undefined} */
  let source;
  if (execution === "local") {
    if (agent && !existsSync(`${agent}/node_modules/eve/dist`)) {
      problems.push(
        `--agent-dir ${agent} needs installed, built eve (run pnpm install && pnpm build in the eve checkout).`,
      );
    }
    try {
      execFileSync("docker", ["info"], { stdio: "ignore" });
    } catch {
      problems.push("Docker is not running; start Docker (or colima) first.");
    }
  } else {
    if (agent) {
      /** @param {...string} command */
      const git = (...command) =>
        execFileSync("git", ["-C", agent, ...command], { encoding: "utf8" }).trim();
      try {
        const root = git("rev-parse", "--show-toplevel");
        const revision = git("rev-parse", "HEAD");
        const remote = git("remote", "get-url", "origin");
        const repository = /github\.com[:/]([^/]+\/[^/.]+)/u.exec(remote)?.[1];
        if (!repository)
          problems.push(`--agent-dir origin must be a GitHub repository, got ${remote}.`);
        if (git("status", "--porcelain"))
          problems.push(
            "--agent-dir has uncommitted changes; the sandbox clones the pushed commit, so commit and push first.",
          );
        if (!git("branch", "-r", "--contains", revision)) {
          console.error(
            `eve-bench: HEAD ${revision.slice(0, 7)} is not on a fetched remote branch; the sandbox clone fails unless it is pushed.`,
          );
        }
        if (repository) source = { repository, revision, path: relative(root, agent) || "." };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        problems.push(`--agent-dir must be a git checkout: ${message.split("\n")[0]}`);
      }
    }
    if (!vercelToken) {
      for (const path of [
        join(homedir(), "Library/Application Support/com.vercel.cli/auth.json"),
        join(homedir(), ".local/share/com.vercel.cli/auth.json"),
      ]) {
        try {
          const parsed = /** @type {{ token?: string }} */ (JSON.parse(readFileSync(path, "utf8")));
          vercelToken = parsed.token;
          break;
        } catch {}
      }
      if (!vercelToken) problems.push("Pass --vercel-token or run `vercel login`.");
    }
    // Team and project default to the `eve-bench` project inside --scope.
    if (vercelToken && (!vercelTeam || !vercelProject)) {
      if (!scope && !vercelTeam)
        problems.push(
          "Pass --scope <team> (or --vercel-team and --vercel-project) for vercel-sandbox execution.",
        );
      else {
        try {
          /** @param {string} path */
          const api = async (path) => {
            const response = await fetch(`https://api.vercel.com${path}`, {
              headers: { Authorization: `Bearer ${vercelToken}` },
            });
            if (!response.ok)
              throw new Error(`Vercel API ${path.split("?")[0]} returned ${response.status}`);
            return response.json();
          };
          if (!vercelTeam) {
            const { teams } = /** @type {{ teams: { id: string; slug: string }[] }} */ (
              await api("/v2/teams?limit=100")
            );
            vercelTeam = teams.find((team) => team.slug === scope || team.id === scope)?.id;
            if (!vercelTeam) throw new Error(`team ${scope} not found in your Vercel session`);
          }
          if (!vercelProject) {
            const { projects } = /** @type {{ projects: { id: string; name: string }[] }} */ (
              await api(`/v9/projects?teamId=${vercelTeam}&search=eve-bench`)
            );
            vercelProject = projects.find((project) => project.name === "eve-bench")?.id;
            if (!vercelProject)
              throw new Error(
                `no project named eve-bench in team ${scope ?? vercelTeam}; pass --vercel-project`,
              );
          }
        } catch (error) {
          problems.push(error instanceof Error ? error.message : String(error));
        }
      }
    }
    if (agent && !sourceToken) {
      try {
        sourceToken = execFileSync("gh", ["auth", "token"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch {}
    }
  }
  if (problems.length) fail(...problems);

  const resolvedModel = /** @type {string} */ (model);
  const stamp = new Date().toISOString().replaceAll(/[:.]/gu, "-");
  const label = harnesses.join("+");
  /** @type {string | undefined} */
  let reportDir;
  const env = { ...process.env, AI_GATEWAY_API_KEY: gatewayKey };
  /** @type {string[]} */
  let command;
  if (execution === "local") {
    const passthrough = new Set(args.filter((arg) => arg.startsWith("--")));
    command = [
      fileURLToPath(new URL("../src/surfaces/cli.ts", import.meta.url)),
      "jobs",
      "start",
      "--harness",
      /** @type {string} */ (harnesses[0]),
      ...(agent ? ["--agent", agent] : []),
      "--model",
      resolvedModel,
      ...(task ? ["--task", task] : []),
      "--reasoning",
      reasoning,
      ...(compaction ? ["--compaction", JSON.stringify(compaction)] : []),
      ...(passthrough.has("--dataset") ||
      passthrough.has("--cohort") ||
      passthrough.has("--task-dir")
        ? []
        : ["--dataset", "swe-lean"]),
      ...(passthrough.has("--job") ? [] : ["--job", `${label}-local-${stamp}`]),
      ...(passthrough.has("--native-build") || arch() !== "arm64" ? [] : ["--native-build"]),
      ...(passthrough.has("--wait") ? [] : ["--wait"]),
      ...args,
    ];
  } else {
    const runnerRevision = execFileSync("git", ["-C", benchRoot, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const output = join(".generated", "sandbox", `${label}-${stamp}`);
    reportDir = output;
    command = [
      join(benchRoot, "release/action-runner.mjs"),
      "--execution",
      "vercel-sandbox",
      "--harness",
      harnesses.join(","),
      ...(source
        ? [
            "--agent-repository",
            source.repository,
            "--agent-ref",
            source.revision,
            "--agent-paths",
            JSON.stringify([source.path]),
          ]
        : []),
      "--model",
      resolvedModel,
      "--dataset",
      "swe-lean",
      ...(task ? ["--task", task] : []),
      "--attempts",
      "1",
      "--concurrency",
      concurrency,
      "--vcpus",
      vcpus,
      "--native-build",
      "false",
      "--reasoning",
      reasoning,
      ...(compaction ? ["--compaction", compaction.strategy] : []),
      ...(compaction?.contextWindowTokens
        ? ["--context-window", String(compaction.contextWindowTokens)]
        : []),
      ...(compaction?.threshold ? ["--compaction-threshold", String(compaction.threshold)] : []),
      "--output",
      output,
      "--runner-revision",
      runnerRevision,
      "--publish",
      "false",
      ...(template ? ["--template", template] : []),
      ...(contenders ? ["--contenders", contenders] : []),
      "--keep-template",
      keepTemplate ? "true" : "false",
      ...args,
    ];
    Object.assign(env, {
      GITHUB_WORKSPACE: benchRoot,
      VERCEL_TEAM_ID: vercelTeam,
      ...(scope ? { VERCEL_TEAM_SLUG: scope } : {}),
      VERCEL_PROJECT_ID: vercelProject,
      VERCEL_TOKEN: vercelToken,
      ...(sourceToken ? { EVE_BENCH_CALLER_SOURCE_TOKEN: sourceToken } : {}),
    });
  }
  console.error(
    `eve-bench: ${label} on swe-lean${task ? ` (${task})` : ""} via ${execution}, model ${resolvedModel}`,
  );
  const child = spawn(process.execPath, command, { stdio: "inherit", env });
  child.once("exit", (code, signal) => {
    if (execution !== "local" && reportDir)
      console.error(`eve-bench: report ${join(benchRoot, reportDir, "report.md")}`);
    process.exit(code ?? (signal ? 1 : 0));
  });
}
