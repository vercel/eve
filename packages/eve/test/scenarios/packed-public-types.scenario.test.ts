import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, it } from "vitest";
import { runPnpmCommand } from "#testing/process-cli/run-pnpm-command.js";
import { useTemporaryDirectories } from "#testing/use-temporary-app-roots.js";

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const temporary = useTemporaryDirectories();
const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const frameworkRequires = ["next", "nuxt"].map((name) =>
  createRequire(join(root, "apps/frameworks", name, "package.json")),
);
const manifest = JSON.parse(await readFile(join(root, "packages/eve/package.json"), "utf8")) as {
  exports: Record<string, string | { types?: string }>;
};

const integrations: Record<string, readonly string[]> = {
  "eve/react": ["react", "@types/react"],
  "eve/vue": ["vue"],
  "eve/svelte": ["svelte"],
  "eve/solid": ["solid-js"],
  "eve/sveltekit": ["vite"],
  "eve/tanstack": ["vite"],
  "eve/vite": ["vite"],
  "eve/next": [
    "next",
    "react",
    "react-dom",
    "@types/react",
    "@types/react-dom",
    "@opentelemetry/api",
  ],
  "eve/nuxt": ["nuxt", "@nuxt/kit", "@nuxt/schema", "vue", "vite"],
  "eve/channels/chat-sdk": ["chat"],
  "eve/channels/linq": ["chat", "@linqapp/sdk"],
  "eve/channels/photon": ["chat"],
  "eve/sandbox/just-bash": ["just-bash"],
  "eve/experimental/sandbox/just-bash": ["just-bash"],
  "eve/instrumentation/otel": ["@opentelemetry/api"],
};
const entries = Object.entries(manifest.exports)
  .filter(
    ([name, value]) =>
      !name.startsWith("./internal") && typeof value === "object" && value.types?.endsWith(".d.ts"),
  )
  .map(([name]) => (name === "." ? "eve" : `eve${name.slice(1)}`));
for (const entry of Object.keys(integrations))
  if (!entries.includes(entry)) throw new Error(`Stale peer matrix entry: ${entry}`);
const groups = [
  {
    name: "core",
    entries: entries.filter((entry) => !Object.hasOwn(integrations, entry)),
    peers: [] as readonly string[],
  },
  ...Object.entries(integrations)
    .filter(([entry]) => entries.includes(entry))
    .map(([entry, peers]) => ({ name: entry, entries: [entry], peers })),
];

const sessionConsumer = `
import { createAgent, type AgentConfig } from "eve/experimental/agent";
import { createAgent as createBrowserAgent } from "eve/experimental/agent/browser";
import { indexedDb, kv, vercel, type SessionStorage } from "eve/experimental/agent/storage";
import type { DeliveryResult } from "eve/sessions";
import { Client, SessionStore } from "eve/client";
import type { SessionStoreSnapshot } from "eve/client";
import { emptySessionView, foldEvents, calls } from "eve/events";
import type { RequestStatus } from "eve/events";
import type { Delivery, SessionReader } from "eve/sessions";
import { sessions as serverSessions, type PrewarmSessionResult, type SessionEndOptions } from "eve/server";
import type { ChannelContext } from "eve/channels";
import { z } from "zod";
import { defineAgent, type AgentWorkflowVmDefinition } from "eve";
import { createHook, sleep, createWebhook, FatalError, RetryableError, getWorkflowMetadata, getStepMetadata } from "eve/workflow";
import {
  lock,
  LockConcurrencyTooHighError,
  LockFailedError,
  LockLostError,
  LockWaitlistFullError,
  rateLimit,
  RateLimitMaxWaitError,
  type LockOptions,
  type LockReleaseResult,
  type LockSlot,
  type RateLimitOptions,
} from "eve/experimental/workflow";
import { start, getRun, resumeHook, type WorkflowRun } from "eve/workflow/api";
import { eveChannel, eveVercelOidc, type EveAuthFn } from "eve/channels/eve";
import { vercelOidc } from "eve/channels/auth";
const inline = { model: "example/model", tools: {} } satisfies AgentConfig;
// @ts-expect-error Filesystem agents must still declare their tools on disk.
defineAgent(inline);
// @ts-expect-error An embedded agent must have a real definition or loader.
createAgent(42);
// @ts-expect-error A resolver must return an agent, not an arbitrary value.
createAgent(async () => false);
// @ts-expect-error Browser agents cannot install server hooks.
createBrowserAgent({ model: "example/model", hooks: [] });
// @ts-expect-error Channel registration requires a server.
createBrowserAgent(inline, { channels: {} });
createBrowserAgent(inline, { storage: indexedDb("demo") });
declare const adapter: SessionStorage;
createAgent(inline, { storage: kv(adapter) });
// @ts-expect-error Empty encryption settings must not silently allow plaintext.
kv(adapter, { encryption: {} });
// @ts-expect-error Inline execution has no filesystem build settings.
createAgent({ model: "example/model", build: {} });
const embedded = createAgent(async (sessionId) => ({ ...inline, instructions: sessionId }), { storage: vercel() });
async function runEmbedded() {
  const result: DeliveryResult<{ ok: boolean }> = await embedded.run("hello", {
    outputSchema: z.object({ ok: z.boolean() }), sessionId: "s", deliveryId: "d",
  });
  const reply: string | undefined = result.reply;
  await embedded.close();
}
const stubAuth: EveAuthFn = eveVercelOidc({
  subjects: [{ subject: "owner:acme:project:eval-runner:environment:production", allowToolStubs: true }],
});
eveChannel({ auth: [vercelOidc(), stubAuth] });
// @ts-expect-error Generic OIDC authenticates identities, not eve-channel permissions.
vercelOidc({ subjects: [{ subject: "eval-runner", allowToolStubs: true }] });
// @ts-expect-error Hook storage records are not part of eve's Workflow API.
import { getHookByToken } from "eve/workflow/api";
// @ts-expect-error Bare Workflow imports are no longer declared by eve.
import { sleep as bareSleep } from "workflow";
async function durable() {
  "use workflow";
  using hook = createHook<{ approved: boolean }>({ token: "approval" });
  const answer: { approved: boolean } = await hook;
  const limitOptions: RateLimitOptions = { key: "approval", limit: 10, period: "1m", maxWait: "5s", burst: 2 };
  try {
    await rateLimit(limitOptions);
  } catch (error) {
    if (RateLimitMaxWaitError.is(error)) {
      const _key: string = error.key;
      const _at: Date | undefined = error.wouldAcquireAt;
      void _key;
      void _at;
    }
  }
  const vmMode: AgentWorkflowVmDefinition = "quickjs";
  defineAgent({ model: "openai/gpt-5.4", experimental: { workflow: { vm: vmMode } } });
  const lockOptions: LockOptions = { concurrency: 2, lease: "10m" };
  try {
    const slot: LockSlot = await lock("approval", lockOptions);
    const releaseResult: LockReleaseResult = await slot.release();
    void releaseResult.released;
    void releaseResult.leaseExpired;
  } catch (error) {
    if (LockLostError.is(error)) {
      const _token: number = error.fencingToken;
      void _token;
    } else if (LockWaitlistFullError.is(error) || LockFailedError.is(error)) {
      void error.key;
    } else if (LockConcurrencyTooHighError.is(error)) {
      void error.maxConcurrency;
    }
  }
  // @ts-expect-error Reserved key opt-in is internal to Workflow SDK libraries.
  await lock("approval", { allowReservedKey: true });
  await sleep("1s");
  return answer.approved;
}
async function retryableStep() {
  "use step";
  const { stepId, attempt, maxAttempts }: { stepId: string; attempt: number; maxAttempts: number } = getStepMetadata();
  if (attempt >= maxAttempts) throw new FatalError("Step " + stepId + " gave up.");
  throw new RetryableError("Please try again.", { retryAfter: "5s" });
}
async function launch() {
  const run: WorkflowRun<boolean> = await start(durable);
  const approved: boolean = await run.returnValue;
  await resumeHook("approval", { approved: true });
  // @ts-expect-error Runs started by eve stay on the agent's own deployment.
  await start(durable, [], { deploymentId: "latest" });
  const status: "pending" | "running" | "completed" | "failed" | "cancelled" = await getRun(run.runId).status;
}
// @ts-expect-error Shared contracts have one home, eve/sessions.
import type { Delivery as OldDelivery } from "eve/client";
// @ts-expect-error Routing is on ChannelContext, not a session-shaped handle.
import type { SessionHandle } from "eve/channels";
// @ts-expect-error Operations are declared by concrete authorized handles.
import type { SessionOperations } from "eve/channels";
const view = foldEvents(emptySessionView(), []);
const observed = calls(view, { kind: "tool" });
// @ts-expect-error The view has no table escape hatch.
view.calls;
// @ts-expect-error Query collections are immutable.
observed.push(observed[0]!);
for (const call of observed) {
  // @ts-expect-error Observations cannot edit the fold.
  call.name = "edited";
  if (call.state === "failed") { const message: string = call.error.message; }
}
declare const snapshot: SessionStoreSnapshot;
// @ts-expect-error Transient previews are queried, not a public dictionary.
snapshot.previews;
declare const reader: SessionReader;
// @ts-expect-error Reading a session does not grant command authority.
reader.cancel();
declare const channel: ChannelContext;
channel.continuation?.alias("thread");
const id: string = channel.session.id;
// @ts-expect-error Information does not carry routing authority.
channel.session.continuation;
declare const delivery: Delivery<{ ok: boolean }>;
// @ts-expect-error A receipt is not its read or a status acknowledgment.
delivery.status;
delivery.stream({ signal: new AbortController().signal });
async function result() {
  const result = await delivery.result();
  const status: RequestStatus = result.status;
  if (result.status === "failed") { const message: string = result.error.message; }
  const ok: boolean | undefined = result.data?.ok;
  // @ts-expect-error Ordinary results do not retain event logs.
  result.events;
}
async function inferred(client: Client, store: SessionStore) {
  const schema = z.object({ ok: z.boolean() });
  const receipt = await client.sessions.attach("session").send("hello", { outputSchema: schema });
  const fromStore = await store.send({ message: "hello", outputSchema: schema });
  const a: boolean | undefined = (await receipt.result()).data?.ok;
  const b: boolean | undefined = (await fromStore.result()).data?.ok;
  const serverReader: SessionReader = serverSessions.attach("session");
  const endOptions: SessionEndOptions = { reason: "cleanup" };
  const ended: Delivery = await serverSessions.end("session", endOptions);
  const prewarmed: PrewarmSessionResult = await serverSessions.prewarm("session");
  void serverReader;
  void ended;
  void prewarmed;
}
`;

function version(name: string): string {
  for (const resolver of [require, ...frameworkRequires]) {
    const paths = [
      ...(resolver.resolve.paths(name) ?? []),
      join(root, "node_modules/.pnpm/node_modules"),
    ];
    for (const path of paths) {
      try {
        return (
          JSON.parse(readFileSync(join(path, name, "package.json"), "utf8")) as { version: string }
        ).version;
      } catch {}
    }
  }
  throw new Error(
    `Missing installed test prerequisite ${name}; keep the peer matrix aligned with the workspace.`,
  );
}

describe("packed public declarations", () => {
  it.each(groups)(
    "typechecks $name with strict library checks and no workspace links",
    async (group) => {
      const app = await temporary("eve-packed-public-types-");
      const tarball = process.env.EVE_SCENARIO_EVE_TARBALL_PATH;
      if (!tarball) throw new Error("Scenario setup did not pack eve.");
      const dependencies = Object.fromEntries(
        ["ai", "zod", "@types/node", "@types/json-schema", ...group.peers].map((name) => [
          name,
          version(name),
        ]),
      );
      await writeFile(
        join(app, "package.json"),
        JSON.stringify({
          private: true,
          type: "module",
          dependencies: { eve: `file:${tarball}`, ...dependencies },
        }),
      );
      await writeFile(
        join(app, "pnpm-workspace.yaml"),
        "autoInstallPeers: false\nvirtualStoreType: project\n",
      );
      await runPnpmCommand({
        args: ["install", "--ignore-scripts", "--config.minimum-release-age=0"],
        cwd: app,
      });
      await writeFile(
        join(app, "consumer.ts"),
        group.entries
          .map((entry, index) =>
            entry === "eve/workflow-modules"
              ? `import "eve/workflow-modules";`
              : `import type * as Entry${index} from ${JSON.stringify(entry)};`,
          )
          .join("\n") + (group.name === "core" ? sessionConsumer : ""),
      );
      await writeFile(
        join(app, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            skipLibCheck: false,
            skipDefaultLibCheck: true,
            noEmit: true,
            types: group.name === "core" ? ["node", "eve/workflow-modules"] : ["node"],
            target: "ES2024",
            module: "NodeNext",
            lib: ["ES2024", "DOM", "DOM.Iterable"],
          },
          include: ["consumer.ts"],
        }),
      );
      try {
        await execute(
          process.execPath,
          [join(root, "node_modules/typescript/bin/tsc"), "-p", app],
          { maxBuffer: 2 * 1024 * 1024 },
        );
      } catch (error) {
        throw new Error(
          `${group.name} (${group.entries.join(", ")}):\n${(error as { stdout?: string }).stdout ?? String(error)}`,
          { cause: error },
        );
      }
      if (group.name === "core") {
        await writeFile(
          join(app, "cross-entrypoint.ts"),
          `
import { createAgent, createFetchHandler } from "eve/experimental/agent";
import { memory } from "eve/experimental/agent/storage";
import { defineHarness } from "eve/experimental/harness";
import { createTranscriptBlockState, reduceTranscriptBlocks, turns } from "eve/events";
import { webSearch } from "eve/tools/web_search";

const harness = defineHarness({
  next: () => ({ cancel: "policy-stop" }),
  request: async (ctx, below) => {
    const meta = ctx.turn?.metadata;
    void meta;
    const req = await below();
    return {
      ...req,
      headers: req.headers === undefined ? undefined : { ...req.headers, "x-check": "1" },
    };
  },
});

const agent = createAgent(
  {
    harness,
    instructions: "Cross-entrypoint consumer check.",
    model: "openai/gpt-5.4",
    tools: { search: webSearch({ provider: "exa" }) },
  },
  { storage: memory() },
);

export const handler = createFetchHandler(agent, {
  authorize: () => ({ id: "alice" }),
  beforeSend: (input) => ({ metadata: { ...input.metadata, seen: true } }),
  canAccessSession: () => true,
  onSessionCreated: async () => undefined,
  transformChildEvent: (line) => line,
});

export async function checkSnapshot(sessionId: string) {
  const snap = await agent.session(sessionId).snapshot();
  const allTurns = turns(snap.view);
  const blocks = snap.events.reduce(reduceTranscriptBlocks, createTranscriptBlockState());
  return { allTurns, blocks };
}
`,
        );
        await writeFile(
          join(app, "tsconfig.exact.json"),
          JSON.stringify({
            compilerOptions: {
              exactOptionalPropertyTypes: true,
              lib: ["ES2024", "DOM", "DOM.Iterable"],
              module: "NodeNext",
              moduleResolution: "NodeNext",
              noEmit: true,
              skipDefaultLibCheck: true,
              skipLibCheck: true,
              strict: true,
              target: "ES2024",
              types: ["node"],
            },
            include: ["cross-entrypoint.ts"],
          }),
        );
        try {
          await execute(
            process.execPath,
            [join(root, "node_modules/typescript/bin/tsc"), "-p", join(app, "tsconfig.exact.json")],
            { cwd: app, maxBuffer: 2 * 1024 * 1024 },
          );
        } catch (error) {
          throw new Error(
            `cross-entrypoint exactOptionalPropertyTypes:\n${(error as { stdout?: string }).stdout ?? String(error)}`,
            { cause: error },
          );
        }
        await execute(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `
          import assert from "node:assert/strict";
          import { createRequire } from "node:module";
          import { dirname, join } from "node:path";
          import { pathToFileURL } from "node:url";
          import { createHook } from "eve/workflow";
          import { getRun } from "eve/workflow/api";
          const require = createRequire(import.meta.url);
          const eve = dirname(require.resolve("eve/package.json"));
          const internal = (file) => import(pathToFileURL(join(eve, "dist/src/hosts/workflow/runtime", file)));
          assert.equal(createHook, (await internal("index.js")).createHook);
          assert.equal(getRun, (await internal("runtime.js")).getRun);
          for (const [subpath, name] of [
            ["schedules", "defineDynamicSchedules"],
            ["schedules", "schedules"],
            ["schedules/testing", "inMemoryScheduleProvider"],
            ["schedules/vercel", "vercelScheduleProvider"],
          ]) {
            const stable = await import("eve/" + subpath);
            const experimental = await import("eve/experimental/" + subpath);
            assert.equal(typeof stable[name], "function", name);
            assert.equal(experimental[name], stable[name], name);
          }
        `,
          ],
          { cwd: app },
        );
      }
    },
    180_000,
  );

  it("typechecks and loads core, browser client, Slack, and OTel in a clean consumer with no zod, @opentelemetry/api, or chat installed", async () => {
    const app = await temporary("eve-packed-clean-consumer-");
    const tarball = process.env.EVE_SCENARIO_EVE_TARBALL_PATH;
    if (!tarball) throw new Error("Scenario setup did not pack eve.");
    const dependencies = Object.fromEntries(
      ["ai", "@types/node", "@types/json-schema"].map((name) => [name, version(name)]),
    );
    await writeFile(
      join(app, "package.json"),
      JSON.stringify({
        private: true,
        type: "module",
        dependencies: { eve: `file:${tarball}`, ...dependencies },
      }),
    );
    await writeFile(
      join(app, "pnpm-workspace.yaml"),
      "autoInstallPeers: false\nvirtualStoreType: project\n",
    );
    await runPnpmCommand({
      args: ["install", "--ignore-scripts", "--config.minimum-release-age=0"],
      cwd: app,
    });
    await writeFile(
      join(app, "consumer.ts"),
      [
        'import type * as Eve from "eve";',
        'import type * as Client from "eve/client";',
        'import type * as ClientErrors from "eve/client/errors";',
        'import type * as Events from "eve/events";',
        'import type * as Extension from "eve/extension";',
        'import type * as CodeExtension from "eve/extensions/code";',
        'import type * as GitExtension from "eve/extensions/git";',
        'import type * as CustomSkillsExtension from "eve/experimental/extensions/custom-skills";',
        'import type * as A2a from "eve/channels/a2a";',
        'import type * as Slack from "eve/channels/slack";',
        'import type * as Otel from "eve/instrumentation/otel";',
        "export type Verified = [typeof Eve, typeof Client, typeof ClientErrors, typeof Events, typeof Extension, typeof CodeExtension, typeof GitExtension, typeof CustomSkillsExtension, typeof A2a, typeof Slack, typeof Otel];",
      ].join("\n"),
    );
    await writeFile(
      join(app, "standard-schema-consumer.ts"),
      `
import { defineAgent } from "eve";
import type { Client, SessionStore } from "eve/client";
import { createAgent } from "eve/experimental/agent";
import { memory } from "eve/experimental/agent/storage";
import { defineExtension, type MountedExtension } from "eve/extension";
import code from "eve/extensions/code";
import git from "eve/extensions/git";
import customSkills from "eve/experimental/extensions/custom-skills";
import { defineDynamicSchedules } from "eve/schedules";
import { inMemoryScheduleProvider } from "eve/schedules/testing";
import type { DeliveryResult } from "eve/sessions";
import { defineTool } from "eve/tools";

interface PlainStandardSchema<TInput, TOutput = TInput> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: "plain-test";
    readonly types?: {
      readonly input: TInput;
      readonly output: TOutput;
    };
    readonly validate: (
      value: unknown,
    ) =>
      | { readonly value: TOutput; readonly issues?: undefined }
      | { readonly issues: ReadonlyArray<{ readonly message: string; readonly path?: ReadonlyArray<PropertyKey> }> };
    readonly jsonSchema: {
      readonly input: (options: { readonly target: string }) => Record<string, unknown>;
      readonly output: (options: { readonly target: string }) => Record<string, unknown>;
    };
  };
}

function createPlainSchema<TInput, TOutput = TInput>(
  jsonSchema: Record<string, unknown>,
  validate: (
    value: unknown,
  ) =>
    | { readonly value: TOutput; readonly issues?: undefined }
    | { readonly issues: ReadonlyArray<{ readonly message: string; readonly path?: ReadonlyArray<PropertyKey> }> },
): PlainStandardSchema<TInput, TOutput> {
  return {
    "~standard": {
      version: 1,
      vendor: "plain-test",
      validate,
      jsonSchema: {
        input: () => jsonSchema,
        output: () => jsonSchema,
      },
    },
  };
}

const searchInputSchema = createPlainSchema<
  { readonly query: string; readonly limit?: number },
  { readonly query: string; readonly limit: number }
>(
  {
    type: "object",
    additionalProperties: false,
    properties: {
      query: { type: "string" },
      limit: { type: "integer", default: 10 },
    },
    required: ["query"],
  },
  (value) => {
    const record = value as Record<string, unknown>;
    return typeof record?.query === "string"
      ? {
          value: {
            query: record.query,
            limit: typeof record.limit === "number" ? record.limit : 10,
          },
        }
      : { issues: [{ message: "query required", path: ["query"] }] };
  },
);

const searchOutputSchema = createPlainSchema<{ readonly matches: readonly string[] }>(
  {
    type: "object",
    additionalProperties: false,
    properties: { matches: { type: "array", items: { type: "string" } } },
    required: ["matches"],
  },
  (value) => ({ value: value as { readonly matches: readonly string[] } }),
);

export const searchTool = defineTool({
  description: "Search without zod.",
  inputSchema: searchInputSchema,
  outputSchema: searchOutputSchema,
  label: {
    start(input) {
      const query: string = input.query;
      const limit: number = input.limit;
      // @ts-expect-error limit is inferred as number from Standard Schema output
      const badLimit: string = input.limit;
      void badLimit;
      return \`\${query}:\${limit}\`;
    },
  },
  approval: ({ toolInput }) => ((toolInput?.limit ?? 0) > 50 ? "user-approval" : "approved"),
  execute: async (input) => {
    const query: string = input.query;
    const limit: number = input.limit;
    return { matches: [\`\${query}#\${limit}\`] };
  },
});

const extensionConfigSchema = createPlainSchema<
  { readonly apiKey: string; readonly retries?: number },
  { readonly apiKey: string; readonly retries: number }
>(
  {
    type: "object",
    properties: { apiKey: { type: "string" }, retries: { type: "integer" } },
    required: ["apiKey"],
  },
  (value) => {
    const record = value as Record<string, unknown>;
    return typeof record?.apiKey === "string"
      ? {
          value: {
            apiKey: record.apiKey,
            retries: typeof record.retries === "number" ? record.retries : 2,
          },
        }
      : { issues: [{ message: "apiKey required", path: ["apiKey"] }] };
  },
);

export const plainExtension = defineExtension({ config: extensionConfigSchema });
export const mountedPlain: MountedExtension = plainExtension({ apiKey: "sk-plain" });
// @ts-expect-error apiKey is required by the non-Zod Standard Schema input type
plainExtension({});
const plainRetries: number = plainExtension.config.retries;
// @ts-expect-error retries is inferred as number from the Standard Schema output type
const badRetries: string = plainExtension.config.retries;
void plainRetries;
void badRetries;

export const mountedBuiltins: readonly MountedExtension[] = [code({}), git({}), customSkills({})];

export const filesystemAgent = defineAgent({ model: "openai/gpt-5.4" });

const structuredOutputSchema = createPlainSchema<{ readonly summary: string; readonly score: number }>(
  {
    type: "object",
    additionalProperties: false,
    properties: { summary: { type: "string" }, score: { type: "number" } },
    required: ["summary", "score"],
  },
  (value) => ({ value: value as { readonly summary: string; readonly score: number } }),
);

const embeddedAgent = createAgent({ model: "openai/gpt-5.4" }, { storage: memory() });
export async function runStructured(client: Client, store: SessionStore) {
  const embedded: DeliveryResult<{ readonly summary: string; readonly score: number }> =
    await embeddedAgent.run("summarize", { outputSchema: structuredOutputSchema });
  const score: number | undefined = embedded.data?.score;
  // @ts-expect-error score is inferred as number from StandardJSONSchemaV1
  const badScore: string | undefined = embedded.data?.score;
  const fromClient = await (
    await client.sessions.attach("s").send("summarize", { outputSchema: structuredOutputSchema })
  ).result();
  const fromStore = await (
    await store.send({ message: "summarize", outputSchema: structuredOutputSchema })
  ).result();
  const a: string | undefined = fromClient.data?.summary;
  const b: number | undefined = fromStore.data?.score;
  void score;
  void badScore;
  void a;
  void b;
}

const schedulePayloadSchema = createPlainSchema<
  { readonly task: string; readonly priority?: number },
  { readonly task: string; readonly priority: number }
>(
  {
    type: "object",
    additionalProperties: false,
    properties: { task: { type: "string" }, priority: { type: "integer", default: 1 } },
    required: ["task"],
  },
  (value) => {
    const record = value as Record<string, unknown>;
    return typeof record?.task === "string"
      ? {
          value: {
            task: record.task,
            priority: typeof record.priority === "number" ? record.priority : 1,
          },
        }
      : { issues: [{ message: "task required", path: ["task"] }] };
  },
);

export const directSchedule = defineDynamicSchedules({
  provider: inMemoryScheduleProvider(),
  inputSchema: schedulePayloadSchema,
  auth: ({ payload }) => {
    const task: string = payload.task;
    const priority: number = payload.priority;
    // @ts-expect-error priority is inferred as number from Standard Schema output
    const badPriority: string = payload.priority;
    void task;
    void priority;
    void badPriority;
    return null;
  },
  run: async ({ payload }) => {
    const priority: number = payload.priority;
    void priority;
  },
});

export const preparedSchedule = defineDynamicSchedules({
  provider: inMemoryScheduleProvider(),
  inputSchema: schedulePayloadSchema,
  preparePayload: (payload) => ({
    label: \`\${payload.task}@\${payload.priority}\`,
    priority: payload.priority,
  }),
  approval: {
    create: ({ payload }) => {
      const label: string = payload.label;
      void label;
      return "user-approval";
    },
  },
  auth: () => null,
  run: async ({ payload }) => {
    const label: string = payload.label;
    // @ts-expect-error prepared payload label is string, not number
    const badLabel: number = payload.label;
    void label;
    void badLabel;
  },
});
`,
    );
    await writeFile(
      join(app, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          skipLibCheck: false,
          skipDefaultLibCheck: true,
          noEmit: true,
          types: ["node"],
          target: "ES2024",
          module: "NodeNext",
          lib: ["ES2024", "DOM", "DOM.Iterable"],
        },
        include: ["consumer.ts", "standard-schema-consumer.ts"],
      }),
    );
    try {
      await execute(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", app], {
        maxBuffer: 2 * 1024 * 1024,
      });
    } catch (error) {
      throw new Error(
        `clean consumer without zod:\n${(error as { stdout?: string }).stdout ?? String(error)}`,
        { cause: error },
      );
    }
    await execute(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          'import assert from "node:assert/strict";',
          'const slack = await import("eve/channels/slack");',
          'assert.equal(typeof slack.slackChannel, "function");',
          'const client = await import("eve/client");',
          'assert.equal(typeof client.Client, "function");',
          'const { defineExtension } = await import("eve/extension");',
          'const { defineTool } = await import("eve/tools");',
          'const { defineDynamicSchedules } = await import("eve/schedules");',
          'const { inMemoryScheduleProvider } = await import("eve/schedules/testing");',
          'const ext = defineExtension({ config: { "~standard": { version: 1, vendor: "plain", validate: (v) => ({ value: { retries: (v && typeof v === "object" && "retries" in v ? v.retries : 2) } }) } } });',
          "ext({});",
          "assert.deepEqual(ext.config, { retries: 2 });",
          'const tool = defineTool({ description: "ok", inputSchema: { "~standard": { version: 1, vendor: "plain", validate: (v) => ({ value: v }), jsonSchema: { input: () => ({ type: "object" }), output: () => ({ type: "object" }) } } }, execute: async () => ({ ok: true }) });',
          'assert.equal(tool.description, "ok");',
          'const sched = defineDynamicSchedules({ provider: inMemoryScheduleProvider(), inputSchema: { "~standard": { version: 1, vendor: "plain", validate: (v) => ({ value: v }), jsonSchema: { input: () => ({ type: "object" }), output: () => ({ type: "object" }) } } }, auth: () => null, run: async () => {} });',
          'assert.equal(sched.provider.kind, "in-memory");',
        ].join("\n"),
      ],
      { cwd: app },
    );
  }, 180_000);
});
