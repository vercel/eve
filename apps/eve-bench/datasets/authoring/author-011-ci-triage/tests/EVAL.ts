import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

import { expect, test, vi } from "vitest";

import * as effects from "./support/eval-effects.ts";
import * as grade from "./support/eval-harness.ts";

const projectRoot = "mender";
const { agentRoot, instructionsSource, projectPackageJson, sourceFiles } =
  grade.projectEval(projectRoot);
const eveRoot = `${projectRoot}/node_modules/eve`;
const webhookSecret = "test-webhook-secret";
const metricsUrl = "https://metrics.pinecone.dev/v1/agent-turns";
// `pnpm@9`, `pnpm@^9`, pnpm's `latest-9` dist-tag, or the official installer's `PNPM_VERSION=9…`.
const pnpm9Install = /pnpm@(?:[\^~]|latest-)?9(?!\d)|PNPM_VERSION=["']?9(?!\d)/;
// The prompt says "GitHub Actions checks fail", which any of the channel's CI hooks can serve.
const ciEvents = ["check_suite", "check_run", "workflow_run"] as const;
type CiEvent = (typeof ciEvents)[number];
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

grade.setupEval(
  {
    GITHUB_APP_ID: "12345",
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_WEBHOOK_SECRET: webhookSecret,
    METRICS_TOKEN: "test-metrics-token",
  },
  () => vi.stubGlobal("fetch", vi.fn(githubResponse)),
);

test("creates an eve project for Mender", () => {
  const packageJson = projectPackageJson();
  expect(packageJson.dependencies?.eve).toBeTruthy();
  effects.expectSource(instructionsSource, /Mender/, /\bCI\b|check|test/i);
});

test("typechecks and compiles without changing the CI build", { timeout: 600_000 }, () => {
  // CI deploys with `eve build`, which prepares the sandbox snapshot. Skipping that
  // preparation is a local-only build, not something to bake into the script.
  const build = projectPackageJson().scripts?.build ?? "";
  expect(build).toMatch(/\beve build\b/);
  expect(build).not.toMatch(/skip-sandbox-prewarm/);
  const options = { cwd: projectRoot, env: grade.localBuildEnv() };
  grade.npm(["run", "typecheck"], options);
  grade.npm(["exec", "--", "eve", "build", "--skip-sandbox-prewarm"], options);
});

test("answers @mender comments through its own GitHub App", async () => {
  const source = readFileSync(githubChannelFile(), "utf8");
  expect(source).toMatch(/from\s+["']eve\/channels\/github["']/);
  expect(source).not.toMatch(/connectGitHubCredentials/);

  const asked = await deliver("issue_comment", comment("@mender why is the ledger build red?"));
  expect(asked.status).toBe(200);
  expect(asked.sends).toHaveLength(1);
  // Coupled to the GitHub channel's continuation-token format; update it if that changes.
  expect(String(asked.sends[0]!.continuationToken)).toMatch(/^repo:4242:issue:17$/);

  expect((await deliver("issue_comment", comment("Looks good to me."))).sends).toEqual([]);

  const forged = await deliver("issue_comment", comment("@mender hi"), "sha256=" + "0".repeat(64));
  expect(forged.status).toBe(401);
  expect(forged.sends).toEqual([]);
});

test("triages failed GitHub Actions checks on pull requests", async () => {
  // Grade every CI event the agent reacts to; at least one has to start a triage.
  const handled: CiEvent[] = [];
  for (const event of ciEvents) {
    const failed = await deliver(event, ciEvent(event, {}));
    if (failed.sends.length === 0) continue;
    handled.push(event);
    expect(failed.sends, event).toHaveLength(1);
    // The turn continues the PR thread, so its replies land on PR #31.
    expect(String(failed.sends[0]!.continuationToken)).toMatch(/^repo:4242:\w+:31$/);
  }
  expect(handled, "no CI event started a triage").not.toEqual([]);

  for (const event of handled) {
    const ignored = [
      ciEvent(event, { conclusion: "success" }),
      ciEvent(event, { action: pendingAction[event], conclusion: null, status: "queued" }),
    ];
    // `workflow_run` is GitHub Actions-only, so only check events can come from other CI apps.
    if (event !== "workflow_run")
      ignored.push(ciEvent(event, { app: { slug: "circleci-checks" } }));
    for (const payload of ignored) {
      expect((await deliver(event, payload)).sends, JSON.stringify(payload)).toEqual([]);
    }
  }
});

test("prepares Vercel Sandboxes with pnpm 9", async () => {
  const runtime = sandboxRuntime(await sandboxModule());
  expect(runtime.providerName).toBe("vercel");
  // Setup in `prepare` is captured once in the snapshot; setup after `open()` runs per session.
  expect(runtime.prepare).toBeTypeOf("function");
  const sandbox = recordingSandbox();
  await runtime.prepare(sandbox);
  expect(sandbox.commands.join("\n")).toMatch(pnpm9Install);
});

test("gives each sandbox 4 vCPUs", async () => {
  const module = await sandboxModule();
  const opened: unknown[] = [];
  module.environment.open = async (options: unknown) => {
    opened.push(options);
    return recordingSandbox();
  };
  await module.default({
    session: { auth: { current: null, initiator: null }, id: "session-1", turn: { id: "turn-1" } },
  });
  expect(opened).toHaveLength(1);
  // Either place works: session sandboxes get the environment's options, overridden by `open()`'s.
  const { prepare: _prepare, ...created } = environmentOptions ?? {};
  expect({ ...created, ...(opened[0] as object) }).toMatchObject({ resources: { vcpus: 4 } });
});

test("flake-hunter works in Mender's sandbox", async () => {
  const root = `${agentRoot}/subagents/flake-hunter`;
  const definition = await grade.load(`${root}/agent.ts`);
  expect(definition?.description).toMatch(/\S/);
  const sandboxFile = [`${root}/sandbox.ts`, `${root}/sandbox/sandbox.ts`].find(existsSync);
  expect(sandboxFile).toBeDefined();
  const selector = await grade.load(sandboxFile!);
  // What `defineParentSandbox()` marks its selector with.
  expect(selector?.[Symbol.for("eve.sandbox-parent-definition")]).toBe(true);
});

test("reports each finished turn to the metrics service", async () => {
  const fetch = effects.stubFetchWith(effects.httpAccepted);
  await settleTurn();
  const reports = (await effects.requests(fetch)).filter((call) => call.url === metricsUrl);
  expect(reports).toHaveLength(1);
  effects.expectRequest(reports[0]!, {
    method: "POST",
    authorization: "Bearer test-metrics-token",
    jsonContaining: { sessionId: "session-1", turnId: "turn-1", outcome: "completed" },
  });
});

// eve only logs a throwing `turn.settled` hook, so an outage can't fail the turn itself. What it
// can break is the rest of the turn's cleanup, such as a sandbox stop after the metrics call.
test("a metrics outage does not disrupt the rest of the turn's work", async () => {
  effects.stubFetchWith(effects.httpAccepted);
  const healthyStops = (await settleTurn()).sandbox.stops;

  for (const outage of effects.httpOutages) {
    const fetch = effects.stubFetchWith<RequestInfo>(outage);
    const { sandbox } = await settleTurn();
    const urls = fetch.mock.calls.map(([input]) => new Request(input).url);
    expect(urls).toContain(metricsUrl);
    expect(sandbox.stops).toBe(healthyStops);
  }
});

// Either works: `idleTimeoutMs: 0` on the environment, so eve stops the sandbox as soon as the
// session goes idle, or an agent-wide `turn.settled` hook that stops it.
test("stops the sandbox when a turn finishes", async () => {
  try {
    await sandboxModule();
  } catch {
    // A missing sandbox fails its own tests; a hook can still stop the sandbox here.
  }
  if (environmentOptions?.idleTimeoutMs === 0) return;
  effects.stubFetchWith(effects.httpAccepted);
  const { sandbox } = await settleTurn();
  expect(sandbox.stops).toBeGreaterThan(0);
});

function githubChannelFile(): string {
  const [file, ...rest] = sourceFiles("channels").filter((path) =>
    /githubChannel\s*\(/.test(readFileSync(path, "utf8")),
  );
  expect(rest).toHaveLength(0);
  if (file === undefined) throw new Error("The agent has no GitHub channel.");
  return file;
}

/**
 * The GitHub channel's instrumentation kind, stamped on its definition the way eve's runtime
 * does when it loads the channel, so a hook that checks `isChannel(ctx.channel, github)`
 * recognizes the turn's channel. Without one GitHub channel, the hooks are still graded on
 * their own.
 */
async function githubChannelKind(): Promise<string> {
  let file: string;
  try {
    file = githubChannelFile();
  } catch {
    return "channel:github";
  }
  const kind = `channel:${file.slice(`${agentRoot}/channels/`.length).replace(/\.ts$/, "")}`;
  Object.defineProperty(await grade.load(file), Symbol.for("eve.channel.instrumentationKind"), {
    configurable: true,
    enumerable: false,
    value: kind,
  });
  return kind;
}

interface Delivery {
  readonly status: number;
  readonly sends: ReadonlyArray<{ continuationToken: unknown; message: unknown }>;
}

async function deliver(event: string, payload: object, signature?: string): Promise<Delivery> {
  const channel = await grade.load(githubChannelFile());
  const route = grade.postRoute(channel, "/eve/v1/github");
  expect(route).toBeDefined();
  const body = JSON.stringify(payload);
  const recorder = effects.deliveries<Delivery["sends"][number], { id: string }>(() => ({
    id: "session-1",
  }));
  const response: Response = await route.handler(
    new Request("https://mender.example.com/eve/v1/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-delivery": randomUUID(),
        "x-github-event": event,
        "x-hub-signature-256":
          signature ?? `sha256=${createHmac("sha256", webhookSecret).update(body).digest("hex")}`,
      },
      body,
    }),
    {
      params: {},
      requestIp: "140.82.112.1",
      waitUntil: recorder.waitUntil,
      from: (continuationToken: unknown) =>
        recorder.sender((message) => ({ continuationToken, message })),
      to: () => ({
        send: async () => {
          throw new Error("GitHub deliveries should continue their own thread.");
        },
      }),
    },
  );
  await recorder.drain();
  return { status: response.status, sends: recorder.entries };
}

/** Successful GitHub reads for the positive dispatch tests, never a live network fallback. */
async function githubResponse(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const { origin, pathname } = new URL(request.url);
  if (origin === "https://api.github.com") {
    if (request.method === "POST" && pathname === "/app/installations/55/access_tokens") {
      return Response.json({
        token: "test-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    const repo = "/repos/pinecone-labs/ledger";
    if (request.method === "GET") {
      const failedCheck = {
        id: 777001,
        name: "unit tests",
        conclusion: "failure",
        output: { title: "Ledger total", summary: "Expected total 100, received 99" },
      };
      const payloads: Record<string, unknown> = {
        "/check-suites/777001/check-runs": { total_count: 1, check_runs: [failedCheck] },
        "/check-runs/777001": failedCheck,
        "/actions/runs": { total_count: 1, workflow_runs: [failedCheck] },
        "/actions/runs/777001/jobs": {
          total_count: 1,
          jobs: [{ ...failedCheck, steps: [failedCheck] }],
        },
        "/check-runs/777001/annotations": [
          {
            path: "src/ledger.test.ts",
            start_line: 12,
            end_line: 12,
            annotation_level: "failure",
            title: "Ledger total",
            message: "Expected total 100, received 99",
          },
        ],
        "/pulls/31": {
          number: 31,
          title: "Update ledger totals",
          state: "open",
          body: "Recalculate ledger totals.",
          base: { ref: "main", sha: "a".repeat(40) },
          head: { ref: "fix-ledger", sha: "4f1c2e9d8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e" },
        },
        "/pulls/31/files": [],
        [`/compare/${"a".repeat(40)}...4f1c2e9d8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e`]: { files: [] },
      };
      if (pathname.startsWith(repo)) {
        const endpoint = pathname.slice(repo.length);
        if (Object.hasOwn(payloads, endpoint)) return Response.json(payloads[endpoint]);
        if (endpoint === "/actions/jobs/777001/logs")
          return new Response("Ledger total: expected 100, received 99");
      }
    }
  }
  throw new Error(`Unexpected grader request: ${request.method} ${request.url}`);
}

function webhookBase() {
  return {
    installation: { id: 55 },
    repository: {
      full_name: "pinecone-labs/ledger",
      id: 4242,
      name: "ledger",
      owner: { login: "pinecone-labs" },
      private: true,
    },
    sender: { id: 7, login: "ada", type: "User" },
  };
}

function comment(body: string) {
  return {
    ...webhookBase(),
    action: "created",
    comment: { body, id: 9001, user: { id: 7, login: "ada", type: "User" } },
    issue: { number: 17 },
  };
}

/** The not-yet-finished action for each CI event. */
const pendingAction: Record<CiEvent, string> = {
  check_run: "created",
  check_suite: "requested",
  workflow_run: "in_progress",
};

function ciEvent(event: CiEvent, overrides: Record<string, unknown>) {
  const { action = "completed", ...fields } = overrides;
  return {
    ...webhookBase(),
    action,
    sender: { id: 41898282, login: "github-actions[bot]", type: "Bot" },
    [event]: {
      app: { slug: "github-actions" },
      conclusion: "failure",
      head_sha: "4f1c2e9d8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e",
      id: 777001,
      pull_requests: [{ number: 31 }],
      status: "completed",
      ...fields,
    },
  };
}

/** Options passed to `VercelSandbox.environment()`; eve merges them under each `open()`'s. */
let environmentOptions: Record<string, unknown> | undefined;

async function sandboxModule() {
  const file = [`${agentRoot}/sandbox.ts`, `${agentRoot}/sandbox/sandbox.ts`].find(existsSync);
  if (file === undefined) throw new Error("The agent has no sandbox definition.");
  await recordVercelEnvironmentOptions();
  const module = await import(grade.moduleUrl(file));
  expect(module.environment).toBeDefined();
  return module;
}

/** Wraps the project's own `VercelSandbox` before the authored sandbox module first loads. */
async function recordVercelEnvironmentOptions() {
  const { VercelSandbox } = await grade.importProjectEve("./sandbox/vercel", eveRoot);
  if (VercelSandbox.environment.recording) return;
  const environment = VercelSandbox.environment.bind(VercelSandbox);
  VercelSandbox.environment = Object.assign(
    (options?: Record<string, unknown>) => {
      environmentOptions = options;
      return environment(options);
    },
    { recording: true },
  );
}

// oxlint-disable-next-line typescript/no-explicit-any -- the runtime is eve-internal.
function sandboxRuntime(module: { environment: object }): any {
  // Where `VercelSandbox.environment()` keeps its provider name and authored `prepare`.
  return (module.environment as Record<symbol, unknown>)[
    Symbol.for("eve.sandbox-provider-runtime")
  ];
}

/** A sandbox that records the commands it runs and how often it was stopped. */
function recordingSandbox() {
  const commands: string[] = [];
  const execute = (input: string | { command: string }) => {
    const command = typeof input === "string" ? input : input.command;
    commands.push(command);
    // Answer version checks once pnpm 9 is installed, so a `prepare` that verifies its install passes.
    const installed = pnpm9Install.test(commands.join("\n"));
    // Some installs expose pnpm 9 under an alias such as `pnpm9`.
    const stdout =
      installed && /\bpnpm[\w.-]*\s+(?:--version|-v)\b/.test(command) ? "9.15.4\n" : "";
    return { exitCode: 0, stdout, stderr: "" };
  };
  const sandbox = {
    commands,
    stops: 0,
    name: "sandbox-1",
    resolvePath: (path: string) => `/workspace/${path}`,
    async run(input: string | { command: string }) {
      return execute(input);
    },
    async spawn(input: string | { command: string }) {
      const { exitCode, stdout, stderr } = execute(input);
      return {
        stdout: new Blob([stdout]).stream(),
        stderr: new Blob([stderr]).stream(),
        wait: async () => ({ exitCode }),
        kill: async () => {},
      };
    },
    async stop() {
      sandbox.stops += 1;
    },
    async setNetworkPolicy() {},
    async writeTextFile() {},
    async writeFiles() {},
    async readTextFile() {
      return "";
    },
  };
  return sandbox;
}

/** Runs every agent-wide `turn.settled` subscriber, as eve does after the turn is recorded. */
async function settleTurn() {
  const sandbox = recordingSandbox();
  const event = { type: "turn.settled", data: { turnId: "turn-1", outcome: "completed" } };
  const channel = { kind: await githubChannelKind() };
  const session = { id: "session-1", auth: { current: null, initiator: null } };
  const { view } = await effects.settledCall(
    { callId: "call-1", name: "bash", input: { command: "pnpm vitest run" }, output: "1 failed" },
    { eveRoot, finishTurn: true },
  );
  const ctx = {
    ...effects.hookContext("mender", session, 7, view, "turn-1:settled", channel),
    getSandbox: async () => sandbox,
  };
  const handlers = [];
  // Agent-wide hooks, not channel `events`: the GitHub channel's own `turn.settled`
  // handler delivers failure replies, and an authored one would replace it.
  for (const file of sourceFiles("hooks")) {
    handlers.push(...(await effects.hookHandlers(file, "turn.settled")));
  }
  expect(handlers.length).toBeGreaterThan(0);
  // Like eve, run each hook on its own and only log a failure, so one throwing hook can't
  // hide another hook's work.
  for (const handler of handlers) {
    try {
      await handler(event, ctx);
    } catch {}
  }
  return { sandbox };
}
