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
import { Client, SessionStore } from "eve/client";
import type { SessionStoreSnapshot } from "eve/client";
import { emptySessionView, foldEvents, calls } from "eve/events";
import type { RequestStatus } from "eve/events";
import type { Delivery, SessionReader } from "eve/sessions";
import { sessions as serverSessions, type PrewarmSessionResult, type SessionEndOptions } from "eve/server";
import type { ChannelContext } from "eve/channels";
import { z } from "zod";
import { createHook, sleep, createWebhook, FatalError, RetryableError, getWorkflowMetadata, getStepMetadata } from "eve/workflow";
import { rateLimit, RateLimitMaxWaitError, type RateLimitOptions } from "eve/experimental/workflow";
import { start, getRun, resumeHook, type WorkflowRun } from "eve/workflow/api";
import { eveChannel, eveVercelOidc, type EveAuthFn } from "eve/channels/eve";
import { vercelOidc } from "eve/channels/auth";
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

const harnessConsumer = `
import { defineAgent } from "eve";
import { defineTool } from "eve/tools";
import {
  defineHarness,
  isModelCallError,
  type EveMessage,
  type Harness,
  type InstructionBlock,
} from "eve/experimental/harness";
import {
  CompactionOverflowError,
  createSummaryMessage,
  mapToolResults,
  splitHistory,
} from "eve/experimental/compaction";

const providedToolsLayer = defineHarness({
  provideTools: {
    lookup: defineTool({
      description: "Look up a record by id.",
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => ({ found: true, id }),
    }),
    conclude: defineTool({
      description: "Finish the task with a status.",
      endsTurn: (output) => output.done,
      inputSchema: z.object({ summary: z.string() }),
      outputSchema: z.object({ done: z.boolean(), summary: z.string() }),
      execute: async ({ summary }) => ({ done: true, summary }),
    }),
  },
});

// @ts-expect-error A tool descriptor without an executor cannot stand in for defineTool().
defineHarness({
  provideTools: {
    descriptorOnly: {
      description: "Missing executor.",
      inputSchema: z.object({ id: z.string() }),
    },
  },
});

const instructionsLayer = defineHarness({
  async instructions(ctx, below) {
    const base: readonly InstructionBlock[] = await below();
    const firstText: string | undefined = base[0]?.text;
    void ctx.model;
    void firstText;
    return [...base, { cacheControl: true, text: "Answer concisely." }, "Cite sources."];
  },
});

const recoveryLayer = defineHarness({
  async call(ctx, below) {
    // @ts-expect-error compact() is gated on ctx.purpose === "turn".
    ctx.compact();
    // @ts-expect-error rewriteHistory() is gated on ctx.purpose === "turn".
    ctx.rewriteHistory((messages) => messages);
    try {
      return await below();
    } catch (error) {
      if (ctx.purpose === "compaction") {
        // @ts-expect-error Compaction call context does not expose compact().
        ctx.compact();
        // @ts-expect-error Compaction call context does not expose rewriteHistory().
        ctx.rewriteHistory((messages) => messages);
        throw error;
      }
      if (
        isModelCallError(error) &&
        error.reason.kind === "context_overflow" &&
        !ctx.hasEmittedOutput &&
        (await ctx.compact({ overflow: true }))
      ) {
        return await below();
      }
      if (isModelCallError(error) && error.reason.kind === "rate_limit" && !ctx.hasEmittedOutput) {
        ctx.rewriteHistory((messages) => messages);
        return await below({ maxOutputTokens: null, model: "openai/gpt-5", reasoning: "low" });
      }
      throw error;
    }
  },
});

const compactLayer = defineHarness({
  async compact(ctx, below) {
    if (!ctx.requested && !ctx.overflow) return await below();
    const split = splitHistory(ctx.history, {
      estimate: ctx.estimate,
      keepRecentExchanges: 1,
      maxRecentTokens: 4096,
    });
    const prunedOlder = mapToolResults(split.older, ({ exchangesFromEnd, part }) =>
      exchangesFromEnd > 2 ? { ...part, output: "[pruned]" } : undefined,
    );
    try {
      const result = await ctx.call({
        instructions: [{ text: "Summarize progress." }],
        maxOutputTokens: 2048,
        messages: prunedOlder,
        tools: "turn",
      });
      const kept: readonly EveMessage[] = [
        ...split.system,
        ...split.opaque,
        createSummaryMessage(result.text),
        ...split.recent,
      ];
      return kept;
    } catch (error) {
      if (error instanceof CompactionOverflowError) return await below();
      throw error;
    }
  },
});

const standaloneHarness: Harness = defineHarness({
  extends: false,
  instructions: "You are a research assistant.",
  turnContext: () => [{ content: "Workspace ready.", kind: "environment", role: "user" }],
  use: [providedToolsLayer, instructionsLayer, recoveryLayer, compactLayer],
});

// @ts-expect-error Public Harness is opaque and does not expose internal layers.
standaloneHarness.layers;
// @ts-expect-error Public Harness is opaque and does not expose internal activeStages.
standaloneHarness.activeStages;

const composedHarness: Harness = defineHarness({
  use: [instructionsLayer, standaloneHarness],
});

const harnessedAgent = defineAgent({
  experimental: { harness: composedHarness },
  model: "anthropic/claude-sonnet-4-5",
});
void harnessedAgent;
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
      await writeFile(join(app, "pnpm-workspace.yaml"), "autoInstallPeers: false\n");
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
          .join("\n") + (group.name === "core" ? sessionConsumer + harnessConsumer : ""),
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
});
