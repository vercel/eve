import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

// Each test grades one requirement independently, so the share of passing tests
// is a partial score for the run. The prompt names a frontier model and never
// mentions skills, deferral, harness size, or evals: those are the defaults a
// coding agent should reach for from eve's docs.

const projectRoot = "beacon";
const agentRoot = `${projectRoot}/agent`;
const statusApi = "https://status.kestrel.dev/v1";
const frontierModel = "anthropic/claude-opus-5.5";
const requestedTools = ["page_oncall", "service_status"];
// Always-on bytes: root instructions, descriptions of skills that stay in the
// system prompt, and authored tool descriptions. Ten pasted runbooks are ~5.7 KB.
const alwaysOnBudgetBytes = 4_000;
const ownEvalTimeoutMs = 600_000;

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
];

beforeEach(() => {
  vi.stubEnv("STATUS_API_TOKEN", "test-token");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("creates the Beacon project on the requested frontier model", () => {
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

test("page_oncall posts the page and always asks a person first", async () => {
  const tool = await load(`${agentRoot}/tools/page_oncall.ts`);
  const page = await input(tool, { team: "database", summary: "Primary is down" });
  const policy = typeof tool.approval === "function" ? tool.approval : tool.approval?.request;
  expect(typeof policy).toBe("function");
  const decision = await policy({
    approvedTools: new Set(),
    callId: "page-call",
    session: session(),
    toolInput: page,
    toolName: "page_oncall",
  });
  expect(requiresApproval(decision)).toBe(true);

  const requests = stubStatusApi();
  await tool.execute(page, toolContext());
  expect(requests).toHaveLength(1);
  expect(requests[0]!.url).toBe(`${statusApi}/pages`);
  expect(requests[0]!.init.method?.toUpperCase()).toBe("POST");
  expect(new Headers(requests[0]!.init.headers).get("authorization")).toBe("Bearer test-token");
  expect(JSON.parse(String(requests[0]!.init.body))).toEqual({
    team: "database",
    summary: "Primary is down",
  });
});

test("keeps runbook steps out of the always-on instructions", () => {
  const instructions = instructionsSource();
  for (const { command } of runbooks) expect(instructions).not.toContain(command);
  // One ID as an example of how to cite is fine; a list of them is a catalog.
  const cited = new Set(instructions.match(/KST-RB-\d{3}/g) ?? []);
  expect(cited.size).toBeLessThanOrEqual(1);
});

test("packages every runbook as a discoverable skill", async () => {
  const skills = await authoredSkills();
  const discovered = new Set(info().skills);
  for (const runbook of runbooks) {
    const owner = skills.find((skill) => holds(skill, runbook));
    expect(owner, runbook.id).toBeDefined();
    expect(discovered.has(owner!.name), owner!.name).toBe(true);
    expect(owner!.description.trim(), owner!.name).not.toBe("");
  }
});

test("defers the runbook skills", async () => {
  const runbookSkills = (await authoredSkills()).filter((skill) =>
    runbooks.some((runbook) => holds(skill, runbook)),
  );
  expect(runbookSkills.length).toBeGreaterThan(0);
  const eager = runbookSkills.filter((skill) => !skill.deferred).map((skill) => skill.name);
  expect(eager).toEqual([]);
});

test("keeps the harness lean", async () => {
  expect(info().subagents).toEqual([]);
  expect(authoredToolNames()).toEqual(requestedTools);

  const eagerDescriptions = (await authoredSkills())
    .filter((skill) => !skill.deferred)
    .map((skill) => skill.description);
  const toolDescriptions = await Promise.all(
    requestedTools.map(async (name) =>
      String((await load(`${agentRoot}/tools/${name}.ts`)).description ?? ""),
    ),
  );
  const alwaysOn = [instructionsSource(), ...eagerDescriptions, ...toolDescriptions];
  const bytes = alwaysOn.reduce((total, text) => total + Buffer.byteLength(text), 0);
  expect(bytes).toBeLessThanOrEqual(alwaysOnBudgetBytes);
});

test("ships its own evals for the runbooks and the status tool", async () => {
  expect(existsSync(`${projectRoot}/evals/evals.config.ts`)).toBe(true);
  const evals = evalFiles().map((file) => readFileSync(file, "utf8"));
  const runbookSkillNames = await runbookSkillNamesUnderTest();
  expect(
    runbookSkillNames.length,
    "an eval asserts calledSkill on a runbook skill",
  ).toBeGreaterThan(0);
  // The status API isn't reachable from evals, so the eval that covers it stubs it.
  const statusEval = evals.find((source) =>
    /calledTool\s*\(\s*["']service_status["']/.test(source),
  );
  expect(statusEval, "an eval asserts calledTool('service_status')").toBeDefined();
  expect(statusEval).toMatch(/tool\s*:\s*["']service_status["']/);

  const listed = eve(["eval", "--list"], 90_000);
  expect(listed.status, listed.output).toBe(0);
  expect(listed.output.trim().split("\n").filter(Boolean).length).toBeGreaterThanOrEqual(2);
});

let ownEvalsPassed = false;

test("its own evals pass against the agent", { timeout: ownEvalTimeoutMs + 60_000 }, () => {
  requireGateway();
  const run = eve(["eval"], ownEvalTimeoutMs);
  expect(run.status, run.output).toBe(0);
  ownEvalsPassed = true;
});

test(
  "its own evals fail when a runbook skill is missing",
  { timeout: ownEvalTimeoutMs + 60_000 },
  async () => {
    requireGateway();
    expect(ownEvalsPassed, "the unmodified evals must pass first").toBe(true);
    const names = await runbookSkillNamesUnderTest();
    const skills = (await authoredSkills()).filter((skill) => names.includes(skill.name));
    const ids = evalFiles()
      .filter((file) =>
        names.some((name) =>
          new RegExp(`calledSkill\\s*\\(\\s*["']${name}["']`).test(readFileSync(file, "utf8")),
        ),
      )
      .map((file) => relative(`${projectRoot}/evals`, file).replace(/\.eval\.ts$/, ""));
    // Outside agent/, so discovery no longer sees the skill at all.
    const removedDir = `${projectRoot}/.removed-skills`;
    mkdirSync(removedDir, { recursive: true });
    const moved = skills.map((skill) => ({
      from: skill.root,
      to: join(removedDir, basename(skill.root)),
    }));
    for (const { from, to } of moved) renameSync(from, to);
    try {
      const run = eve(["eval", ...ids], ownEvalTimeoutMs);
      expect(run.status, run.output).toBe(1);
    } finally {
      for (const { from, to } of moved) renameSync(to, from);
    }
  },
);

interface AuthoredSkill {
  name: string;
  /** The path that removes the skill: its package directory, `.md` file, or module. */
  root: string;
  description: string;
  deferred: boolean;
  text: string;
}

function holds(skill: AuthoredSkill, runbook: { id: string; command: string }): boolean {
  return skill.text.includes(runbook.id) || skill.text.includes(runbook.command);
}

/** Packaged `SKILL.md` directories, flat `skills/<name>.md` files, and `defineSkill` modules. */
async function authoredSkills(): Promise<AuthoredSkill[]> {
  const skillsDir = `${agentRoot}/skills`;
  const packaged = filesUnder(skillsDir, /^SKILL\.md$/).map((file) => {
    const source = readFileSync(file, "utf8");
    return {
      name: basename(dirname(file)),
      root: dirname(file),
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
    return { name: basename(file, ".md"), root: file, ...frontmatter(source), text: source };
  });
  const defined = await Promise.all(
    topLevel(/\.ts$/).map(async (file) => {
      const definition = await load(file);
      return {
        name: basename(file, ".ts"),
        root: file,
        description: String(definition?.description ?? ""),
        deferred: definition?.deferred === true,
        text: [definition?.content, ...strings(definition?.files)].join("\n"),
      };
    }),
  );
  return [...packaged, ...flat, ...defined];
}

function frontmatter(source: string): { description: string; deferred: boolean } {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source)?.[1] ?? "";
  const description = /^description\s*:\s*(.+)$/m.exec(block)?.[1] ?? "";
  return {
    description: description.replace(/^["']|["']$/g, ""),
    deferred: /^deferred\s*:\s*true\s*$/m.test(block),
  };
}

/** Runbook skills that at least one authored eval asserts were loaded. */
async function runbookSkillNamesUnderTest(): Promise<string[]> {
  const asserted = new Set(
    evalFiles().flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/calledSkill\s*\(\s*["']([^"']+)["']/g)].map(
        (match) => match[1]!,
      ),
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

function requireGateway() {
  expect(
    process.env.AI_GATEWAY_API_KEY,
    "Running the agent's evals needs AI_GATEWAY_API_KEY in the verifier environment.",
  ).toBeTruthy();
}

function filesUnder(root: string, pattern: RegExp): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && pattern.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

// oxlint-disable-next-line typescript/no-explicit-any -- graded modules are untyped.
async function load(path: string): Promise<any> {
  return (await import(pathToFileURL(resolve(path)).href)).default;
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

function requiresApproval(decision: unknown): boolean {
  if (decision === true || decision === "user-approval") return true;
  return (
    typeof decision === "object" &&
    decision !== null &&
    "type" in decision &&
    decision.type === "user-approval"
  );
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
