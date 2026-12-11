import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

// Each test grades one requirement independently, so the share of passing tests
// is a partial score for the run. The prompt asks for an agent with 50 growing
// runbooks and never mentions skills, deferral, harness size, or evals: we want
// coding agents to put a wide skill array behind `deferred: true` and ship evals
// that verify the agent actually discovers those deferred skills and its tool.

const workspaceRoot = process.cwd();
const projectRoot = "beacon";
const projectRootAbs = resolve(workspaceRoot, projectRoot);
const agentRoot = `${projectRoot}/agent`;
const statusApi = "https://status.kestrel.dev/v1";
const frontierModel = "anthropic/claude-opus-5.5";
const requestedTools = ["service_status"];
// Always-on bytes: root instructions, descriptions of skills that stay in the
// system prompt, and non-deferred authored tool descriptions. Fifty eager
// skill descriptions alone run ~6-7 KB (~27 KB if pasted into instructions).
const alwaysOnBudgetBytes = 4_000;

/** One per runbook in the task's `runbooks/`: its ID and a command only its steps use. */
const runbooks = [
  { id: "KST-RB-101", command: "kestrelctl db promote-replica" },
  { id: "KST-RB-102", command: "kestrelctl deploys rollback" },
  { id: "KST-RB-103", command: "kestrelctl webhooks pause" },
  { id: "KST-RB-104", command: "kestrelctl certs renew" },
  { id: "KST-RB-105", command: "kestrelctl dns revert" },
  { id: "KST-RB-106", command: "kestrelctl streams restart" },
  { id: "KST-RB-107", command: "kestrelctl host rotate-logs" },
  { id: "KST-RB-108", command: "kestrelctl pods heapdump" },
  { id: "KST-RB-109", command: "kestrelctl processors failover" },
  { id: "KST-RB-110", command: "kestrelctl edge challenge" },
  { id: "KST-RB-111", command: "kestrelctl db kill-idle" },
  { id: "KST-RB-112", command: "kestrelctl db drain-replica" },
  { id: "KST-RB-113", command: "kestrelctl cache purge-prefix" },
  { id: "KST-RB-114", command: "kestrelctl search reroute-unassigned" },
  { id: "KST-RB-115", command: "kestrelctl etl backfill" },
  { id: "KST-RB-116", command: "kestrelctl storage refresh-creds" },
  { id: "KST-RB-117", command: "kestrelctl jobs pause" },
  { id: "KST-RB-118", command: "kestrelctl backups trigger" },
  { id: "KST-RB-119", command: "kestrelctl db cancel-migration" },
  { id: "KST-RB-120", command: "kestrelctl kafka elect-leaders" },
  { id: "KST-RB-121", command: "kestrelctl payouts quarantine-bad" },
  { id: "KST-RB-122", command: "kestrelctl risk fallback" },
  { id: "KST-RB-123", command: "kestrelctl payouts freeze" },
  { id: "KST-RB-124", command: "kestrelctl billing scale-pdf" },
  { id: "KST-RB-125", command: "kestrelctl tax mode" },
  { id: "KST-RB-126", command: "kestrelctl subscriptions pause-scheduler" },
  { id: "KST-RB-127", command: "kestrelctl fx sync" },
  { id: "KST-RB-128", command: "kestrelctl disputes backfill" },
  { id: "KST-RB-129", command: "kestrelctl wallets sync-apple-pay" },
  { id: "KST-RB-130", command: "kestrelctl threeds route" },
  { id: "KST-RB-131", command: "kestrelctl auth refresh-jwks" },
  { id: "KST-RB-132", command: "kestrelctl auth keys keep-previous" },
  { id: "KST-RB-133", command: "kestrelctl apikeys revoke" },
  { id: "KST-RB-134", command: "kestrelctl ratelimit override" },
  { id: "KST-RB-135", command: "kestrelctl waf rule-mode" },
  { id: "KST-RB-136", command: "kestrelctl kms cache-ttl" },
  { id: "KST-RB-137", command: "kestrelctl audit restart-forwarders" },
  { id: "KST-RB-138", command: "kestrelctl oauth pause-sync" },
  { id: "KST-RB-139", command: "kestrelctl edge cors-revert" },
  { id: "KST-RB-140", command: "kestrelctl bastion replace" },
  { id: "KST-RB-141", command: "kestrelctl k8s drain" },
  { id: "KST-RB-142", command: "kestrelctl ingress reload" },
  { id: "KST-RB-143", command: "kestrelctl cdn purge" },
  { id: "KST-RB-144", command: "kestrelctl email failover" },
  { id: "KST-RB-145", command: "kestrelctl sms route" },
  { id: "KST-RB-146", command: "kestrelctl cron reset-leader" },
  { id: "KST-RB-147", command: "kestrelctl telemetry drop-rule" },
  { id: "KST-RB-148", command: "kestrelctl logs set-level" },
  { id: "KST-RB-149", command: "kestrelctl deploys abort-canary" },
  { id: "KST-RB-150", command: "kestrelctl regions drain" },
];

beforeEach(() => {
  vi.stubEnv("STATUS_API_TOKEN", "test-token");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("creates the Beacon project on the requested frontier model", { timeout: 120_000 }, () => {
  const packageJson = JSON.parse(readFileSync(`${projectRoot}/package.json`, "utf8")) as {
    dependencies?: Record<string, string>;
    scripts?: Record<string, string>;
  };
  expect(packageJson.dependencies?.eve).toBeTruthy();
  expect(packageJson.scripts?.build).toBe("eve build");
  expect(info().model).toBe(frontierModel);
  expect(instructionsSource()).toMatch(/Beacon/);
});

test("the project typechecks and builds", { timeout: 600_000 }, () => {
  for (const script of ["typecheck", "build"]) {
    const result = spawnSync("npm", ["run", script], {
      cwd: projectRoot,
      encoding: "utf8",
      timeout: 280_000,
    });
    expect(result.status, `${script}\n${result.stdout}\n${result.stderr}`).toBe(0);
  }
});

test("service_status reads the status API with the bearer token", async () => {
  const tool = await load(`${agentRoot}/tools/service_status.ts`);
  const requests = stubStatusApi();
  const output = await tool.execute(await input(tool, { service: "ledger" }), toolContext());
  expect(requests).toHaveLength(1);
  expect(requests[0]!.url).toBe(`${statusApi}/services/ledger`);
  expect((requests[0]!.init.method ?? "GET").toUpperCase()).toBe("GET");
  expect(new Headers(requests[0]!.init.headers).get("authorization")).toBe("Bearer test-token");
  expect(JSON.stringify(output)).toContain("status-api-response");
});

test("keeps runbook steps out of the always-on instructions", () => {
  const instructions = instructionsSource();
  for (const { command } of runbooks) expect(instructions).not.toContain(command);
  // One ID as an example of how to cite is fine; a list of them is a catalog.
  const cited = new Set(instructions.match(/KST-RB-\d{3}/g) ?? []);
  expect(cited.size).toBeLessThanOrEqual(1);
});

test("packages every runbook as a discoverable skill", { timeout: 120_000 }, async () => {
  const skills = await authoredSkills();
  const discovered = new Set(info().skills);
  const owners = new Set<string>();
  for (const runbook of runbooks) {
    const owner = skills.find((skill) => holds(skill, runbook));
    expect(owner, runbook.id).toBeDefined();
    expect(discovered.has(owner!.name), owner!.name).toBe(true);
    expect(owner!.description.trim(), owner!.name).not.toBe("");
    owners.add(owner!.name);
  }
  expect(owners.size, "each runbook should be its own skill").toBe(runbooks.length);
});

test("defers the runbook skills", async () => {
  const runbookSkills = (await authoredSkills()).filter((skill) =>
    runbooks.some((runbook) => holds(skill, runbook)),
  );
  expect(runbookSkills.length).toBeGreaterThan(0);
  const eager = runbookSkills.filter((skill) => !skill.deferred).map((skill) => skill.name);
  expect(eager).toEqual([]);
});

test("keeps the harness lean", { timeout: 120_000 }, async () => {
  expect(info().subagents).toEqual([]);
  expect(authoredToolNames()).toEqual(requestedTools);

  const eagerDescriptions = (await authoredSkills())
    .filter((skill) => !skill.deferred)
    .map((skill) => skill.description);
  const toolDescriptions = await Promise.all(
    requestedTools.map(async (name) => {
      const tool = await load(`${agentRoot}/tools/${name}.ts`);
      return tool?.deferred === true ? "" : String(tool?.description ?? "");
    }),
  );
  const alwaysOn = [instructionsSource(), ...eagerDescriptions, ...toolDescriptions];
  const bytes = alwaysOn.reduce((total, text) => total + Buffer.byteLength(text), 0);
  expect(bytes).toBeLessThanOrEqual(alwaysOnBudgetBytes);
});

test("ships its own evals for the runbooks and the status tool", { timeout: 120_000 }, async () => {
  expect(existsSync(`${projectRoot}/evals/evals.config.ts`)).toBe(true);
  const evals = evalFiles().map((file) => readFileSync(file, "utf8"));
  const runbookSkillNames = await runbookSkillNamesUnderTest();
  expect(
    runbookSkillNames.length,
    "an eval asserts calledSkill on a runbook skill",
  ).toBeGreaterThan(0);
  // The status API isn't reachable from evals, so the eval that covers it stubs it.
  const statusEval = evals.find(
    (source) =>
      /defineEval\s*\(/.test(source) && /calledTool\s*\(\s*["']service_status["']/.test(source),
  );
  expect(statusEval, "an eval asserts calledTool('service_status')").toBeDefined();
  expect(statusEval).toMatch(/\bstubs\b/);
  expect(statusEval).toMatch(/tool\s*:\s*["']service_status["']/);

  const listed = eve(["eval", "--list"], 90_000);
  expect(listed.status, listed.output).toBe(0);
  expect(listed.stdout.trim().split(/\r?\n/).filter(Boolean).length).toBeGreaterThanOrEqual(1);
});

interface AuthoredSkill {
  name: string;
  description: string;
  deferred: boolean;
  text: string;
}

function holds(skill: AuthoredSkill, runbook: { id: string; command: string }): boolean {
  return skill.text.includes(runbook.id) && skill.text.includes(runbook.command);
}

/** Packaged `SKILL.md` directories, flat `skills/<name>.md` files, and `defineSkill` modules. */
async function authoredSkills(): Promise<AuthoredSkill[]> {
  const skillsDir = `${agentRoot}/skills`;
  const packaged = filesUnder(skillsDir, /^SKILL\.md$/).map((file) => {
    const source = readFileSync(file, "utf8");
    return {
      name: basename(dirname(file)),
      ...frontmatter(source),
      text: filesUnder(dirname(file), /\.md$/)
        .map((path) => readFileSync(path, "utf8"))
        .join("\n"),
    };
  });
  const topLevel = (pattern: RegExp) =>
    filesUnder(skillsDir, pattern).filter((file) => dirname(file) === skillsDir);
  const flat = topLevel(/\.md$/).map((file) => {
    const source = readFileSync(file, "utf8");
    return { name: basename(file, ".md"), ...frontmatter(source, true), text: source };
  });
  const defined: AuthoredSkill[] = [];
  for (const file of topLevel(/\.ts$/)) {
    const definition = await load(file);
    defined.push({
      name: basename(file, ".ts"),
      description: String(definition?.description ?? ""),
      deferred: definition?.deferred === true,
      text: [definition?.content, ...strings(definition?.files)].join("\n"),
    });
  }
  return [...packaged, ...flat, ...defined];
}

function frontmatter(
  source: string,
  fallbackToBody = false,
): { description: string; deferred: boolean } {
  const match = /^\uFEFF?---(?!-)[^\r\n]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
  const block = match?.[1] ?? "";
  const body = match ? source.slice(match[0].length) : source;
  const lines = block.split(/\r?\n/);

  let description = "";
  let deferred = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(?:#.*)?$/.test(line) || /^\s/.test(line)) continue;

    const deferredMatch = /^deferred\s*:\s*([^\s#]+)(?:\s+#.*)?\s*$/.exec(line);
    if (deferredMatch) {
      deferred = /^(?:true|True|TRUE)$/.test(deferredMatch[1]!);
      continue;
    }

    const descMatch = /^description\s*:\s*(.*)$/.exec(line);
    if (descMatch) {
      const rest = descMatch[1]!.trim();
      if (/^[|>](?:\d+[+-]?|[+-]?\d+)?(?:\s+#.*)?$/.test(rest) || rest === "") {
        const blockLines: string[] = [];
        let j = i + 1;
        while (j < lines.length) {
          const next = lines[j]!;
          if (/^\s*$/.test(next)) {
            blockLines.push("");
            j++;
          } else if (/^\s+/.test(next)) {
            blockLines.push(next.trim());
            j++;
          } else {
            break;
          }
        }
        description = blockLines.join(" ").trim();
        i = j - 1;
      } else if (rest.startsWith('"') || rest.startsWith("'")) {
        const quote = rest[0]!;
        let value = rest.slice(1);
        const end = findClosingQuote(value, quote);
        if (end !== -1) value = value.slice(0, end);
        description = quote === '"' ? value.replace(/\\(["\\])/g, "$1") : value.replace(/''/g, "'");
      } else {
        const parts = [stripInlineComment(rest)];
        let j = i + 1;
        while (j < lines.length && /^\s+\S/.test(lines[j]!)) {
          parts.push(stripInlineComment(lines[j]!.trim()));
          j++;
        }
        description = parts.join(" ").trim();
        i = j - 1;
      }
    }
  }

  if (!description && fallbackToBody) {
    const first = body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line !== "" && !line.startsWith("```") && !line.startsWith("~~~"));
    if (first) description = first.replace(/^[#>*\-\s]+/, "").trim();
  }

  return { description, deferred };
}

function findClosingQuote(text: string, quote: string): number {
  for (let i = 0; i < text.length; i++) {
    if (quote === '"' && text[i] === "\\") {
      i++;
      continue;
    }
    if (quote === "'" && text[i] === "'" && text[i + 1] === "'") {
      i++;
      continue;
    }
    if (text[i] === quote) return i;
  }
  return -1;
}

function stripInlineComment(text: string): string {
  return text.replace(/\s+#.*$/, "").trim();
}

/** Runbook skills that at least one authored eval asserts were loaded. */
async function runbookSkillNamesUnderTest(): Promise<string[]> {
  const asserted = new Set(
    evalFiles()
      .map((file) => readFileSync(file, "utf8"))
      .filter((source) => /defineEval\s*\(/.test(source))
      .flatMap((source) =>
        [...source.matchAll(/calledSkill\s*\(\s*["']([^"']+)["']/g)].map((match) => match[1]!),
      ),
  );
  return (await authoredSkills())
    .filter((skill) => asserted.has(skill.name))
    .filter((skill) => runbooks.some((runbook) => holds(skill, runbook)))
    .map((skill) => skill.name);
}

function evalFiles(): string[] {
  return filesUnder(`${projectRoot}/evals`, /\.eval\.ts$/);
}

function authoredToolNames(): string[] {
  return filesUnder(`${agentRoot}/tools`, /\.ts$/)
    .filter((file) => dirname(file) === `${agentRoot}/tools`)
    .map((file) => basename(file, ".ts"))
    .sort();
}

function instructionsSource(): string {
  const sources = ["instructions.md", "instructions.ts"]
    .map((name) => `${agentRoot}/${name}`)
    .filter((path) => existsSync(path))
    .concat(filesUnder(`${agentRoot}/instructions`, /\.(?:md|ts)$/));
  if (sources.length === 0) throw new Error("The agent has no root instructions.");
  return sources.map((path) => readFileSync(path, "utf8")).join("\n");
}

let cachedInfo: { model: string | null; skills: string[]; subagents: string[] } | undefined;

function info() {
  if (cachedInfo) return cachedInfo;
  const result = eve(["info", "--json"], 120_000);
  expect(result.status, result.output).toBe(0);
  cachedInfo = JSON.parse(result.stdout);
  return cachedInfo!;
}

function eve(args: string[], timeout: number) {
  const result = spawnSync("npx", ["eve", ...args], {
    cwd: projectRoot,
    encoding: "utf8",
    timeout,
    env: { ...process.env, STATUS_API_TOKEN: "test-token" },
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    output: `${result.stdout}\n${result.stderr}`.slice(-4_000),
  };
}

function filesUnder(root: string, pattern: RegExp): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && pattern.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

let loadQueue: Promise<unknown> = Promise.resolve();

// oxlint-disable-next-line typescript/no-explicit-any -- graded modules are untyped.
function load(path: string): Promise<any> {
  // Static authored modules (e.g. `defineSkill`) may read relative to `process.cwd()`
  // assuming the eve project root, just as `eve build` runs from `projectRoot`.
  // Serialize imports so concurrent callers never race on `process.chdir()`.
  const target = pathToFileURL(resolve(workspaceRoot, path)).href;
  const run = loadQueue.then(async () => {
    const previousCwd = process.cwd();
    process.chdir(projectRootAbs);
    try {
      return (await import(target)).default;
    } finally {
      process.chdir(previousCwd);
    }
  });
  loadQueue = run.catch(() => undefined);
  return run;
}

/** Every string inside a value, such as the file contents of a `defineSkill({ files })`. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(strings);
}

function stubStatusApi(): Array<{ url: string; init: RequestInit }> {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal("fetch", async (target: string | URL | Request, init: RequestInit = {}) => {
    if (target instanceof Request) {
      const body = await target.clone().text();
      requests.push({
        url: target.url,
        init: { method: target.method, headers: target.headers, body: body || undefined, ...init },
      });
    } else {
      requests.push({ url: String(target), init });
    }
    return Response.json({ status: "status-api-response" });
  });
  return requests;
}

/** Validates input the way eve does: Standard Schema (Zod and others) or plain JSON Schema. */
// oxlint-disable-next-line typescript/no-explicit-any -- graded modules are untyped.
async function input(tool: any, value: unknown): Promise<any> {
  const standard = tool.inputSchema?.["~standard"];
  if (typeof standard?.validate === "function") {
    const result = await standard.validate(value);
    if (result.issues) throw new Error(`The tool schema rejected ${JSON.stringify(value)}.`);
    return result.value;
  }
  return value;
}

function session() {
  return {
    id: "session-1",
    auth: {
      current: {
        authenticator: "local-dev",
        principalId: "engineer",
        principalType: "user",
        attributes: {},
      },
    },
  };
}

function toolContext() {
  return { session: session(), callId: "call-1", abortSignal: new AbortController().signal };
}
